// 页面元素
const loginView = document.getElementById('login-view');
const chatView = document.getElementById('chat-view');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const messageDiv = document.getElementById('message');
const chatMessageDiv = document.getElementById('chat-message');
const currentUserSpan = document.getElementById('current-user');
const onlineLine = document.getElementById('online-line');
const conversationTitle = document.getElementById('conversation-title');
const targetList = document.getElementById('target-list');
const noticeDiv = document.getElementById('notice');
const messageList = document.getElementById('message-list');
const chatInput = document.getElementById('chat-content');

// sessionStorage 键名（按标签页隔离）
const TOKEN_KEY = 'chatlab_token';
const USER_KEY = 'chatlab_username';

// 全局状态
let currentUsername = '';
let lastId = 0;              // 轮询游标：已接收到的最大消息 id
let pollGeneration = 0;      // 用来停止旧的轮询循环
let currentTarget = '*';     // 当前会话：'*' 或用户名
const messages = [];         // 已收到的全部可见消息（按 id 递增）
const unread = new Map();    // 会话 key -> 未读数
let lastUnread = '';         // 最近一个产生未读的会话，用于提示条

// 基础工具

function showMessage(element, text, ok) {
    element.textContent = text;
    element.style.color = ok ? '#2e7d32' : '#d32f2f';
}

function saveSession(token, username) {
    sessionStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(USER_KEY, username);
}

function clearSession() {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
}

function showLoginView() {
    loginView.classList.remove('hidden');
    chatView.classList.add('hidden');
    loginView.style.display = '';
    chatView.style.display = 'none';
}

function showChatView(username) {
    currentUserSpan.textContent = username;
    loginView.classList.add('hidden');
    chatView.classList.remove('hidden');
    loginView.style.display = 'none';
    chatView.style.display = '';
}

// 统一请求封装：带 token、401 回登录、非 2xx 抛错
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
        // 服务端理论上总是返回 JSON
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

async function withBusy(button, task) {
    button.disabled = true;
    try {
        await task();
    } finally {
        button.disabled = false;
    }
}

// 会话模型

// 一条消息属于哪个会话：群发 key 为 '*'，私聊 key 为对方用户名
function conversationOf(msg) {
    if (msg.to === '*') {
        return '*';
    }
    if (msg.from === currentUsername) {
        return msg.to;
    }
    return msg.from;
}

function appendMessage(msg) {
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

// 把新消息放进 messages；countUnread 为 true 时统计未读并刷新徽标
function ingest(newMessages, countUnread) {
    if (!Array.isArray(newMessages)) {
        return;
    }
    for (const msg of newMessages) {
        if (!msg || typeof msg.id !== 'number' || msg.id <= lastId) {
            continue;
        }
        lastId = msg.id;
        messages.push(msg);

        const key = conversationOf(msg);
        const mine = msg.from === currentUsername;

        if (countUnread && key !== currentTarget && !mine) {
            unread.set(key, (unread.get(key) || 0) + 1);
            lastUnread = key;
        }
        if (key === currentTarget) {
            appendMessage(msg);
        }
    }

    if (countUnread) {
        updateBadges();
        updateNotice();
    }
}

function renderConversation() {
    messageList.textContent = '';
    for (const msg of messages) {
        if (conversationOf(msg) === currentTarget) {
            appendMessage(msg);
        }
    }
    messageList.scrollTop = messageList.scrollHeight;
    conversationTitle.textContent =
        '当前会话：' + (currentTarget === '*' ? '群发' : currentTarget);
}

// 目标按钮 / 未读

function addTargetButton(value, label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'target';
    button.dataset.target = value;
    button.textContent = label;
    targetList.appendChild(button);
}

function renderUsers(users) {
    targetList.textContent = '';

    addTargetButton('*', '群发');
    for (const user of users) {
        if (user === currentUsername) {
            continue;
        }
        addTargetButton(user, user);
    }

    // 当前会话的用户临时离线时保留按钮，避免会话突然消失
    if (currentTarget !== '*' && !users.includes(currentTarget)) {
        addTargetButton(currentTarget, currentTarget + '（离线）');
    }

    updateTargetHighlight();
    updateBadges();
    onlineLine.textContent = '在线：' + (users.length ? users.join('、') : '无');
}

function updateTargetHighlight() {
    for (const button of targetList.children) {
        button.classList.toggle('active', button.dataset.target === currentTarget);
    }
}

function updateBadges() {
    for (const button of targetList.children) {
        const key = button.dataset.target;
        const count = unread.get(key) || 0;
        let badge = button.querySelector('.badge');
        if (count > 0) {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'badge';
                button.appendChild(badge);
            }
            badge.textContent = count > 99 ? '99+' : String(count);
        } else if (badge) {
            badge.remove();
        }
    }
}

