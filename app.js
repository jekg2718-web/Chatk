'use strict';

/* ونسة — واجهة التطبيق */

const $ = (sel) => document.querySelector(sel);

const state = {
  me: null,
  chats: [],
  peer: null,
  messages: [],
  online: new Set(),
  stream: null,
  streamErrors: 0,
  durable: true,
  authMode: 'login',
  typingHideTimer: null,
  lastTypingSent: 0,
  installEvent: null,
  signupCodeRequired: false,
};

/* ------------------------------- أدوات ------------------------------- */

async function api(path, options = {}) {
  const opts = { credentials: 'same-origin', ...options };
  if (opts.body && typeof opts.body !== 'string') {
    opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, opts);
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* ردود فاضية */
  }
  if (!res.ok) {
    const err = new Error(data.message || 'حصل خطأ، جرّب تاني');
    err.status = res.status;
    throw err;
  }
  return data;
}

const timeFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { day: 'numeric', month: 'short' });

function fmtTime(iso) {
  try {
    return timeFmt.format(new Date(iso));
  } catch {
    return '';
  }
}

function isSameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function fmtListTime(iso) {
  const d = new Date(iso);
  const now = new Date();
  if (isSameDay(d, now)) return fmtTime(iso);
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (isSameDay(d, yest)) return 'أمبارح';
  return dateFmt.format(d);
}

function dayLabel(d) {
  const now = new Date();
  if (isSameDay(d, now)) return 'النهاردة';
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (isSameDay(d, yest)) return 'أمبارح';
  return dateFmt.format(d);
}

function initial(name) {
  const n = String(name || '?').trim();
  return n ? n[0].toUpperCase() : '?';
}

function avatarColor(name) {
  let h = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return `hsl(${h} 45% 42%)`;
}

function toast(text, ms = 2600) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.hidden = false;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.hidden = true;
  }, ms);
}

/* ------------------------------ الوضع الليلي ------------------------------ */

const THEME_KEY = 'chatk-theme';

function systemTheme() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function currentTheme() {
  try {
    return localStorage.getItem(THEME_KEY) || systemTheme();
  } catch {
    return systemTheme();
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* التخزين المحلي مقفول — نتجاهل */
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#261D32' : '#603C92');
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_KEY);
  } catch {
    saved = null;
  }
  if (saved === 'dark' || saved === 'light') applyTheme(saved);
  else document.documentElement.removeAttribute('data-theme');

  document.querySelectorAll('.js-theme').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
    });
  });
}

/* ------------------------------- الشاشات ------------------------------- */

function showScreen(name) {
  for (const s of ['auth', 'list', 'chat']) {
    $('#screen-' + s).hidden = s !== name;
  }
  if (name === 'auth') {
    setTimeout(() => $('#auth-username').focus(), 120);
  }
}

/* --------------------------- تسجيل الدخول --------------------------- */

function setAuthMode(mode) {
  state.authMode = mode;
  document.querySelectorAll('.tab').forEach((tab) => {
    const active = tab.dataset.tab === mode;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  $('#display-wrap').hidden = mode !== 'register';
  $('#auth-submit').textContent = mode === 'register' ? 'اعمل الحساب' : 'دخول';
  $('#auth-password').setAttribute('autocomplete', mode === 'register' ? 'new-password' : 'current-password');
  $('#auth-error').textContent = '';
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => setAuthMode(tab.dataset.tab));
});

