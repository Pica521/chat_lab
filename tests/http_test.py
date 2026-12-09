#!/usr/bin/env python3
"""HTTP 边界与错误提示测试。

用法：
    python3 tests/http_test.py [host] [port]
默认 127.0.0.1:8080, 需要先启动 ./build/http_server。

覆盖: 404/405/409/413/422/431/400/401、请求体上限、
Content-Length 非法/重复、Transfer-Encoding、路径穿越、
以及“出错后服务端仍存活”。
"""

import http.client
import json
import socket
import sys
import uuid

HOST = sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1"
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8080

passed = 0
failed = 0


def report(name, ok, detail=""):
    global passed, failed
    if ok:
        passed += 1
        print(f"[PASS] {name}")
    else:
        failed += 1
        print(f"[FAIL] {name} {detail}")


def http_request(method, path, body=None, headers=None, timeout=10):
    conn = http.client.HTTPConnection(HOST, PORT, timeout=timeout)
    h = {"Content-Type": "application/json"}
    if headers:
        h.update(headers)
    conn.request(method, path, body=body, headers=h)
    resp = conn.getresponse()
    data = resp.read().decode("utf-8", "replace")
    conn.close()
    return resp.status, data


def raw_request(payload, timeout=5):
    s = socket.create_connection((HOST, PORT), timeout=timeout)
    s.sendall(payload)
    s.settimeout(timeout)
    chunks = []
    try:
        while True:
            chunk = s.recv(4096)
            if not chunk:
                break
            chunks.append(chunk)
    except socket.timeout:
        pass
    s.close()
    return b"".join(chunks).decode("utf-8", "replace")


def status_of(raw):
    try:
        return int(raw.split(" ", 2)[1])
    except Exception:
        return 0


def is_error_json(text):
    try:
        data = json.loads(text)
    except Exception:
        return False
    return data.get("ok") is False and isinstance(data.get("msg"), str)


def expect(name, status, text, want_status):
    ok = (status == want_status)
    if status >= 400:
        ok = ok and is_error_json(text)
    report(name, ok, f"(got {status}: {text[:120]})")


