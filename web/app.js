// 页面元素
const loginView = document.getElementById('login-view');
const chatView = document.getElementById('chat-view');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const messageDiv = document.getElementById('message');
const chatMessageDiv = document.getElementById('chat-message');
const currentUserSpan = document.getElementById('current-user');

// localStorage 键名
const TOKEN_KEY = 'chatlab_token';
const USER_KEY = 'chatlab_username';

// 在指定位置显示提示（ok 为 true 时绿色，否则红色）
function showMessage(element, text, ok) {
    element.textContent = text;
    element.style.color = ok ? '#2e7d32' : '#d32f2f';
}

// 保存 / 清除登录状态
function saveSession(token, username) {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, username);
}

function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
}

// 切换视图
function showLoginView() {
    loginView.classList.remove('hidden');
    chatView.classList.add('hidden');
}

function showChatView(username) {
    currentUserSpan.textContent = username;
    loginView.classList.add('hidden');
    chatView.classList.remove('hidden');
}

// 统一请求封装：
// - 自动带上 Authorization: Bearer <token>
// - 401 时清除本地状态并回到登录页
// - 非 2xx 时抛出带 msg 的异常
async function api(path, options = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    const token = localStorage.getItem(TOKEN_KEY);
    if (token) {
        headers['Authorization'] = 'Bearer ' + token;
    }

    let response;
    try {
        response = await fetch(path, Object.assign({}, options, { headers: headers }));
    } catch (e) {
        throw new Error('网络错误，请确认服务端已启动');
    }

    let data = {};
    try {
        data = await response.json();
    } catch (e) {
        // 服务端理论上总是返回 JSON，解析失败时保留空对象
    }

    if (response.status === 401) {
        clearSession();
        showLoginView();
        throw new Error(data.msg || '登录已失效，请重新登录');
    }
    if (!response.ok) {
        throw new Error(data.msg || ('请求失败（HTTP ' + response.status + '）'));
    }
    return data;
}

// 请求期间禁用按钮，避免连点
async function withBusy(button, task) {
    button.disabled = true;
    try {
        await task();
    } finally {
        button.disabled = false;
    }
}

// 注册
async function handleRegister() {
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!username || !password) {
        showMessage(messageDiv, '用户名和密码不能为空', false);
        return;
    }

    await withBusy(document.getElementById('btn-register'), async () => {
        try {
            const data = await api('/api/register', {
                method: 'POST',
                body: JSON.stringify({ username: username, password: password })
            });
            showMessage(messageDiv, data.msg || '注册成功，请登录', true);
        } catch (e) {
            showMessage(messageDiv, e.message, false);
        }
    });
}

// 登录
async function handleLogin() {
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!username || !password) {
        showMessage(messageDiv, '用户名和密码不能为空', false);
        return;
    }

    await withBusy(document.getElementById('btn-login'), async () => {
        try {
            const data = await api('/api/login', {
                method: 'POST',
                body: JSON.stringify({ username: username, password: password })
            });
            saveSession(data.token, data.username);
            messageDiv.textContent = '';
            showChatView(data.username);
        } catch (e) {
            showMessage(messageDiv, e.message, false);
        }
    });
}

// 登出
async function handleLogout() {
    await withBusy(document.getElementById('btn-logout'), async () => {
        try {
            await api('/api/logout', { method: 'POST' });
            showMessage(messageDiv, '已登出', true);
        } catch (e) {
            // token 失效时 api() 已经清掉本地状态并切回登录视图
            showMessage(messageDiv, e.message, false);
        }
        clearSession();
        showLoginView();
    });
}

// 绑定按钮
document.getElementById('btn-register').addEventListener('click', handleRegister);
document.getElementById('btn-login').addEventListener('click', handleLogin);
document.getElementById('btn-logout').addEventListener('click', handleLogout);

// 页面加载：本地有 token 就直接进入已登录视图
(function init() {
    const token = localStorage.getItem(TOKEN_KEY);
    const username = localStorage.getItem(USER_KEY);
    if (token && username) {
        showChatView(username);
    } else {
        showLoginView();
    }
})();