$('#auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const username = $('#auth-username').value.trim();
  const password = $('#auth-password').value;
  const displayName = $('#auth-display').value.trim();
  const code = $('#auth-code').value.trim();
  const btn = $('#auth-submit');
  const errBox = $('#auth-error');

  errBox.textContent = '';

  if (!username) return (errBox.textContent = 'اكتب اسم المستخدم');
  if (!password) return (errBox.textContent = 'اكتب كلمة المرور');

  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = 'لحظة…';

  try {
    const path = state.authMode === 'register' ? '/api/register' : '/api/login';
    const data = await api(path, { method: 'POST', body: { username, password, displayName, code } });
    enterApp(data);
  } catch (err) {
    errBox.textContent = err.message;
    if (err.status === 409) {
      setTimeout(() => setAuthMode('login'), 1200);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
});

/* ------------------------------ التطبيق ------------------------------ */

function enterApp(data) {
  state.me = data.user;
  state.chats = data.chats || [];
  state.durable = data.durable !== false;
  state.messages = [];
  state.peer = null;

  $('#me-username').textContent = state.me.username;
  $('#warn-banner').hidden = state.durable;
  $('#auth-password').value = '';

  showScreen('list');
  renderChats();
  connectStream();
  startHeartbeat();
  registerServiceWorker();
}

$('#btn-logout').addEventListener('click', async () => {
  if (!confirm('تسجيل الخروج؟')) return;
  try {
    await api('/api/logout', { method: 'POST' });
  } catch {
    /* حتى لو فشل، نخرج محليًا */
  }
  if (state.stream) state.stream.close();
  state.stream = null;
  state.me = null;
  state.chats = [];
  state.messages = [];
  state.peer = null;
  showScreen('auth');
});

/* --------------------------- قائمة المحادثات --------------------------- */

function renderChats() {
  const list = $('#chat-list');
  list.innerHTML = '';
  const chats = state.chats;
  $('#list-empty').hidden = chats.length > 0;
  $('#chat-list').hidden = chats.length === 0;

  for (const chat of chats) {
    const li = document.createElement('li');
    li.className = 'chat-item';
    li.dataset.peer = chat.peer.id;

    const av = document.createElement('div');
    av.className = 'avatar' + (state.online.has(chat.peer.id) ? ' online' : '');
    av.style.background = avatarColor(chat.peer.username);
    av.textContent = initial(chat.peer.displayName || chat.peer.username);

    const main = document.createElement('div');
    main.className = 'chat-main';

    const row = document.createElement('div');
    row.className = 'chat-row';
    const name = document.createElement('div');
    name.className = 'chat-name';
    name.textContent = chat.peer.displayName || chat.peer.username;
    const time = document.createElement('div');
    time.className = 'chat-time';
    time.textContent = fmtListTime(chat.last.at);
    row.append(name, time);

    const preview = document.createElement('div');
    preview.className = 'chat-preview';
    const mine = chat.last.from === state.me.id;
    preview.textContent = (mine ? 'إنت: ' : '') + chat.last.body.replace(/\s+/g, ' ').slice(0, 90);

    main.append(row, preview);
    li.append(av, main);

    if (chat.unread > 0) {
      const badge = document.createElement('div');
      badge.className = 'badge';
      badge.textContent = chat.unread > 99 ? '99+' : String(chat.unread);
      li.append(badge);
    }

    li.addEventListener('click', () => openChat(chat.peer));
    list.append(li);
  }

  updateTitle();
}

function updateTitle() {
  const unread = state.chats.reduce((sum, c) => sum + (c.unread || 0), 0);
  document.title = unread > 0 ? `(${unread}) شاتك` : 'شاتك';
}

async function refreshChats() {
  try {
    const data = await api('/api/chats');
    state.chats = data.chats || [];
    renderChats();
  } catch (err) {
    if (err.status === 401) handleSignedOut();
  }
}

function bumpChat(message) {
  const peerId = message.from === state.me.id ? message.to : message.from;
  let chat = state.chats.find((c) => c.peer.id === peerId);

  if (!chat) {
    refreshChats();
    return;
  }

  chat.last = {
    id: message.id,
    from: message.from,
    body: message.body,
    at: message.at,
    readAt: message.readAt || null,
  };
  if (message.from !== state.me.id && !(state.peer && state.peer.id === peerId)) {
    chat.unread = (chat.unread || 0) + 1;
  }
  state.chats = [chat, ...state.chats.filter((c) => c !== chat)];
  renderChats();
}

/* ------------------------------ المحادثة ------------------------------ */

async function openChat(peer) {
  state.peer = peer;
  state.messages = [];

  $('#peer-name').textContent = peer.displayName || peer.username;
  const av = $('#peer-avatar');
  av.textContent = initial(peer.displayName || peer.username);
  av.style.background = avatarColor(peer.username);
  setPeerStatus(state.online.has(peer.id));

  $('#messages').innerHTML = '';
  $('#typing').hidden = true;
  showScreen('chat');

  try {
    const data = await api('/api/messages?peer=' + encodeURIComponent(peer.id));
    state.messages = data.messages || [];
    renderMessages();
    setPeerStatus(!!data.online);
    await markRead();
  } catch (err) {
    toast(err.message);
  }
}

function setPeerStatus(online) {
  const el = $('#peer-status');
  el.textContent = online ? 'متصل الآن' : 'مش متصل';
  el.classList.toggle('online', !!online);
}

function scrollToBottom(force) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (force || nearBottom) {
    requestAnimationFrame(() => {
      box.scrollTop = box.scrollHeight;
    });
  }
}