function updateNotice() {
    let key = '';
    if (lastUnread && (unread.get(lastUnread) || 0) > 0 && lastUnread !== currentTarget) {
        key = lastUnread;
    } else {
        for (const [candidate, count] of unread) {
            if (count > 0 && candidate !== currentTarget) {
                key = candidate;
                break;
            }
        }
    }

    if (!key) {
        noticeDiv.textContent = '';
        noticeDiv.dataset.target = '';
        noticeDiv.classList.add('hidden');
        return;
    }

    const count = unread.get(key);
    const name = key === '*' ? '群发' : key;
    noticeDiv.textContent = name + ' 发来 ' + count + ' 条新消息，点击查看';
    noticeDiv.dataset.target = key;
    noticeDiv.classList.remove('hidden');
}

function selectTarget(key) {
    if (!key) {
        return;
    }
    currentTarget = key;
    unread.delete(key);
    if (lastUnread === key) {
        lastUnread = '';
    }
    updateTargetHighlight();
    updateBadges();
    updateNotice();
    renderConversation();
}

targetList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-target]');
    if (button) {
        selectTarget(button.dataset.target);
    }
});

noticeDiv.addEventListener('click', () => {
    if (noticeDiv.dataset.target) {
        selectTarget(noticeDiv.dataset.target);
    }
});

// 轮询

function stopPolling() {
    pollGeneration++;
}

async function pollLoop(generation) {
    while (generation === pollGeneration) {
        try {
            const data = await api('/api/messages?since=' + lastId);
            if (generation !== pollGeneration) {
                return;
            }

            ingest(data.messages || [], true);
            renderUsers(data.users || []);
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

async function startChat(username) {
    currentUsername = username;
    lastId = 0;
    currentTarget = '*';
    messages.length = 0;
    unread.clear();
    lastUnread = '';
    messageList.textContent = '';
    chatMessageDiv.textContent = '';
    conversationTitle.textContent = '当前会话：群发';
    showChatView(username);

    const generation = ++pollGeneration;

    try {
        // 首屏快照：wait=0 立即返回历史消息和在线列表
        const snapshot = await api('/api/messages?since=0&wait=0');
        if (generation !== pollGeneration) {
            return;
        }
        ingest(snapshot.messages || [], false);
        renderUsers(snapshot.users || []);
        renderConversation();
        if (typeof snapshot.last_id === 'number' && snapshot.last_id > lastId) {
            lastId = snapshot.last_id;
        }
        updateBadges();
        updateNotice();
    } catch (e) {
        if (generation !== pollGeneration) {
            return;
        }
        if (e.auth) {
            return;
        }
        showMessage(chatMessageDiv, e.message, false);
        return;
    }

    pollLoop(generation);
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
            // 401 时 api() 已清理状态；其它错误也按已登出处理
        }
        clearSession();
        currentUsername = '';
        currentTarget = '*';
        messages.length = 0;
        unread.clear();
        lastUnread = '';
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

// 页面加载：有 token 就直接进入聊天
(function init() {
    const token = sessionStorage.getItem(TOKEN_KEY);
    const username = sessionStorage.getItem(USER_KEY);
    if (token && username) {
        startChat(username);
    } else {
        showLoginView();
    }
})();