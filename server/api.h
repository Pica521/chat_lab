#pragma once

#include <map>
#include <string>

struct AppState;

// 鉴权上下文：token 来自 Authorization: Bearer <token>；
// username 由服务端校验 token 后填入，query 是 URL 查询参数。
struct ApiContext {
    std::string token;
    std::string username;
    std::map<std::string, std::string> query;
};

// 业务处理结果：HTTP 状态码 + JSON 响应体
struct ApiResponse {
    int status = 200;
    std::string body;
};

// 注册、登录不要求鉴权(忽略 ctx 内字段)
ApiResponse handle_api_register(const std::string& body, const ApiContext& ctx, AppState& state);
ApiResponse handle_api_login(const std::string& body, const ApiContext& ctx, AppState& state);

// 登出：删除 ctx.token 对应的会话
ApiResponse handle_api_logout(const std::string& body, const ApiContext& ctx, AppState& state);

// 发送消息：to 为 "*" 表示群发，否则是用户名
ApiResponse handle_api_send(const std::string& body, const ApiContext& ctx, AppState& state);

// 拉取消息(长轮询)：since 前的消息不再返回，最多挂起 25 秒
ApiResponse handle_api_messages(const std::string& body, const ApiContext& ctx, AppState& state);

// 校验 token 并刷新最后活跃时间；成功返回用户名，失败返回空串
std::string authenticate(const std::string& token, AppState& state);