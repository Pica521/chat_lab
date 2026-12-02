#include <cctype>
#include <chrono>
#include <cstddef>
#include <iostream>
#include <mutex>
#include <string>

#include <openssl/evp.h>
#include <openssl/rand.h>

#include <nlohmann/json.hpp>

#include "server/api.h"
#include "server/state.h"

// 该文件处理注册、登录、登出等业务

using json = nlohmann::json;

namespace {

// 把二进制数据编码成小写十六进制
std::string to_hex(const unsigned char* data, std::size_t len) {
    static const char* digits = "0123456789abcdef";
    std::string out(len * 2, '\0');
    for (std::size_t i = 0; i < len; ++i) {
        out[i * 2] = digits[(data[i] >> 4) & 0x0F];
        out[i * 2 + 1] = digits[data[i] & 0x0F];
    }
    return out;
}

// 计算 SHA-256，返回十六进制字符串；失败返回空串
std::string sha256_hex(const std::string& input) {
    unsigned char digest[EVP_MAX_MD_SIZE];
    unsigned int digest_len = 0;

    EVP_MD_CTX* ctx = EVP_MD_CTX_new();
    if (ctx == nullptr) {
        return "";
    }
    const bool ok = EVP_DigestInit_ex(ctx, EVP_sha256(), nullptr) == 1 &&
                    EVP_DigestUpdate(ctx, input.data(), input.size()) == 1 &&
                    EVP_DigestFinal_ex(ctx, digest, &digest_len) == 1;
    EVP_MD_CTX_free(ctx);
    if (!ok) {
        return "";
    }
    return to_hex(digest, digest_len);
}

// 生成 16 字节随机盐，编码成 32 位十六进制
bool make_salt(std::string& salt) {
    unsigned char raw[16];
    if (RAND_bytes(raw, static_cast<int>(sizeof(raw))) != 1) {
        return false;
    }
    salt = to_hex(raw, sizeof(raw));
    return true;
}

// 生成 32 字节随机 token，编码成 64 位十六进制
bool make_token(std::string& token) {
    unsigned char raw[32];
    if (RAND_bytes(raw, static_cast<int>(sizeof(raw))) != 1) {
        return false;
    }
    token = to_hex(raw, sizeof(raw));
    return true;
}

// 密码哈希：SHA-256(salt + password)
std::string hash_password(const std::string& salt, const std::string& password) {
    return sha256_hex(salt + password);
}

// 校验密码；stored 的格式是 "salt$hash"
bool verify_password(const std::string& stored, const std::string& password) {
    const std::size_t pos = stored.find('$');
    if (pos == std::string::npos) {
        return false;
    }
    const std::string salt = stored.substr(0, pos);
    const std::string hash = stored.substr(pos + 1);
    return hash_password(salt, password) == hash;
}

// 用户名规则：1~32 字节，只允许字母、数字、下划线
bool valid_username(const std::string& name) {
    if (name.empty() || name.size() > 32) {
        return false;
    }
    for (char c : name) {
        const auto uc = static_cast<unsigned char>(c);
        if (!std::isalnum(uc) && c != '_') {
            return false;
        }
    }
    return true;
}

// 失败响应：{ok:false, msg}
ApiResponse make_error(int status, const std::string& message) {
    json body;
    body["ok"] = false;
    body["msg"] = message;
    return ApiResponse{status, body.dump()};
}

// 成功响应：{ok:true, msg}
ApiResponse make_ok(const std::string& message) {
    json body;
    body["ok"] = true;
    body["msg"] = message;
    return ApiResponse{200, body.dump()};
}

}  // namespace

