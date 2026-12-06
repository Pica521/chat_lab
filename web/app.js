// 页面元素
const loginView = document.getElementById('login-view');
const chatView = document.getElementById('chat-view');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const messageDiv = document.getElementById('message');
const chatMessageDiv = document.getElementById('chat-message');
const currentUserSpan = document.getElementById('current-user');
const onlineLine = document.getElementById('online-line');
const messageList = document.getElementById('message-list');
const targetList = document.getElementById('target-list');
const chatInput = document.getElementById('chat-content');

// sessionStorage 键名
const TOKEN_KEY = 'chatlab_token';
const USER_KEY = 'chatlab_username';

// 当前登录用户、已渲染到的最大消息 id、轮询代数
let currentUsername = '';
let lastId = 0;
let currentTarget = '*';
let pollGeneration = 0;

// 在指定位置显示提示（ok 为 true 时绿色，否则红色）
function showMessage(element, text, ok) {
    element.textContent = text;
    element.style.color = ok ? '#2e7d32' : '#d32f2f';
}

// 保存 / 清除登录状态
function saveSession(token, username) {
    sessionStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(USER_KEY, username);
}

function clearSession() {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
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
// - 401 时清除本地状态、停止轮询并回到登录页（抛出的错误带 auth=true）
// - 非 2xx 时抛出带 msg 的异常
async function api(path, options = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    const token = sessionStorage.getItem(TOKEN_KEY);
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
        stopPolling();
        showLoginView();
        const error = new Error(data.msg || '登录已失效，请重新登录');
        error.auth = true;
        throw error;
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

// 渲染

// 更新在线列表和目标下拉框
function renderUsers(users) {
    targetList.textContent = '';

    addTargetButton('*', '所有人（群发）');
    for (const user of users) {
        if (user === currentUsername) {
            continue;  // 不给自己发私聊
        }
        addTargetButton(user, user);
    }

    // 之前选中的目标如果已经下线，回到群发
    const exists = Array.from(targetList.children).some(
        button => button.dataset.target === currentTarget
    );
    if (!exists) {
        currentTarget = '*';
    }
    updateTargetHighlight();

    onlineLine.textContent = '在线：' + (users.length ? users.join('、') : '无');
}

function addTargetButton(value, label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'target';
    button.dataset.target = value;
    button.textContent = label;
    targetList.appendChild(button);
}

function updateTargetHighlight() {
    for (const button of targetList.children) {
        button.classList.toggle('active', button.dataset.target === currentTarget);
    }
}

// 追加消息（按 id 去重，一律用 textContent，避免 XSS）
function renderMessages(messages) {
    for (const msg of messages) {
        if (!msg || typeof msg.id !== 'number' || msg.id <= lastId) {
            continue;
        }
        lastId = msg.id;

        const div = document.createElement('div');
        div.className = 'msg';
        if (msg.to !== '*') {
            div.classList.add('private');
        }
        if (msg.from === currentUsername) {
            div.classList.add('self');
        }

        const tag = msg.to === '*' ? '[群发] ' : '[私聊] ';
        const from = msg.from === currentUsername ? '我' : msg.from;
        div.textContent = tag + from + ': ' + msg.content;
        messageList.appendChild(div);
    }
    messageList.scrollTop = messageList.scrollHeight;
}

// 轮询

function stopPolling() {
    pollGeneration++;
}

// 长轮询循环：服务端没有新消息时会挂起，返回后立刻再发
async function pollLoop(generation) {
    while (generation === pollGeneration) {
        try {
            const data = await api('/api/messages?since=' + lastId);
            if (generation !== pollGeneration) {
                return;
            }

            renderUsers(data.users || []);
            renderMessages(data.messages || []);
            if (typeof data.last_id === 'number' && data.last_id > lastId) {
                lastId = data.last_id;
            }
            chatMessageDiv.textContent = '';
        } catch (e) {
            if (generation !== pollGeneration) {
                return;
            }
            if (e.auth) {
                stopPolling();
                return;
            }
            showMessage(chatMessageDiv, '连接中断，正在重试…', false);
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }
}

// 进入聊天：先取一次快照（wait=0），再启动长轮询
async function startChat(username) {
    currentUsername = username;
    lastId = 0;
    currentTarget = '*';
    messageList.textContent = '';
    chatMessageDiv.textContent = '';
    showChatView(username);

    const generation = ++pollGeneration;

    try {
        const snapshot = await api('/api/messages?since=0&wait=0');
        if (generation !== pollGeneration) {
            return;
        }
        renderUsers(snapshot.users || []);
        renderMessages(snapshot.messages || []);
        if (typeof snapshot.last_id === 'number' && snapshot.last_id > lastId) {
            lastId = snapshot.last_id;
        }
    } catch (e) {
        if (generation !== pollGeneration) {
            return;
        }
        if (e.auth) {
            return;  // api() 已经切回登录视图
        }
        showMessage(chatMessageDiv, e.message, false);
        return;
    }

    pollLoop(generation);  // 后台持续轮询，不阻塞 UI
}

// 注册 / 登录 / 登出 / 发送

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
            await startChat(data.username);
        } catch (e) {
            showMessage(messageDiv, e.message, false);
        }
    });
}

async function handleLogout() {
    stopPolling();

    await withBusy(document.getElementById('btn-logout'), async () => {
        try {
            await api('/api/logout', { method: 'POST' });
        } catch (e) {
            // 401 时 api() 已经清理本地状态；其它错误也按已登出处理
        }
        clearSession();
        currentUsername = '';
        currentTarget = '*';
        showLoginView();
        showMessage(messageDiv, '已登出', true);
    });
}

async function handleSend() {
    const content = chatInput.value.trim();
    if (!content) {
        return;
    }
    const to = currentTarget || '*';

    await withBusy(document.getElementById('btn-send'), async () => {
        try {
            await api('/api/send', {
                method: 'POST',
                body: JSON.stringify({ to: to, content: content })
            });
            chatInput.value = '';
            showMessage(chatMessageDiv, '', true);
        } catch (e) {
            if (e.auth) {
                return;
            }
            showMessage(chatMessageDiv, e.message, false);
        }
    });

    chatInput.focus();
}

// 事件绑定

document.getElementById('btn-register').addEventListener('click', handleRegister);
document.getElementById('btn-login').addEventListener('click', handleLogin);
document.getElementById('btn-logout').addEventListener('click', handleLogout);
document.getElementById('btn-send').addEventListener('click', handleSend);

chatInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
        event.preventDefault();
        handleSend();
    }
});

targetList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-target]');
    if (!button) {
        return;
    }
    currentTarget = button.dataset.target;
    updateTargetHighlight();
});

// 页面加载：本地有 token 就直接进入聊天，快照会顺带验证 token
(function init() {
    const token = sessionStorage.getItem(TOKEN_KEY);
    const username = sessionStorage.getItem(USER_KEY);
    if (token && username) {
        startChat(username);
    } else {
        showLoginView();
    }
})();