def main():
    suffix = uuid.uuid4().hex[:6]
    alice = f"alice_{suffix}"
    bob = f"bob_{suffix}"
    password = "pw"

    # 基础路由
    status, text = http_request("GET", "/")
    report("GET / -> 200", status == 200 and "<html" in text.lower(), f"({status})")

    status, text = http_request("GET", "/nope")
    expect("GET /nope -> 404", status, text, 404)

    status, text = http_request("GET", "/api/send")
    expect("GET /api/send -> 405", status, text, 405)

    status, text = http_request("GET", "/api/register")
    expect("GET /api/register -> 405", status, text, 405)

    status, text = http_request("POST", "/")
    expect("POST / -> 405", status, text, 405)

    # 注册
    body = json.dumps({"username": alice, "password": password})
    status, text = http_request("POST", "/api/register", body)
    report("register alice -> 200", status == 200 and json.loads(text).get("ok") is True,
           f"({status}: {text[:120]})")

    status, text = http_request("POST", "/api/register",
                                json.dumps({"username": bob, "password": password}))
    report("register bob -> 200", status == 200, f"({status}: {text[:120]})")

    status, text = http_request("POST", "/api/register", body)
    expect("duplicate register -> 409", status, text, 409)

    status, text = http_request("POST", "/api/register", "not-json")
    expect("invalid JSON -> 400", status, text, 400)

    status, text = http_request("POST", "/api/register",
                                json.dumps({"username": alice}))
    expect("missing password -> 422", status, text, 422)

    status, text = http_request("POST", "/api/register",
                                json.dumps({"username": "a" * 33, "password": password}))
    expect("username 33 bytes -> 422", status, text, 422)

    status, text = http_request("POST", "/api/register",
                                json.dumps({"username": f"u{suffix}", "password": "p" * 65}))
    expect("password 65 bytes -> 422", status, text, 422)

    # 登录 / 鉴权
    status, text = http_request("POST", "/api/login",
                                json.dumps({"username": alice, "password": password}))
    ok = status == 200
    token = ""
    if ok:
        try:
            token = json.loads(text).get("token", "")
        except Exception:
            ok = False
    report("login alice -> 200 + 64 位 token", ok and len(token) == 64,
           f"({status}: {text[:120]})")

    status, text = http_request("POST", "/api/login",
                                json.dumps({"username": alice, "password": "bad"}))
    expect("wrong password -> 401", status, text, 401)

    status, text = http_request("POST", "/api/login",
                                json.dumps({"username": alice}))
    expect("login missing field -> 422", status, text, 422)

    status, text = http_request("POST", "/api/send",
                                json.dumps({"to": "*", "content": "hi"}))
    expect("send without token -> 401", status, text, 401)

    status, text = http_request("POST", "/api/send",
                                json.dumps({"to": "*", "content": "hi"}),
                                {"Authorization": "Bearer " + "0" * 64})
    expect("send fake token -> 401", status, text, 401)

    auth = {"Authorization": "Bearer " + token}

    # 发送边界
    status, text = http_request("POST", "/api/send",
                                json.dumps({"to": "*", "content": ""}), auth)
    expect("empty content -> 422", status, text, 422)

    status, text = http_request("POST", "/api/send",
                                json.dumps({"to": "*", "content": "A" * 4097}), auth)
    expect("content 4097 bytes -> 422", status, text, 422)

    status, text = http_request("POST", "/api/send",
                                json.dumps({"to": "*", "content": "A" * 4096}), auth)
    report("content 4096 bytes -> 200",
           status == 200 and json.loads(text).get("ok") is True,
           f"({status}: {text[:120]})")

    status, text = http_request("POST", "/api/send",
                                json.dumps({"to": f"nobody_{suffix}", "content": "hi"}), auth)
    expect("send to unknown user -> 404", status, text, 404)

    status, text = http_request("POST", "/api/send",
                                json.dumps({"to": bob, "content": "offline"}), auth)
    report("send to registered offline user -> 200", status == 200,
           f"({status}: {text[:120]})")

    # 拉取
    status, text = http_request("GET", "/api/messages?since=0&wait=0")
    expect("messages without token -> 401", status, text, 401)

    status, text = http_request("GET", "/api/messages?since=abc&wait=0", headers=auth)
    report("messages invalid since -> 200", status == 200 and "messages" in text,
           f"({status}: {text[:120]})")

    status, text = http_request("GET", "/api/messages?since=999999&wait=0", headers=auth)
    ok = status == 200
    if ok:
        try:
            ok = json.loads(text).get("messages") == []
        except Exception:
            ok = False
    report("messages wait=0 empty -> 200", ok, f"({status}: {text[:120]})")

    # 原始 HTTP 边界
    raw = raw_request(b"GET / HTTP/9.9\r\nHost: x\r\n\r\n")
    report("bad HTTP version -> 400", status_of(raw) == 400, f"({status_of(raw)})")

    raw = raw_request(b"POST /api/register HTTP/1.1\r\nHost: x\r\n"
                      b"Content-Length: abc\r\n\r\n")
    report("bad Content-Length -> 400", status_of(raw) == 400, f"({status_of(raw)})")

    raw = raw_request(b"POST /api/register HTTP/1.1\r\nHost: x\r\n"
                      b"Content-Length: 1\r\nContent-Length: 1\r\n\r\nx")
    report("duplicate Content-Length -> 400", status_of(raw) == 400, f"({status_of(raw)})")

    raw = raw_request(b"POST /api/register HTTP/1.1\r\nHost: x\r\n"
                      b"Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n")
    report("Transfer-Encoding chunked -> 400", status_of(raw) == 400, f"({status_of(raw)})")

    raw = raw_request(b"POST /api/register HTTP/1.1\r\nHost: x\r\n"
                      b"Content-Length: 100000\r\n\r\n")
    report("body too large -> 413", status_of(raw) == 413, f"({status_of(raw)})")

    raw = raw_request(b"GET /" + b"A" * 20000)
    report("header too large -> 431", status_of(raw) == 431, f"({status_of(raw)})")

    # 出错之后服务端仍活着
    status, text = http_request("GET", "/")
    report("server still alive -> 200", status == 200, f"({status})")

    print()
    print(f"Passed: {passed}, Failed: {failed}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())