// 注册逻辑
ApiResponse handle_api_register(const std::string& body, const ApiContext&, AppState& state) {
    json req;
    try { // 检查请求头
        req = json::parse(body);
    } catch (const json::exception& e) {
        std::cerr << "[API] JSON parse error in register: " << e.what() << std::endl;
        return make_error(400, "请求格式错误");
    }
    if (!req.is_object()) {
        return make_error(400, "请求格式错误");
    }
    //检查用户名和密码
    const auto u = req.find("username");
    const auto p = req.find("password");
    if (u == req.end() || p == req.end() || !u->is_string() || !p->is_string()) {
        return make_error(422, "缺少 username 或 password 字段");
    }
    const std::string username = u->get<std::string>();
    const std::string password = p->get<std::string>();

    if (!valid_username(username)) {
        return make_error(422, "用户名只能是字母数字下划线，长度 1~32");
    }
    if (password.empty() || password.size() > 64) {
        return make_error(422, "密码长度必须在 1~64 字节之间");
    }

    // 先做哈希，再进锁查重；锁内只做内存操作
    std::string salt;
    if (!make_salt(salt)) {
        return make_error(500, "服务器内部错误");
    }
    const std::string hash = hash_password(salt, password);
    if (hash.empty()) {
        return make_error(500, "服务器内部错误");
    }
    const std::string stored = salt + "$" + hash;  // 密码哈希

    { // 锁内查重
        std::lock_guard<std::mutex> lock(state.mtx);
        if (state.users.find(username) != state.users.end()) {
            return make_error(409, "该用户名已被注册");
        }
        state.users[username] = stored;
    }

    std::cout << "[API] New user registered: " << username << std::endl;
    return make_ok("注册成功，请登录");
}

// 登录逻辑
ApiResponse handle_api_login(const std::string& body, const ApiContext&, AppState& state) {
    json req;
    try { // 检查请求头
        req = json::parse(body);
    } catch (const json::exception& e) {
        std::cerr << "[API] JSON parse error in login: " << e.what() << std::endl;
        return make_error(400, "请求格式错误");
    }
    if (!req.is_object()) {
        return make_error(400, "请求格式错误");
    }
    // 检查用户名和密码
    const auto u = req.find("username");
    const auto p = req.find("password");
    if (u == req.end() || p == req.end() || !u->is_string() || !p->is_string()) {
        return make_error(422, "缺少 username 或 password 字段");
    }
    const std::string username = u->get<std::string>();
    const std::string password = p->get<std::string>();

    if (password.empty() || password.size() > 64) {
        return make_error(422, "密码长度必须在 1~64 字节之间");
    }

    // 查表与校验：锁内只取出哈希，密码比较放在锁外
    std::string stored;
    { // 根据用户名找密码
        std::lock_guard<std::mutex> lock(state.mtx);
        auto it = state.users.find(username);
        if (it == state.users.end()) {
            return make_error(401, "用户名或密码错误");
        }
        stored = it->second;
    } // 密码校验
    if (!verify_password(stored, password)) {
        return make_error(401, "用户名或密码错误");
    }

    // 生成 token 并登记会话
    std::string token;
    if (!make_token(token)) {
        return make_error(500, "服务器内部错误");
    }
    {
        std::lock_guard<std::mutex> lock(state.mtx);
        state.tokens[token] = Session{username, std::chrono::steady_clock::now()};
    }

    json resp;
    resp["ok"] = true;
    resp["token"] = token;
    resp["username"] = username;
    resp["msg"] = "登录成功";
    std::cout << "[API] User logged in: " << username << std::endl;
    return ApiResponse{200, resp.dump()};
}


// 登出逻辑
ApiResponse handle_api_logout(const std::string&, const ApiContext& ctx, AppState& state) {
    if (ctx.token.empty()) {
        return make_error(401, "未登录或登录已失效");
    }

    { // 锁内根据 token 查找
        std::lock_guard<std::mutex> lock(state.mtx);
        auto it = state.tokens.find(ctx.token);
        if (it == state.tokens.end()) {
            return make_error(401, "未登录或登录已失效");
        }
        state.tokens.erase(it);
    }

    std::cout << "[API] User logged out: " << ctx.username << std::endl;
    return make_ok("已登出");
}

// 最后活跃时间
std::string authenticate(const std::string& token, AppState& state) {
    if (token.empty()) { // token 校验
        return "";
    }
    std::lock_guard<std::mutex> lock(state.mtx);
    auto it = state.tokens.find(token);
    if (it == state.tokens.end()) {
        return ""; // 失败返回空串
    }
    it->second.last_seen = std::chrono::steady_clock::now();
    return it->second.username; // 成功返回用户名
}