function daySeparator(date) {
  const el = document.createElement('div');
  el.className = 'day-sep';
  el.textContent = dayLabel(date);
  return el;
}

function bubble(message) {
  const el = document.createElement('div');
  el.className = 'msg ' + (message.from === state.me.id ? 'mine' : 'theirs');
  el.dataset.id = String(message.id);

  const text = document.createElement('span');
  text.className = 'msg-text';
  text.textContent = message.body;

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const t = document.createElement('span');
  t.textContent = fmtTime(message.at);
  meta.append(t);

  if (message.from === state.me.id) {
    const tick = document.createElement('span');
    tick.className = 'tick' + (message.readAt ? ' read' : '');
    tick.textContent = message.readAt ? '✓✓' : '✓';
    meta.append(tick);
  }

  el.append(text, meta);
  return el;
}

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = '';
  let lastDay = null;
  for (const m of state.messages) {
    const d = new Date(m.at);
    const key = d.toDateString();
    if (key !== lastDay) {
      box.append(daySeparator(d));
      lastDay = key;
    }
    box.append(bubble(m));
  }
  scrollToBottom(true);
}

function appendMessage(message) {
  if (state.messages.some((m) => m.id === message.id)) return;
  const box = $('#messages');
  const last = state.messages[state.messages.length - 1];
  if (!last || new Date(last.at).toDateString() !== new Date(message.at).toDateString()) {
    box.append(daySeparator(new Date(message.at)));
  }
  state.messages.push(message);
  box.append(bubble(message));
  scrollToBottom(false);
}

async function markRead() {
  if (!state.peer) return;
  try {
    await api('/api/read', { method: 'POST', body: { peer: state.peer.id } });
    const chat = state.chats.find((c) => c.peer.id === state.peer.id);
    if (chat) {
      chat.unread = 0;
      renderChats();
    }
  } catch {
    /* نتجاهل */
  }
}

$('#btn-back').addEventListener('click', () => {
  state.peer = null;
  showScreen('list');
  refreshChats();
});

$('#composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#input');
  const body = input.value.trim();
  if (!body || !state.peer) return;

  input.value = '';
  autoGrow(input);

  try {
    const data = await api('/api/messages', { method: 'POST', body: { to: state.peer.id, body } });
    appendMessage(data.message);
    bumpChat(data.message);
  } catch (err) {
    input.value = body;
    autoGrow(input);
    toast(err.message);
  }
});

function autoGrow(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}

$('#input').addEventListener('input', () => {
  autoGrow($('#input'));
  const now = Date.now();
  if (state.peer && now - state.lastTypingSent > 3000) {
    state.lastTypingSent = now;
    api('/api/typing', { method: 'POST', body: { to: state.peer.id } }).catch(() => {});
  }
});

$('#input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && window.innerWidth > 720) {
    event.preventDefault();
    $('#composer').requestSubmit();
  }
});

/* --------------------------- البحث عن مستخدم --------------------------- */

function openSheet() {
  $('#sheet').hidden = false;
  $('#search-input').value = '';
  $('#search-results').innerHTML = '';
  $('#search-empty').hidden = true;
  setTimeout(() => $('#search-input').focus(), 80);
}

function closeSheet() {
  $('#sheet').hidden = true;
}

$('#btn-new').addEventListener('click', openSheet);
$('#btn-start').addEventListener('click', openSheet);
$('#sheet-close').addEventListener('click', closeSheet);
$('#sheet').addEventListener('click', (event) => {
  if (event.target === $('#sheet')) closeSheet();
});

let searchTimer = null;
$('#search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = $('#search-input').value.trim();
  if (!q) {
    $('#search-results').innerHTML = '';
    $('#search-empty').hidden = true;
    return;
  }
  searchTimer = setTimeout(async () => {
    try {
      const data = await api('/api/search?q=' + encodeURIComponent(q));
      renderSearch(data.users || []);
    } catch (err) {
      toast(err.message);
    }
  }, 220);
});

