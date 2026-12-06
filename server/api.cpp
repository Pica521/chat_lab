#include <cctype>
#include <chrono>
#include <cstddef>
#include <iostream>
#include <mutex>
#include <string>
#include <utility>
#include <algorithm>
#include <vector>

#include <openssl/evp.h>
#include <openssl/rand.h>

#include <nlohmann/json.hpp>

#include "server/api.h"
#include "server/state.h"

// 该文件处理注册、登录、登出、发消息等业务

using json = nlohmann::json;

namespace {

// 消息日志上限：只保留最近 1000 条
constexpr std::size_t MAX_LOG_SIZE = 1000;
// 单条消息内容上限：4 KiB
constexpr std::size_t MAX_MESSAGE_LEN = 4 * 1024;
// 长轮询最长挂起时间 10 秒
constexpr int LONG_POLL_SECONDS = 5;
// 在线判定阈值
constexpr int ONLINE_TIMEOUT_SECONDS = 60;

// 通用工具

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

// 解析请求体为 JSON 对象；失败返回 false
bool parse_json_object(const std::string& body, json& out) {
    try {
        out = json::parse(body);
    } catch (const json::exception&) {
        return false;
    }
    return out.is_object();
}

// 从 JSON 对象里取字符串字段；缺失或类型不对返回 false
bool get_string_field(const json& obj, const char* key, std::string& out) {
    const auto it = obj.find(key);
    if (it == obj.end() || !it->is_string()) {
        return false;
    }
    out = it->get<std::string>();
    return true;
}

// 当前毫秒时间戳
long long now_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

// 解析 since 参数; 空串或非法值按 0 处理
uint64_t parse_since(const std::string& text) {
    if (text.empty() || text.size() > 19) {
        return 0;
    }
    uint64_t value = 0;
    for (char c : text) {
        if (!std::isdigit(static_cast<unsigned char>(c))) {
            return 0;
        }
        value = value * 10 + static_cast<uint64_t>(c - '0');
    }
    return value;
}

// 消息对 me 是否可见：群发、发给 me、me 发出
bool visible_to(const Message& msg, const std::string& me) {
    return msg.to == "*" || msg.to == me || msg.from == me;
}

// 计算在线用户; 必须在持有 state.mtx 时调用
std::vector<std::string> online_users_locked(const AppState& state) {
    const auto now = std::chrono::steady_clock::now();
    std::vector<std::string> users;
    for (const auto& entry : state.tokens) {
        const Session& session = entry.second;
        if (now - session.last_seen < std::chrono::seconds(ONLINE_TIMEOUT_SECONDS)) {
            users.push_back(session.username);
        }
    }
    std::sort(users.begin(), users.end());
    users.erase(std::unique(users.begin(), users.end()), users.end());
    return users;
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

// 处理注册
ApiResponse handle_api_register(const std::string& body, const ApiContext&, AppState& state) {
    json req;
    // 解析请求
    if (!parse_json_object(body, req)) {
        std::cerr << "[API] invalid JSON body in register" << std::endl;
        return make_error(400, "请求格式错误");
    }
    // 检查注册是否合法
    std::string username;
    std::string password;
    if (!get_string_field(req, "username", username) ||
        !get_string_field(req, "password", password)) {
        return make_error(422, "缺少 username 或 password 字段");
    }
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
    const std::string stored = salt + "$" + hash;

    {
        std::lock_guard<std::mutex> lock(state.mtx);
        if (state.users.find(username) != state.users.end()) {
            return make_error(409, "该用户名已被注册");
        }
        state.users[username] = stored;
    }

    std::cout << "[API] New user registered: " << username << std::endl;
    return make_ok("注册成功，请登录");
}

// 处理登录
ApiResponse handle_api_login(const std::string& body, const ApiContext&, AppState& state) {
    json req;
    if (!parse_json_object(body, req)) {
        std::cerr << "[API] invalid JSON body in login" << std::endl;
        return make_error(400, "请求格式错误");
    }
    // 检查用户名和密码
    std::string username;
    std::string password;
    if (!get_string_field(req, "username", username) ||
        !get_string_field(req, "password", password)) {
        return make_error(422, "缺少 username 或 password 字段");
    }
    if (password.empty() || password.size() > 64) {
        return make_error(422, "密码长度必须在 1~64 字节之间");
    }

    // 查表与校验：锁内只取出哈希，密码比较放在锁外
    std::string stored;
    {
        std::lock_guard<std::mutex> lock(state.mtx);
        auto it = state.users.find(username);
        if (it == state.users.end()) {
            return make_error(401, "用户名或密码错误");
        }
        stored = it->second;
    }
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

    // 让正在长轮询的客户端立即拿到最新的在线列表
    state.cv.notify_all();

    json resp;
    resp["ok"] = true;
    resp["token"] = token;
    resp["username"] = username;
    resp["msg"] = "登录成功";
    std::cout << "[API] User logged in: " << username << std::endl;
    return ApiResponse{200, resp.dump()};
}

// 处理登出
ApiResponse handle_api_logout(const std::string&, const ApiContext& ctx, AppState& state) {
    // 拒绝未登录登出
    if (ctx.token.empty()) {
        return make_error(401, "未登录或登录已失效");
    }

    {
        std::lock_guard<std::mutex> lock(state.mtx);
        auto it = state.tokens.find(ctx.token);
        if (it == state.tokens.end()) {
            return make_error(401, "未登录或登录已失效");
        }
        state.tokens.erase(it);
    }

    // 让正在长轮询的客户端立即看到有人下线
    state.cv.notify_all();

    std::cout << "[API] User logged out: " << ctx.username << std::endl;
    return make_ok("已登出");
}

// 处理发送
ApiResponse handle_api_send(const std::string& body, const ApiContext& ctx, AppState& state) {
    // 拒绝未登录就发送
    if (ctx.username.empty()) {
        return make_error(401, "未登录或登录已失效");
    }
    // 检查请求
    json req;
    if (!parse_json_object(body, req)) {
        return make_error(400, "请求格式错误");
    }
    // 检查消息合法性
    std::string to;
    std::string content;
    if (!get_string_field(req, "to", to) || !get_string_field(req, "content", content)) {
        return make_error(422, "缺少 to 或 content 字段");
    }
    if (to != "*" && !valid_username(to)) {
        return make_error(422, "to 必须是 \"*\" 或合法用户名");
    }
    if (content.empty() || content.size() > MAX_MESSAGE_LEN) {
        return make_error(422, "消息内容长度必须在 1~4096 字节之间");
    }
    // 锁内查找目标
    uint64_t id = 0;
    {
        std::lock_guard<std::mutex> lock(state.mtx);

        // 私聊目标必须是已注册用户；离线也可以，消息会留在日志里
        if (to != "*" && state.users.find(to) == state.users.end()) {
            return make_error(404, "用户不存在");
        }

        Message msg;
        msg.id = state.next_id++;
        msg.from = ctx.username;
        msg.to = to;
        msg.content = content;
        msg.ts = now_ms();
        id = msg.id;

        state.log.push_back(std::move(msg));
        if (state.log.size() > MAX_LOG_SIZE) {
            state.log.pop_front();
        }
    }

    // 唤醒所有正在长轮询的请求
    state.cv.notify_all();

    std::cout << "[API] message " << id << ": " << ctx.username << " -> " << to << std::endl;

    json resp;
    resp["ok"] = true;
    resp["id"] = id;
    resp["msg"] = "已发送";
    return ApiResponse{200, resp.dump()};
}

// 拉取消息(长轮询)
ApiResponse handle_api_messages(const std::string&, const ApiContext& ctx, AppState& state) {
    if (ctx.username.empty()){
        return make_error(401, "未登录或登录已失效");
    }

    // since 缺省或非法时按 0 处理
    uint64_t since =0;
    const auto it = ctx.query.find("since");
    if (it != ctx.query.end()) {
        since = parse_since(it->second);
    }
    // wait=0：只取当前快照，不挂起(用于页面加载时立即拿到历史与在线列表)
    bool no_wait = false;
    const auto wait_it = ctx.query.find("wait");
    if (wait_it != ctx.query.end() && wait_it->second == "0") {
        no_wait = true;
    }

    std::vector<Message> messages;
    std::vector<std::string> users;
    uint64_t last_id = since;

        {
        std::unique_lock<std::mutex> lock(state.mtx);
        const auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(LONG_POLL_SECONDS);

        // 轮询开始时的在线列表；等待期间它一旦变化就提前返回
        std::vector<std::string> baseline = online_users_locked(state);

        while (true) {
            // 1. 有新消息 → 立即返回
            messages.clear();
            for (const auto& msg : state.log) {
                if (msg.id > since && visible_to(msg, ctx.username)) {
                    messages.push_back(msg);
                }
            }
            if (!messages.empty()) {
                last_id = messages.back().id;
                break;
            }

            // 2. wait=0 → 只取快照
            if (no_wait) {
                break;
            }

            // 3. 到点 → 返回空列表
            const auto now = std::chrono::steady_clock::now();
            if (now >= deadline) {
                break;
            }

            // 4. 等待新消息 / 有人登录登出 / 超时。
            //    注意：不再在等待期间刷新 last_seen，
            //    否则页面已经关掉的长轮询还会替账号“续命”。
            state.cv.wait_until(lock, deadline);

            // 5. 在线列表发生变化 → 提前返回
            const auto current_users = online_users_locked(state);
            if (current_users != baseline) {
                break;
            }
        }

        users = online_users_locked(state);

        // 正在发请求的本人一定在线，避免“已登录但列表里没有自己”
        if (std::find(users.begin(), users.end(), ctx.username) == users.end()) {
            users.push_back(ctx.username);
            std::sort(users.begin(), users.end());
        }
    }

    json resp;
    resp["ok"] = true;
    json array = json::array();
    for (const auto& msg : messages) {
        json item;
        item["id"] = msg.id;
        item["from"] = msg.from;
        item["to"] = msg.to;
        item["content"] = msg.content;
        item["ts"] = msg.ts;
        array.push_back(std::move(item));
    }
    resp["messages"] = std::move(array);
    resp["users"] = users;
    resp["last_id"] = last_id;
    return ApiResponse{200, resp.dump()};
}

// 检查 token 活跃时间
std::string authenticate(const std::string& token, AppState& state) {
    if (token.empty()) {
        return "";
    }
    std::lock_guard<std::mutex> lock(state.mtx);
    auto it = state.tokens.find(token);
    if (it == state.tokens.end()) {
        return "";
    }
    it->second.last_seen = std::chrono::steady_clock::now();
    return it->second.username;
}