function renderSearch(users) {
  const list = $('#search-results');
  list.innerHTML = '';
  $('#search-empty').hidden = users.length > 0;

  for (const user of users) {
    const li = document.createElement('li');
    li.className = 'chat-item';

    const av = document.createElement('div');
    av.className = 'avatar' + (state.online.has(user.id) ? ' online' : '');
    av.style.background = avatarColor(user.username);
    av.textContent = initial(user.displayName || user.username);

    const main = document.createElement('div');
    main.className = 'chat-main';
    const name = document.createElement('div');
    name.className = 'chat-name';
    name.textContent = user.displayName || user.username;
    const uname = document.createElement('div');
    uname.className = 'chat-preview';
    uname.dir = 'ltr';
    uname.style.textAlign = 'right';
    uname.textContent = '@' + user.username;
    main.append(name, uname);

    li.append(av, main);
    li.addEventListener('click', () => {
      closeSheet();
      openChat(user);
    });
    list.append(li);
  }
}

/* --------------------------- البث اللحظي --------------------------- */

function connectStream() {
  if (state.stream) state.stream.close();
  const es = new EventSource('/api/stream');
  state.stream = es;
  state.streamErrors = 0;

  es.onmessage = (event) => {
    state.streamErrors = 0;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    handleEvent(payload);
  };

  es.onerror = async () => {
    state.streamErrors += 1;
    if (state.streamErrors >= 3) {
      try {
        await api('/api/me');
      } catch (err) {
        if (err.status === 401) handleSignedOut();
      }
    }
  };
}

function handleEvent(payload) {
  if (payload.type === 'message') {
    const m = payload.message;
    const inActiveChat =
      state.peer && ((m.from === state.peer.id && m.to === state.me.id) || (m.from === state.me.id && m.to === state.peer.id));

    if (inActiveChat) {
      appendMessage(m);
      if (m.from === state.peer.id) markRead();
      else scrollToBottom(false);
    }
    bumpChat(m);
    if (m.from !== state.me.id && !inActiveChat) toast('رسالة جديدة');
  }

  if (payload.type === 'read') {
    for (const m of state.messages) {
      if (m.from === state.me.id && m.id <= payload.upTo && !m.readAt) {
        m.readAt = new Date().toISOString();
        const el = document.querySelector(`.msg[data-id="${m.id}"] .tick`);
        if (el) {
          el.textContent = '✓✓';
          el.classList.add('read');
        }
      }
    }
  }

  if (payload.type === 'typing') {
    if (state.peer && payload.from === state.peer.id) {
      $('#typing').hidden = false;
      clearTimeout(state.typingHideTimer);
      state.typingHideTimer = setTimeout(() => {
        $('#typing').hidden = true;
      }, 3200);
    }
  }

  if (payload.type === 'presence') {
    if (payload.online) state.online.add(payload.userId);
    else state.online.delete(payload.userId);
    if (state.peer && state.peer.id === payload.userId) setPeerStatus(payload.online);
    renderChats();
  }
}

function handleSignedOut() {
  if (state.stream) state.stream.close();
  state.stream = null;
  state.me = null;
  showScreen('auth');
  toast('انتهت الجلسة، سجّل دخول تاني');
}

/* ----------------------- إبقاء السيرفر صاحي ----------------------- */

function startHeartbeat() {
  const ping = () => {
    if (!state.me || document.visibilityState !== 'visible') return;
    api('/api/ping', { method: 'POST' }).catch(() => {});
  };
  setInterval(ping, 45000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      ping();
      if (state.me) refreshChats();
    }
  });
}

/* --------------------------- تثبيت التطبيق --------------------------- */

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  state.installEvent = event;
  $('#btn-install').hidden = false;
});

$('#btn-install').addEventListener('click', async () => {
  if (!state.installEvent) return;
  state.installEvent.prompt();
  try {
    await state.installEvent.userChoice;
  } catch {}
  state.installEvent = null;
  $('#btn-install').hidden = true;
});

window.addEventListener('appinstalled', () => {
  $('#btn-install').hidden = true;
  toast('تم تثبيت شاتك على الشاشة 🎉');
});

/* ------------------------------ البدء ------------------------------ */

(async function boot() {
  initTheme();
  setAuthMode('login');
  registerServiceWorker();

  try {
    const cfg = await api('/api/config');
    state.signupCodeRequired = !!cfg.signupCodeRequired;
    $('#code-wrap').hidden = !state.signupCodeRequired;
  } catch {
    /* السيرفر لسه بيصحى */
  }
  try {
    const data = await api('/api/me');
    enterApp(data);
  } catch (err) {
    if (err.status !== 401) {
      /* السيرفر صاحي لكن حصل خطأ آخر */
    }
    showScreen('auth');
  }
})();
