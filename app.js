'use strict';

/* شاتك — واجهة التطبيق */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  me: null,
  chats: [],
  active: null, // { type:'dm'|'group', id, peer?, group? }
  messages: [],
  groupMembers: [],
  online: new Set(),
  stream: null,
  streamErrors: 0,
  durable: true,
  authMode: 'login',
  typingHideTimer: null,
  lastTypingSent: 0,
  installEvent: null,
  signupCodeRequired: false,
  wallpaper: true,
  selectedMembers: [],
  profileUser: null,
  recording: null,
  currentAudio: null,
  replyTo: null,
  editing: null,
  menuChat: null,
  push: { enabled: false },
  locked: false,
  hiddenAt: 0,
  hiddenCount: 0,
};

/* ------------------------------- أدوات ------------------------------- */

const TOKEN_KEY = 'chatk-token';

function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* التخزين المحلي مقفول */
  }
}

function mediaUrl(id) {
  const token = getToken();
  return '/api/media/' + id + (token ? '?t=' + encodeURIComponent(token) : '');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function api(path, options = {}) {
  const opts = { credentials: 'same-origin', ...options };
  const token = getToken();
  if (token) opts.headers = { 'X-Session': token, ...(opts.headers || {}) };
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
    if (res.status === 401 && !path.startsWith('/api/login') && !path.startsWith('/api/register')) setToken('');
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

function groupColor(name) {
  let h = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) h = (h * 37 + s.charCodeAt(i)) % 360;
  return `hsl(${(h + 260) % 360} 42% 45%)`;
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

/* صور رمزية */

function avatarEl(user, extra = '') {
  const el = document.createElement('div');
  el.className = 'avatar ' + extra;
  const name = (user && (user.displayName || user.username)) || '?';
  if (user && user.avatar) {
    const img = document.createElement('img');
    img.src = mediaUrl(user.avatar);
    img.alt = '';
    img.loading = 'lazy';
    el.append(img);
    el.classList.add('has-img');
  } else {
    el.textContent = initial(name);
    el.style.background = avatarColor(name);
  }
  return el;
}

function groupAvatarEl(group, extra = '') {
  const el = document.createElement('div');
  el.className = 'avatar avatar-group ' + extra;
  if (group && group.photo) {
    const img = document.createElement('img');
    img.src = mediaUrl(group.photo);
    img.alt = '';
    img.loading = 'lazy';
    el.append(img);
    el.classList.add('has-img');
    return el;
  }
  el.textContent = initial(group && group.name ? group.name : '?');
  el.style.background = groupColor(group && group.name ? group.name : '?');
  return el;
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
    /* التخزين المحلي مقفول */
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

  $$('.js-theme').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
    });
  });
}

/* ------------------------------- خلفية المحادثة ------------------------------- */

const WALLPAPER_KEY = 'chatk-wallpaper';

function wallpaperOn() {
  try {
    return localStorage.getItem(WALLPAPER_KEY) !== 'off';
  } catch {
    return true;
  }
}

function applyWallpaper(on) {
  state.wallpaper = !!on;
  document.documentElement.dataset.wallpaper = on ? 'on' : 'off';
  const toggle = document.getElementById('wallpaper-toggle');
  if (toggle) toggle.checked = !!on;
  try {
    localStorage.setItem(WALLPAPER_KEY, on ? 'on' : 'off');
  } catch {
    /* التخزين المحلي مقفول */
  }
}

$('#wallpaper-toggle').addEventListener('change', (event) => {
  applyWallpaper(event.target.checked);
});

/* ------------------------------- نسخة التطبيق ------------------------------- */

function setVersions(version) {
  for (const id of ['auth-version', 'app-version', 'splash-version']) {
    const el = document.getElementById(id);
    if (el) el.textContent = 'v' + version;
  }
}

/* ------------------------------- شاشة التحميل ------------------------------- */

function showSplash(text, canRetry) {
  const box = $('#splash');
  if (!box) return;
  box.hidden = false;
  $('#splash-text').textContent = text;
  $('#splash-retry').hidden = !canRetry;
}

function hideSplash() {
  const box = $('#splash');
  if (box) box.hidden = true;
}

$('#splash-retry').addEventListener('click', () => location.reload());

/* ------------------------------- الشاشات ------------------------------- */

function showScreen(name) {
  for (const s of ['auth', 'list', 'chat']) {
    $('#screen-' + s).hidden = s !== name;
  }
  if (name === 'auth') {
    setTimeout(() => $('#auth-username').focus(), 120);
  }
}

function openSheet(id) {
  $('#' + id).hidden = false;
}

function closeSheet(id) {
  $('#' + id).hidden = true;
}

$$('.sheet').forEach((sheet) => {
  sheet.addEventListener('click', (event) => {
    if (event.target === sheet) sheet.hidden = true;
  });
});

$$('.sheet-close').forEach((btn) => {
  btn.addEventListener('click', () => {
    const sheet = btn.closest('.sheet');
    if (sheet) sheet.hidden = true;
  });
});

/* --------------------------- تسجيل الدخول --------------------------- */

function setAuthMode(mode) {
  state.authMode = mode;
  $$('.tab').forEach((tab) => {
    const active = tab.dataset.tab === mode;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  $('#display-wrap').hidden = mode !== 'register';
  $('#auth-submit').textContent = mode === 'register' ? 'اعمل الحساب' : 'دخول';
  $('#auth-password').setAttribute('autocomplete', mode === 'register' ? 'new-password' : 'current-password');
  $('#auth-error').textContent = '';
}

$$('.tab').forEach((tab) => {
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
    if (err.status === 409) setTimeout(() => setAuthMode('login'), 1200);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
});

/* ------------------------------ التطبيق ------------------------------ */

function enterApp(data) {
  if (data.token) setToken(data.token);
  if (data.version) setVersions(data.version);
  state.me = data.user;
  state.chats = data.chats || [];
  state.hiddenCount = data.hidden || 0;
  state.durable = data.durable !== false;
  state.messages = [];
  state.active = null;

  $('#me-username').textContent = state.me.username;
  $('#warn-banner').hidden = state.durable;
  $('#auth-password').value = '';

  showScreen('list');
  renderChats();
  refreshChats();
  loadRequests();
  connectStream();
  startHeartbeat();
  registerServiceWorker();
  // 2.9: الإشعارات اتشالت
  if (lockConfig()) showLock();
}

$('#btn-me').addEventListener('click', () => openProfile(state.me.id));

async function doLogout() {
  if (!confirm('تسجيل الخروج؟')) return;
  try {
    await api('/api/logout', { method: 'POST' });
  } catch {
    /* نخرج محليًا على أي حال */
  }
  setToken('');
  if (state.stream) state.stream.close();
  state.stream = null;
  state.me = null;
  state.chats = [];
  state.messages = [];
  state.active = null;
  closeSheet('sheet-profile');
  showScreen('auth');
}

$('#profile-logout').addEventListener('click', doLogout);

/* ------------------------- الضغط المطوّل ------------------------- */

function attachLongPress(el, handler) {
  let timer = null;
  const start = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      el.dataset.longPressed = '1';
      setTimeout(() => delete el.dataset.longPressed, 600);
      handler();
    }, 520);
  };
  const cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  el.addEventListener('touchstart', start, { passive: true });
  el.addEventListener('touchend', cancel);
  el.addEventListener('touchmove', cancel);
  el.addEventListener('touchcancel', cancel);
  el.addEventListener('mousedown', start);
  el.addEventListener('mouseup', cancel);
  el.addEventListener('mouseleave', cancel);
  el.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    handler();
  });
}

/* --------------------------- قائمة المحادثات --------------------------- */

function previewText(chat) {
  const last = chat.last;
  if (!last) return chat.type === 'group' ? 'جروب جديد' : 'ابدأ المحادثة';
  let text = last.body || '';
  if (last.kind === 'image') text = '📷 صورة';
  else if (last.kind === 'voice') text = '🎤 رسالة صوتية';
  else if (last.kind === 'deleted') text = 'اتحذفت الرسالة';
  if (chat.type === 'group' && last.from !== state.me.id) {
    const member = state.groupMembers.find((m) => m.id === last.from);
    const name = member ? member.displayName || member.username : '';
    if (name) text = name + ': ' + text;
  } else if (chat.type === 'dm' && last.from === state.me.id) {
    text = 'إنت: ' + text;
  }
  return text.replace(/\s+/g, ' ').slice(0, 90);
}

function renderChats() {
  const list = $('#chat-list');
  list.innerHTML = '';
  const archived = state.chats.filter((c) => c.archived);
  const chats = state.chats.filter((c) => !c.archived);
  state.archivedCount = archived.length;
  const anyRow = chats.length > 0 || archived.length > 0 || state.hiddenCount > 0;
  $('#list-empty').hidden = anyRow;
  list.hidden = !anyRow;

  for (const chat of chats) {
    const li = document.createElement('li');
    li.className = 'chat-item';
    li.dataset.key = chat.key;

    const av =
      chat.type === 'group'
        ? groupAvatarEl(chat.group)
        : avatarEl(chat.peer, state.online.has(chat.peer.id) ? 'online' : '');

    const main = document.createElement('div');
    main.className = 'chat-main';

    const row = document.createElement('div');
    row.className = 'chat-row';
    const name = document.createElement('div');
    name.className = 'chat-name';
    name.textContent = chat.type === 'group' ? chat.group.name : chat.peer.displayName || chat.peer.username;
    const time = document.createElement('div');
    time.className = 'chat-time';
    if (chat.muted) {
      const muted = document.createElement('span');
      muted.className = 'chat-muted';
      muted.textContent = '🔕';
      time.append(muted);
    }
    const timeText = document.createElement('span');
    timeText.textContent = chat.last ? fmtListTime(chat.last.at) : '';
    time.append(timeText);
    row.append(name, time);

    const preview = document.createElement('div');
    preview.className = 'chat-preview';
    preview.textContent = previewText(chat);

    main.append(row, preview);
    li.append(av, main);

    if (chat.unread > 0) {
      const badge = document.createElement('div');
      badge.className = 'badge' + (chat.muted ? ' badge-muted' : '');
      badge.textContent = chat.unread > 99 ? '99+' : String(chat.unread);
      li.append(badge);
    }

    li.addEventListener('click', () => {
      if (li.dataset.longPressed === '1') return;
      if (chat.type === 'group') openChat({ type: 'group', id: chat.id, group: chat.group });
      else openChat({ type: 'dm', id: chat.peer.id, peer: chat.peer });
    });
    attachLongPress(li, () => openChatMenu(chat));
    list.append(li);
  }

  if (archived.length) {
    const li = document.createElement('li');
    li.className = 'chat-item archive-row';
    const icon = document.createElement('div');
    icon.className = 'archive-icon';
    icon.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/></svg>';
    const main = document.createElement('div');
    main.className = 'chat-main';
    const name = document.createElement('div');
    name.className = 'chat-name';
    name.textContent = 'المحادثات المؤرشفة';
    const count = document.createElement('div');
    count.className = 'chat-preview';
    count.textContent = archived.length === 1 ? 'محادثة واحدة' : archived.length + ' محادثات';
    main.append(name, count);
    li.append(icon, main);
    li.addEventListener('click', openArchive);
    list.append(li);
  }

  if (state.hiddenCount > 0) {
    const li = document.createElement('li');
    li.className = 'chat-item archive-row hidden-row';
    const icon = document.createElement('div');
    icon.className = 'archive-icon';
    icon.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.6"/><path d="M4 20L20 4"/></svg>';
    const main = document.createElement('div');
    main.className = 'chat-main';
    const name = document.createElement('div');
    name.className = 'chat-name';
    name.textContent = 'المحادثات المخفية';
    const count = document.createElement('div');
    count.className = 'chat-preview';
    count.textContent = state.hiddenCount === 1 ? 'محادثة واحدة' : state.hiddenCount + ' محادثات';
    main.append(name, count);
    li.append(icon, main);
    li.addEventListener('click', openHidden);
    list.append(li);
  }

  updateTitle();
}

function updateTitle() {
  const unread = state.chats.reduce((sum, c) => sum + (c.muted ? 0 : c.unread || 0), 0);
  document.title = unread > 0 ? `(${unread}) شاتك` : 'شاتك';
}

async function refreshChats() {
  try {
    const data = await api('/api/chats');
    state.chats = data.chats || [];
    state.hiddenCount = data.hidden || 0;
    renderChats();
  } catch (err) {
    if (err.status === 401) handleSignedOut();
  }
}

function findChat(key) {
  return state.chats.find((c) => c.key === key);
}

function bumpChat(message) {
  const key = message.groupId ? 'g:' + message.groupId : 'dm:' + (message.from === state.me.id ? message.to : message.from);
  const chat = findChat(key);
  if (!chat) {
    refreshChats();
    return;
  }
  chat.last = {
    id: message.id,
    from: message.from,
    kind: message.kind,
    body: message.body,
    at: message.at,
    readAt: message.readAt || null,
  };
  const inActive =
    state.active &&
    ((state.active.type === 'group' && state.active.id === message.groupId) ||
      (state.active.type === 'dm' && !message.groupId && state.active.id === (message.from === state.me.id ? message.to : message.from)));

  if (message.from !== state.me.id && !inActive) chat.unread = (chat.unread || 0) + 1;
  state.chats = [chat, ...state.chats.filter((c) => c !== chat)];
  renderChats();
}

/* --------------------------- البحث عن مستخدم --------------------------- */

function openNewChatSheet() {
  openSheet('sheet');
  $('#search-input').value = '';
  $('#search-results').innerHTML = '';
  $('#search-empty').hidden = true;
  setTimeout(() => $('#search-input').focus(), 80);
}

$('#btn-new').addEventListener('click', openNewChatSheet);
$('#btn-start').addEventListener('click', openNewChatSheet);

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

function userRow(user, onPick, trailing) {
  const li = document.createElement('li');
  li.className = 'chat-item';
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
  li.append(avatarEl(user), main);
  if (trailing) li.append(trailing);
  li.addEventListener('click', () => onPick(user));
  return li;
}

function renderSearch(users) {
  const list = $('#search-results');
  list.innerHTML = '';
  $('#search-empty').hidden = users.length > 0;
  for (const user of users) {
    list.append(
      userRow(user, (picked) => {
        closeSheet('sheet');
        openProfile(picked.id);
      })
    );
  }
}

/* ------------------------------ المحادثة ------------------------------ */

function activeTarget() {
  if (!state.active) return {};
  return state.active.type === 'group' ? { group: state.active.id } : { to: state.active.id };
}

async function openChat(target, opts = {}) {
  state.active = target;
  state.messages = [];
  state.groupMembers = [];
  clearReply();
  clearEdit();

  if (target.type === 'group') {
    $('#peer-name').textContent = target.group ? target.group.name : 'جروب';
    $('#peer-avatar').replaceWith(Object.assign(groupAvatarEl({ name: $('#peer-name').textContent }), { id: 'peer-avatar' }));
    setPeerStatus(null);
  } else {
    const peer = target.peer;
    $('#peer-name').textContent = peer.displayName || peer.username;
    $('#peer-avatar').replaceWith(Object.assign(avatarEl(peer), { id: 'peer-avatar' }));
    setPeerStatus(state.online.has(peer.id));
  }

  $('#messages').innerHTML = '';
  $('#typing').hidden = true;
  hideChatError();
  showScreen('chat');

  try {
    let query =
      target.type === 'group' ? 'group=' + encodeURIComponent(target.id) : 'peer=' + encodeURIComponent(target.id);
    if (opts.aroundId) query += '&before=' + (Number(opts.aroundId) + 1);
    const data = await api('/api/messages?' + query);
    state.messages = data.messages || [];
    if (target.type === 'group') {
      state.groupMembers = data.group.members || [];
      state.active.group = data.group;
      $('#peer-name').textContent = data.group.name;
      setPeerStatus(memberLabel(data.group.members.length));
    } else {
      setPeerStatus(!!data.online);
    }
    renderMessages();
    if (opts.highlight) highlightMessage(opts.highlight);
    await markRead();
  } catch (err) {
    if (err.status === 401) {
      handleSignedOut();
      return;
    }
    showChatError(
      err.status ? err.message : 'مش قادر يوصل للسيرفر — اتأكد من النت وجرّب تاني',
      () => openChat(target)
    );
  }
}

function showChatError(message, retry) {
  state.chatRetry = retry;
  const box = $('#chat-error');
  box.hidden = false;
  $('#chat-error-text').textContent = message || 'مش قادر يحمّل المحادثة';
}

function hideChatError() {
  const box = $('#chat-error');
  if (box) box.hidden = true;
}

$('#chat-retry').addEventListener('click', () => {
  hideChatError();
  if (state.chatRetry) state.chatRetry();
});

function memberLabel(count) {
  if (count === 1) return 'عضو واحد';
  if (count === 2) return 'عضوين';
  return count + ' أعضاء';
}

function setPeerStatus(online) {
  const el = $('#peer-status');
  if (online === null) {
    el.textContent = '';
    el.classList.remove('online');
    return;
  }
  if (typeof online === 'string') {
    el.textContent = online;
    el.classList.remove('online');
    return;
  }
  el.textContent = online ? 'متصل الآن' : 'مش متصل';
  el.classList.toggle('online', !!online);
}

function scrollToBottom(force) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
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

function senderName(message) {
  const member = state.groupMembers.find((m) => m.id === message.from);
  if (!member) return 'عضو';
  return member.displayName || member.username;
}

function bubble(message) {
  const mine = message.from === state.me.id;
  const el = document.createElement('div');
  el.className = 'msg ' + (mine ? 'mine' : 'theirs') + (message.kind !== 'text' ? ' msg-media' : '');
  el.dataset.id = String(message.id);

  if (!mine && state.active && state.active.type === 'group') {
    const who = document.createElement('div');
    who.className = 'msg-sender';
    who.textContent = senderName(message);
    el.append(who);
  }

  if (message.replyTo && message.kind !== 'deleted') {
    const quote = document.createElement('div');
    quote.className = 'msg-quote';
    const qName = document.createElement('div');
    qName.className = 'msg-quote-name';
    if (message.replyTo.from === state.me.id) qName.textContent = 'إنت';
    else if (state.active && state.active.type === 'group') qName.textContent = senderName({ from: message.replyTo.from });
    else qName.textContent = $('#peer-name').textContent || '';
    const qText = document.createElement('div');
    qText.className = 'msg-quote-text';
    const qKind = message.replyTo.kind;
    qText.textContent =
      qKind === 'image'
        ? '📷 صورة'
        : qKind === 'voice'
        ? '🎤 رسالة صوتية'
        : qKind === 'deleted'
        ? 'رسالة اتحذفت'
        : message.replyTo.body || '';
    quote.append(qName, qText);
    quote.addEventListener('click', (event) => {
      event.stopPropagation();
      jumpToMessage(message.replyTo.id);
    });
    el.append(quote);
  }

  if (message.kind === 'deleted') {
    const gone = document.createElement('span');
    gone.className = 'msg-text msg-deleted';
    gone.textContent = 'اتحذفت الرسالة';
    el.append(gone);
  } else if (message.kind === 'image' && message.mediaId) {
    const img = document.createElement('img');
    img.className = 'msg-img';
    img.src = mediaUrl(message.mediaId);
    img.alt = 'صورة';
    img.loading = 'lazy';
    img.addEventListener('load', () => scrollToBottom(false));
    img.addEventListener('click', () => openViewer(img.src));
    el.append(img);
  } else if (message.kind === 'voice' && message.mediaId) {
    el.append(voiceBubble(message));
  }

  if (message.body) {
    const text = document.createElement('span');
    text.className = 'msg-text';
    text.textContent = message.body;
    el.append(text);
  }

  if (message.reactions && message.reactions.length) {
    const wrap = document.createElement('div');
    wrap.className = 'msg-reacts';
    const counts = {};
    for (const r of message.reactions) counts[r.emoji] = (counts[r.emoji] || 0) + 1;
    for (const emoji of Object.keys(counts)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const mineReact = message.reactions.some((r) => r.user === state.me.id && r.emoji === emoji);
      chip.className = 'react-chip' + (mineReact ? ' mine' : '');
      chip.textContent = emoji + (counts[emoji] > 1 ? ' ' + counts[emoji] : '');
      chip.addEventListener('click', (event) => {
        event.stopPropagation();
        sendReaction(message.id, emoji);
      });
      wrap.append(chip);
    }
    el.append(wrap);
  }

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  if (message.edited) {
    const edited = document.createElement('span');
    edited.className = 'msg-edited';
    edited.textContent = 'معدّلة';
    meta.append(edited);
  }
  const t = document.createElement('span');
  t.textContent = fmtTime(message.at);
  meta.append(t);
  if (mine && !message.groupId) {
    const tick = document.createElement('span');
    tick.className = 'tick' + (message.readAt ? ' read' : '');
    tick.textContent = message.readAt ? '✓✓' : '✓';
    meta.append(tick);
  }
  el.append(meta);

  if (message.kind !== 'deleted') {
    attachLongPress(el, () => openMessageMenu(message));
  }
  return el;
}

function voiceBubble(message) {
  const wrap = document.createElement('div');
  wrap.className = 'voice';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'voice-play';
  btn.setAttribute('aria-label', 'تشغيل الرسالة الصوتية');
  btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7V5z"/></svg>';

  const bar = document.createElement('div');
  bar.className = 'voice-bar';
  const fill = document.createElement('div');
  fill.className = 'voice-fill';
  bar.append(fill);

  const dur = document.createElement('span');
  dur.className = 'voice-time';
  const total = message.media && message.media.duration ? message.media.duration : null;
  dur.textContent = total ? fmtDuration(total) : '0:00';

  let audio = null;
  let playing = false;

  const sync = () => {
    if (!audio) return;
    const pct = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
    fill.style.width = Math.min(100, pct) + '%';
    dur.textContent = fmtDuration(Math.floor(audio.currentTime)) + (audio.duration ? ' / ' + fmtDuration(Math.floor(audio.duration)) : '');
  };

  const ensure = () => {
    if (audio) return audio;
    audio = new Audio(mediaUrl(message.mediaId));
    audio.preload = 'auto';
    audio.addEventListener('timeupdate', sync);
    audio.addEventListener('ended', () => {
      playing = false;
      wrap.classList.remove('playing');
      fill.style.width = '0%';
      dur.textContent = total ? fmtDuration(total) : '0:00';
    });
    return audio;
  };

  btn.addEventListener('click', async () => {
    const a = ensure();
    if (playing) {
      a.pause();
      playing = false;
      wrap.classList.remove('playing');
      return;
    }
    if (state.currentAudio && state.currentAudio !== a) {
      state.currentAudio.pause();
      state.currentAudio = null;
    }
    state.currentAudio = a;
    try {
      await a.play();
      playing = true;
      wrap.classList.add('playing');
    } catch {
      toast('مش قادر يشغّل التسجيل');
    }
  });

  wrap.append(btn, bar, dur);
  return wrap;
}

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  const m = Math.floor(s / 60);
  return m + ':' + String(s % 60).padStart(2, '0');
}

function openViewer(src) {
  $('#viewer-img').src = src;
  $('#viewer').hidden = false;
}

$('#viewer-close').addEventListener('click', () => {
  $('#viewer').hidden = true;
  $('#viewer-img').src = '';
});

$('#viewer').addEventListener('click', (event) => {
  if (event.target === $('#viewer')) {
    $('#viewer').hidden = true;
    $('#viewer-img').src = '';
  }
});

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

function highlightMessage(id) {
  const el = document.querySelector('.msg[data-id="' + id + '"]');
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('msg-flash');
  setTimeout(() => el.classList.remove('msg-flash'), 2400);
}

function jumpToMessage(id) {
  const el = document.querySelector('.msg[data-id="' + id + '"]');
  if (el) {
    highlightMessage(id);
    return;
  }
  if (!state.active) return;
  openChat(state.active, { aroundId: id, highlight: id });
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
  if (!state.active) return;
  try {
    const body = state.active.type === 'group' ? { group: state.active.id } : { peer: state.active.id };
    await api('/api/read', { method: 'POST', body });
    const chat = findChat(state.active.type === 'group' ? 'g:' + state.active.id : 'dm:' + state.active.id);
    if (chat) {
      chat.unread = 0;
      renderChats();
    }
  } catch {
    /* نتجاهل */
  }
}

$('#btn-back').addEventListener('click', () => {
  state.active = null;
  showScreen('list');
  refreshChats();
});

/* --------------------------- الإرسال --------------------------- */

$('#composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#input');
  const body = input.value.trim();
  if (!body || !state.active) return;

  input.value = '';
  autoGrow(input);

  if (state.editing) {
    const target = state.editing;
    try {
      const data = await api('/api/messages/' + target.id, { method: 'PATCH', body: { body } });
      applyEditedMessage(data.message);
      clearEdit();
      toast('اتعدلت الرسالة');
    } catch (err) {
      input.value = body;
      autoGrow(input);
      toast(err.message || 'مش قادر يعدّل');
    }
    return;
  }

  try {
    const data = await api('/api/messages', {
      method: 'POST',
      body: { ...activeTarget(), body, kind: 'text', replyTo: state.replyTo ? state.replyTo.id : undefined },
    });
    appendMessage(data.message);
    bumpChat(data.message);
    clearReply();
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
  if (state.active && now - state.lastTypingSent > 3000) {
    state.lastTypingSent = now;
    api('/api/typing', { method: 'POST', body: activeTarget() }).catch(() => {});
  }
});

$('#input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && window.innerWidth > 720) {
    event.preventDefault();
    $('#composer').requestSubmit();
  }
});

/* --------------------------- الصور --------------------------- */

async function compressImage(file, maxSide = 1600, quality = 0.85) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (bitmap.close) bitmap.close();
  return { blob: blob || file, w, h };
}

async function uploadMedia(blob, kind, extra = {}) {
  const params = new URLSearchParams({ kind });
  if (state.active.type === 'group') params.set('group', state.active.id);
  else params.set('peer', state.active.id);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== null && v !== undefined) params.set(k, String(v));
  }
  const res = await fetch('/api/upload?' + params.toString(), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': blob.type || 'application/octet-stream' },
    body: blob,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new Error(data.message || 'فشل رفع الملف');
  return data.media;
}

async function sendMediaMessage(media, kind) {
  const data = await api('/api/messages', {
    method: 'POST',
    body: { ...activeTarget(), kind, mediaId: media.id, body: '', replyTo: state.replyTo ? state.replyTo.id : undefined },
  });
  appendMessage(data.message);
  bumpChat(data.message);
  clearReply();
}

$('#btn-attach').addEventListener('click', () => {
  if (!state.active) return;
  $('#file-input').click();
});

$('#file-input').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file || !state.active) return;
  const chatKey = state.active.type === 'group' ? 'g:' + state.active.id : 'dm:' + state.active.id;
  toast('بعت الصورة…');
  try {
    const { blob, w, h } = await compressImage(file, 1600, 0.85);
    const media = await uploadMedia(blob, 'image', { w, h });
    if (!state.active || (state.active.type === 'group' ? 'g:' + state.active.id : 'dm:' + state.active.id) !== chatKey) {
      toast('اتغيرت المحادثة — الصورة ما اتبعتتش');
      return;
    }
    await sendMediaMessage(media, 'image');
  } catch (err) {
    toast(err.message || 'مش قادر يبعت الصورة');
  }
});

/* --------------------------- الرسايل الصوتية --------------------------- */

function showRecording(on) {
  $('#recording').hidden = !on;
  $('#composer').hidden = on;
}

async function startRecording() {
  if (!state.active || state.recording) return;
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    toast('الموبايل ده مش بيدعم التسجيل من المتصفح');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    toast('محتاج إذن الميكروفون من المتصفح');
    return;
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  const mimeType = candidates.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  let rec;
  try {
    rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    toast('التسجيل مش شغال على المتصفح ده');
    return;
  }
  const chunks = [];
  rec.addEventListener('dataavailable', (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  });
  rec.start(250);
  state.recording = {
    rec,
    chunks,
    stream,
    startedAt: Date.now(),
    timer: setInterval(() => {
      const secs = Math.floor((Date.now() - state.recording.startedAt) / 1000);
      $('#rec-time').textContent = fmtDuration(secs);
      if (secs >= 120) stopRecording(true);
    }, 250),
  };
  $('#rec-time').textContent = '0:00';
  showRecording(true);
}

async function stopRecording(send) {
  const r = state.recording;
  if (!r) return;
  clearInterval(r.timer);
  const duration = Math.round((Date.now() - r.startedAt) / 1000);

  await new Promise((resolve) => {
    r.rec.addEventListener('stop', resolve, { once: true });
    try {
      r.rec.stop();
    } catch {
      resolve();
    }
  });
  r.stream.getTracks().forEach((t) => t.stop());

  state.recording = null;
  showRecording(false);

  if (!send) return;
  if (duration < 1) {
    toast('التسجيل قصير أوي');
    return;
  }
  const blob = new Blob(r.chunks, { type: (r.rec.mimeType || 'audio/webm').split(';')[0] });
  if (!blob.size) {
    toast('التسجيل فاضي');
    return;
  }
  const chatKey = state.active.type === 'group' ? 'g:' + state.active.id : 'dm:' + state.active.id;
  toast('بيبعت التسجيل…');
  try {
    const media = await uploadMedia(blob, 'voice', { d: duration });
    if (!state.active || (state.active.type === 'group' ? 'g:' + state.active.id : 'dm:' + state.active.id) !== chatKey) {
      toast('اتغيرت المحادثة — التسجيل ما اتبعتش');
      return;
    }
    await sendMediaMessage(media, 'voice');
  } catch (err) {
    toast(err.message || 'مش قادر يبعت التسجيل');
  }
}

$('#btn-mic').addEventListener('click', () => startRecording());
$('#rec-send').addEventListener('click', () => stopRecording(true));
$('#rec-cancel').addEventListener('click', () => stopRecording(false));

/* --------------------------- البروفايل --------------------------- */

async function openProfile(userId) {
  try {
    const data = await api('/api/profile/' + encodeURIComponent(userId));
    const user = data.user;
    state.profileUser = user;
    const isMe = data.isMe;

    $('#profile-title').textContent = isMe ? 'بروفايلي' : 'البروفايل';
    const holder = $('#profile-avatar');
    const fresh = avatarEl(user, 'avatar-xl');
    fresh.id = 'profile-avatar';
    holder.replaceWith(fresh);

    $('#profile-name').textContent = user.displayName || user.username;
    $('#profile-username').textContent = '@' + user.username;
    $('#profile-bio').textContent = user.bio || (isMe ? 'مفيش وصف لسه — ضيف واحد.' : 'مفيش وصف.');
    $('#profile-edit').hidden = true;
    $('#profile-edit-btn').hidden = !isMe;
    $('#profile-avatar-btn').hidden = !isMe;
    $('#bio-input').value = user.bio || '';
    state.profileRelation = data.relation || { status: 'none' };
    applyProfileActions(isMe);
    openSheet('sheet-profile');
  } catch (err) {
    toast(err.message);
  }
}

function applyProfileActions(isMe) {
  const rel = state.profileRelation || { status: 'none' };
  const show = (id, on) => {
    const el = $('#' + id);
    if (el) el.hidden = !on;
  };
  show('profile-chat-btn', !isMe && rel.status === 'can_message');
  show('profile-request-btn', !isMe && (rel.status === 'none' || rel.status === 'rejected_in' || rel.status === 'rejected_out'));
  show('profile-request-actions', !isMe && rel.status === 'pending_in');
  show('profile-unblock', !isMe && rel.status === 'blocked_by_me');
  show('profile-block', !isMe && (rel.status === 'can_message' || rel.status === 'pending_out'));
  show('profile-logout', isMe);
  show('profile-delete-account', isMe);
  show('wallpaper-row', isMe);
  show('lock-row', isMe);

  const pending = $('#profile-pending');
  const messages = {
    pending_out: 'الطلب اتبعت — مستني الموافقة.',
    pending_in: 'ده بعتلك طلب مراسلة.',
    blocked_me: 'مش ممكن تكلم الشخص ده.',
    rejected_out: 'الطلب اترفض. تقدر تبعت تاني.',
  };
  if (!isMe && messages[rel.status]) {
    pending.hidden = false;
    pending.textContent = messages[rel.status];
  } else {
    pending.hidden = true;
  }
}

$('#profile-request-btn').addEventListener('click', async () => {
  const user = state.profileUser;
  if (!user) return;
  try {
    await api('/api/requests', { method: 'POST', body: { to: user.id } });
    state.profileRelation = { status: 'pending_out' };
    applyProfileActions(false);
    toast('الطلب اتبعت');
  } catch (err) {
    toast(err.message);
  }
});

$('#profile-accept').addEventListener('click', async () => {
  const rel = state.profileRelation || {};
  if (!rel.requestId) return;
  try {
    await api('/api/requests/' + encodeURIComponent(rel.requestId) + '/respond', {
      method: 'POST',
      body: { accept: true },
    });
    state.profileRelation = { status: 'can_message', canMessage: true };
    applyProfileActions(false);
    toast('اتقبل الطلب — ابدأ الكلام');
    const user = state.profileUser;
    await refreshChats();
    closeSheet('sheet-profile');
    if (user) openChat({ type: 'dm', id: user.id, peer: user });
  } catch (err) {
    toast(err.message);
  }
});

$('#profile-reject').addEventListener('click', async () => {
  const rel = state.profileRelation || {};
  if (!rel.requestId) return;
  try {
    await api('/api/requests/' + encodeURIComponent(rel.requestId) + '/respond', {
      method: 'POST',
      body: { accept: false },
    });
    state.profileRelation = { status: 'rejected_in' };
    applyProfileActions(false);
    toast('اترفض الطلب');
    refreshChats();
  } catch (err) {
    toast(err.message);
  }
});

$('#profile-block').addEventListener('click', async () => {
  const user = state.profileUser;
  if (!user) return;
  if (!confirm('تحظر ' + (user.displayName || user.username) + '؟ مش هتقدر تتبادلوا رسايل.')) return;
  try {
    await api('/api/block', { method: 'POST', body: { peer: user.id } });
    state.profileRelation = { status: 'blocked_by_me' };
    applyProfileActions(false);
    closeSheet('sheet-profile');
    toast('اتحظر');
    refreshChats();
  } catch (err) {
    toast(err.message);
  }
});

$('#profile-unblock').addEventListener('click', async () => {
  const user = state.profileUser;
  if (!user) return;
  try {
    await api('/api/block/' + encodeURIComponent(user.id), { method: 'DELETE' });
    toast('اتشال الحظر');
    closeSheet('sheet-profile');
    refreshChats();
    openProfile(user.id);
  } catch (err) {
    toast(err.message);
  }
});

/* ------------------------- قائمة خيارات المحادثة ------------------------- */

function openChatMenu(chat) {
  state.menuChat = chat;
  state.menuPeer = chat.type === 'dm' ? chat.peer : null;
  $('#chat-menu-title').textContent =
    chat.type === 'group' ? chat.group.name : chat.peer.displayName || chat.peer.username;
  $('#chat-mute').textContent = chat.muted ? 'إلغاء كتم الإشعارات' : 'كتم الإشعارات';
  $('#chat-archive').textContent = chat.archived ? 'إلغاء الأرشفة' : 'أرشفة المحادثة';
  $('#chat-hide').hidden = chat.type !== 'dm';
  $('#chat-block').hidden = chat.type !== 'dm';
  openSheet('sheet-chat');
}

async function setChatPref(chat, patch) {
  const data = await api('/api/chats/prefs', { method: 'POST', body: { key: chat.key, ...patch } });
  if (data && data.pref) Object.assign(chat, data.pref);
  renderChats();
  return data;
}

$('#chat-mute').addEventListener('click', async () => {
  const chat = state.menuChat;
  if (!chat) return;
  try {
    await setChatPref(chat, { muted: !chat.muted });
    closeSheet('sheet-chat');
    toast(chat.muted ? 'اتكتمت الإشعارات 🔕' : 'الإشعارات رجعت 🔔');
  } catch (err) {
    toast(err.message);
  }
});

$('#chat-archive').addEventListener('click', async () => {
  const chat = state.menuChat;
  if (!chat) return;
  try {
    await setChatPref(chat, { archived: !chat.archived });
    closeSheet('sheet-chat');
    toast(chat.archived ? 'اتأرشفت — هتلاقيها في المحادثات المؤرشفة' : 'رجعت للقائمة');
  } catch (err) {
    toast(err.message);
  }
});

async function openHidden() {
  const list = $('#hidden-list');
  list.innerHTML = '';
  try {
    const data = await api('/api/chats/hidden');
    const items = data.hidden || [];
    $('#hidden-empty').hidden = items.length > 0;
    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'chat-item';
      li.append(avatarEl(item.peer));
      const main = document.createElement('div');
      main.className = 'chat-main';
      const name = document.createElement('div');
      name.className = 'chat-name';
      name.textContent = item.peer.displayName || item.peer.username;
      const preview = document.createElement('div');
      preview.className = 'chat-preview';
      preview.textContent = item.last
        ? previewText({ type: 'dm', peer: item.peer, last: item.last })
        : 'مفيش رسايل';
      main.append(name, preview);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-ghost btn-small';
      btn.textContent = 'استرجاع';
      btn.addEventListener('click', async (event) => {
        event.stopPropagation();
        try {
          await api('/api/chats/unhide', { method: 'POST', body: { peer: item.peer.id } });
          toast('رجعت للقايمة');
          await refreshChats();
          await openHidden();
        } catch (err) {
          toast(err.message);
        }
      });
      li.append(main, btn);
      li.addEventListener('click', () => {
        closeSheet('sheet-hidden');
        openChat({ type: 'dm', id: item.peer.id, peer: item.peer });
      });
      list.append(li);
    }
    openSheet('sheet-hidden');
  } catch (err) {
    toast(err.message);
  }
}

function openArchive() {
  const list = $('#archive-list');
  list.innerHTML = '';
  const archived = state.chats.filter((c) => c.archived);
  $('#archive-empty').hidden = archived.length > 0;
  for (const chat of archived) {
    const li = document.createElement('li');
    li.className = 'chat-item';
    const av = chat.type === 'group' ? groupAvatarEl(chat.group) : avatarEl(chat.peer);
    const main = document.createElement('div');
    main.className = 'chat-main';
    const name = document.createElement('div');
    name.className = 'chat-name';
    name.textContent = chat.type === 'group' ? chat.group.name : chat.peer.displayName || chat.peer.username;
    const preview = document.createElement('div');
    preview.className = 'chat-preview';
    preview.textContent = previewText(chat);
    main.append(name, preview);
    const un = document.createElement('button');
    un.type = 'button';
    un.className = 'btn btn-ghost btn-small';
    un.textContent = 'إلغاء الأرشفة';
    un.addEventListener('click', async (event) => {
      event.stopPropagation();
      try {
        await setChatPref(chat, { archived: false });
        openArchive();
      } catch (err) {
        toast(err.message);
      }
    });
    li.append(av, main, un);
    li.addEventListener('click', () => {
      closeSheet('sheet-archive');
      if (chat.type === 'group') openChat({ type: 'group', id: chat.id, group: chat.group });
      else openChat({ type: 'dm', id: chat.peer.id, peer: chat.peer });
    });
    list.append(li);
  }
  openSheet('sheet-archive');
}

$('#chat-hide').addEventListener('click', async () => {
  const peer = state.menuPeer;
  if (!peer) return;
  try {
    await api('/api/chats/' + encodeURIComponent(peer.id), { method: 'DELETE' });
    closeSheet('sheet-chat');
    toast('اتشالت من القائمة');
    refreshChats();
  } catch (err) {
    toast(err.message);
  }
});

$('#chat-block').addEventListener('click', async () => {
  const peer = state.menuPeer;
  if (!peer) return;
  if (!confirm('تحظر ' + (peer.displayName || peer.username) + '؟')) return;
  try {
    await api('/api/block', { method: 'POST', body: { peer: peer.id } });
    closeSheet('sheet-chat');
    toast('اتحظر واتشال من القائمة');
    refreshChats();
  } catch (err) {
    toast(err.message);
  }
});

/* ------------------------- حذف رسالة للجميع ------------------------- */

const REACTION_PALETTE = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

function renderReactionRow(message) {
  const row = $('#react-row');
  row.innerHTML = '';
  for (const emoji of REACTION_PALETTE) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'react-pick';
    btn.textContent = emoji;
    const active = (message.reactions || []).some((r) => r.user === state.me.id && r.emoji === emoji);
    if (active) btn.classList.add('active');
    btn.addEventListener('click', () => {
      closeSheet('sheet-msg');
      sendReaction(message.id, emoji);
    });
    row.append(btn);
  }
}

function openMessageMenu(message) {
  state.menuMessage = message;
  const mine = message.from === state.me.id;
  $('#msg-delete').hidden = !mine;
  $('#msg-edit').hidden = !(mine && message.kind === 'text');
  renderReactionRow(message);
  openSheet('sheet-msg');
}

async function sendReaction(messageId, emoji) {
  try {
    const data = await api('/api/messages/' + messageId + '/react', { method: 'POST', body: { emoji } });
    applyReactions(messageId, data.reactions);
  } catch (err) {
    toast(err.message || 'مش قادر يحط التفاعل');
  }
}

function applyReactions(messageId, reactions) {
  const m = state.messages.find((x) => x.id === messageId);
  if (!m) return;
  m.reactions = reactions || [];
  const el = document.querySelector('.msg[data-id="' + messageId + '"]');
  if (el) el.replaceWith(bubble(m));
}

$('#msg-edit').addEventListener('click', () => {
  const message = state.menuMessage;
  if (!message) return;
  closeSheet('sheet-msg');
  startEdit(message);
});

function startEdit(message) {
  clearReply();
  state.editing = message;
  const input = $('#input');
  input.value = message.body || '';
  autoGrow(input);
  $('#edit-bar').hidden = false;
  $('#edit-bar-text').textContent = message.body ? message.body.slice(0, 60) : 'رسالة';
  input.focus();
}

function clearEdit() {
  state.editing = null;
  const bar = $('#edit-bar');
  if (bar) bar.hidden = true;
}

$('#edit-cancel').addEventListener('click', () => {
  clearEdit();
  const input = $('#input');
  input.value = '';
  autoGrow(input);
});

function applyEditedMessage(message) {
  const index = state.messages.findIndex((m) => m.id === message.id);
  if (index >= 0) state.messages[index] = { ...state.messages[index], ...message };
  const el = document.querySelector('.msg[data-id="' + message.id + '"]');
  if (el && index >= 0) el.replaceWith(bubble(state.messages[index]));
}

$('#msg-reply').addEventListener('click', () => {
  const message = state.menuMessage;
  if (!message) return;
  closeSheet('sheet-msg');
  startReply(message);
});

function startReply(message) {
  clearEdit();
  state.replyTo = message;
  let name = '';
  if (message.from === state.me.id) name = 'إنت';
  else if (state.active && state.active.type === 'group') name = senderName(message);
  else name = $('#peer-name').textContent || 'الطرف التاني';
  $('#reply-bar-name').textContent = 'رد على ' + name;
  const kind = message.kind;
  $('#reply-bar-text').textContent =
    kind === 'image' ? '📷 صورة' : kind === 'voice' ? '🎤 رسالة صوتية' : message.body || '';
  $('#reply-bar').hidden = false;
  const input = $('#input');
  if (input) input.focus();
}

function clearReply() {
  state.replyTo = null;
  const bar = $('#reply-bar');
  if (bar) bar.hidden = true;
  const text = $('#reply-bar-text');
  if (text) text.textContent = '';
}

$('#reply-cancel').addEventListener('click', clearReply);

$('#msg-delete').addEventListener('click', async () => {
  const message = state.menuMessage;
  if (!message) return;
  try {
    await api('/api/messages/' + message.id, { method: 'DELETE' });
    closeSheet('sheet-msg');
    markMessageDeleted(message.id);
    toast('اتحذفت للجميع');
  } catch (err) {
    toast(err.message);
  }
});

function markMessageDeleted(id) {
  const index = state.messages.findIndex((m) => m.id === id);
  if (index >= 0) {
    state.messages[index] = { ...state.messages[index], kind: 'deleted', body: '', mediaId: null, deleted: true };
  }
  const el = document.querySelector('.msg[data-id="' + id + '"]');
  if (el) {
    const fresh = bubble(state.messages[index] || { id, kind: 'deleted', from: state.me.id, at: new Date().toISOString() });
    el.replaceWith(fresh);
  }
}

/* ------------------------- صفحة الطلبات ------------------------- */

function updateRequestBadge(count) {
  const badge = $('#req-badge');
  if (!badge) return;
  badge.hidden = !count;
  badge.textContent = count > 9 ? '9+' : String(count || 0);
}

async function loadRequests() {
  try {
    const data = await api('/api/requests');
    renderRequests(data);
    updateRequestBadge((data.incoming || []).length);
    return data;
  } catch (err) {
    if (err.status === 401) handleSignedOut();
    return null;
  }
}

function renderRequests(data) {
  const incoming = $('#req-incoming');
  const outgoing = $('#req-outgoing');
  const blocked = $('#req-blocked');
  incoming.innerHTML = '';
  outgoing.innerHTML = '';
  blocked.innerHTML = '';

  const inList = data.incoming || [];
  $('#req-empty').hidden = inList.length > 0;

  for (const req of inList) {
    const li = document.createElement('li');
    li.className = 'member-row';
    li.append(avatarEl(req.user));
    const main = document.createElement('div');
    main.className = 'member-name';
    const name = document.createElement('div');
    name.textContent = req.user.displayName || req.user.username;
    const sub = document.createElement('div');
    sub.className = 'hint';
    sub.dir = 'ltr';
    sub.style.textAlign = 'right';
    sub.textContent = '@' + req.user.username;
    main.append(name, sub);

    const actions = document.createElement('div');
    actions.className = 'req-actions';
    const yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'btn btn-primary btn-small';
    yes.textContent = 'قبول';
    yes.addEventListener('click', async (event) => {
      event.stopPropagation();
      try {
        await api('/api/requests/' + encodeURIComponent(req.id) + '/respond', { method: 'POST', body: { accept: true } });
        toast('اتقبل — ابدأ الكلام');
        closeSheet('sheet-requests');
        loadRequests();
        await refreshChats();
        openChat({ type: 'dm', id: req.user.id, peer: req.user });
      } catch (err) {
        toast(err.message);
      }
    });
    const no = document.createElement('button');
    no.type = 'button';
    no.className = 'btn btn-ghost btn-small';
    no.textContent = 'رفض';
    no.addEventListener('click', async (event) => {
      event.stopPropagation();
      try {
        await api('/api/requests/' + encodeURIComponent(req.id) + '/respond', { method: 'POST', body: { accept: false } });
        toast('اترفض');
        loadRequests();
      } catch (err) {
        toast(err.message);
      }
    });
    actions.append(yes, no);

    li.append(main, actions);
    li.addEventListener('click', () => {
      closeSheet('sheet-requests');
      openProfile(req.user.id);
    });
    incoming.append(li);
  }

  for (const req of data.outgoing || []) {
    const li = document.createElement('li');
    li.className = 'member-row';
    li.append(avatarEl(req.user));
    const main = document.createElement('div');
    main.className = 'member-name';
    const name = document.createElement('div');
    name.textContent = req.user.displayName || req.user.username;
    const sub = document.createElement('div');
    sub.className = 'hint';
    sub.textContent = req.status === 'rejected' ? 'اترفض' : 'مستني الموافقة';
    main.append(name, sub);
    li.append(main);
    outgoing.append(li);
  }

  const blockedList = data.blocked || [];
  $('#req-blocked-empty').hidden = blockedList.length > 0;
  for (const user of blockedList) {
    const li = document.createElement('li');
    li.className = 'member-row';
    li.append(avatarEl(user));
    const main = document.createElement('div');
    main.className = 'member-name';
    main.textContent = user.displayName || user.username;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-ghost btn-small';
    btn.textContent = 'إلغاء الحظر';
    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      try {
        await api('/api/block/' + encodeURIComponent(user.id), { method: 'DELETE' });
        toast('اتشال الحظر');
        loadRequests();
        refreshChats();
      } catch (err) {
        toast(err.message);
      }
    });
    li.append(main, btn);
    blocked.append(li);
  }
}

$('#btn-requests').addEventListener('click', async () => {
  openSheet('sheet-requests');
  await loadRequests();
});

$('#profile-edit-btn').addEventListener('click', () => {
  const editing = $('#profile-edit').hidden;
  $('#profile-edit').hidden = !editing;
  $('#profile-edit-btn').textContent = editing ? 'إلغاء' : 'تعديل البروفايل';
  if (editing) $('#bio-input').focus();
});

$('#bio-save').addEventListener('click', async () => {
  try {
    const data = await api('/api/profile', { method: 'POST', body: { bio: $('#bio-input').value } });
    state.me = data.user;
    $('#profile-bio').textContent = data.user.bio || 'مفيش وصف.';
    $('#profile-edit').hidden = true;
    $('#profile-edit-btn').textContent = 'تعديل البروفايل';
    toast('اتحفظ');
    refreshChats();
  } catch (err) {
    toast(err.message);
  }
});

$('#profile-avatar-btn').addEventListener('click', () => $('#avatar-input').click());

$('#avatar-input').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    toast('بيرفع الصورة…');
    const { blob } = await compressImage(file, 512, 0.85);
    const res = await fetch('/api/profile/avatar', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
      body: blob,
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* ignore */
    }
    if (!res.ok) throw new Error(data.message || 'فشل رفع الصورة');
    state.me = data.user;
    const fresh = avatarEl(data.user, 'avatar-xl');
    fresh.id = 'profile-avatar';
    $('#profile-avatar').replaceWith(fresh);
    toast('صورة البروفايل اتغيرت');
    refreshChats();
  } catch (err) {
    toast(err.message || 'مش قادر يرفع الصورة');
  }
});

$('#profile-chat-btn').addEventListener('click', () => {
  const user = state.profileUser;
  if (!user) return;
  closeSheet('sheet-profile');
  openChat({ type: 'dm', id: user.id, peer: user });
});

/* --------------------------- الجروبات --------------------------- */

function openGroupSheet() {
  state.selectedMembers = [];
  $('#group-name').value = '';
  $('#group-search').value = '';
  $('#group-results').innerHTML = '';
  renderSelectedMembers();
  openSheet('sheet-group');
}

$('#btn-new-group').addEventListener('click', () => {
  closeSheet('sheet');
  openGroupSheet();
});

function renderSelectedMembers() {
  const box = $('#group-selected');
  box.innerHTML = '';
  for (const user of state.selectedMembers) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = user.displayName || user.username;
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'chip-x';
    x.textContent = '×';
    x.setAttribute('aria-label', 'شيل ' + (user.displayName || user.username));
    x.addEventListener('click', () => {
      state.selectedMembers = state.selectedMembers.filter((u) => u.id !== user.id);
      renderSelectedMembers();
      renderGroupResults(state.lastGroupResults || []);
    });
    chip.append(x);
    box.append(chip);
  }
}

let groupSearchTimer = null;
$('#group-search').addEventListener('input', () => {
  clearTimeout(groupSearchTimer);
  const q = $('#group-search').value.trim();
  if (!q) {
    $('#group-results').innerHTML = '';
    return;
  }
  groupSearchTimer = setTimeout(async () => {
    try {
      const data = await api('/api/search?q=' + encodeURIComponent(q));
      renderGroupResults(data.users || []);
    } catch (err) {
      toast(err.message);
    }
  }, 220);
});

function renderGroupResults(users) {
  state.lastGroupResults = users;
  const list = $('#group-results');
  list.innerHTML = '';
  for (const user of users) {
    const picked = state.selectedMembers.some((u) => u.id === user.id);
    const mark = document.createElement('div');
    mark.className = 'pick' + (picked ? ' picked' : '');
    mark.textContent = picked ? '✓' : '+';
    list.append(
      userRow(
        user,
        () => {
          if (state.selectedMembers.some((u) => u.id === user.id)) {
            state.selectedMembers = state.selectedMembers.filter((u) => u.id !== user.id);
          } else {
            state.selectedMembers.push(user);
          }
          renderSelectedMembers();
          renderGroupResults(users);
        },
        mark
      )
    );
  }
}

$('#group-create').addEventListener('click', async () => {
  const name = $('#group-name').value.trim();
  if (!name) return toast('اكتب اسم للجروب');
  try {
    const data = await api('/api/groups', {
      method: 'POST',
      body: { name, memberIds: state.selectedMembers.map((u) => u.id) },
    });
    closeSheet('sheet-group');
    await refreshChats();
    openChat({ type: 'group', id: data.group.id, group: data.group });
  } catch (err) {
    toast(err.message);
  }
});

async function openGroupInfo() {
  if (!state.active || state.active.type !== 'group') return;
  try {
    const data = await api('/api/groups/' + encodeURIComponent(state.active.id));
    const group = data.group;
    state.active.group = group;
    state.groupMembers = group.members;

    $('#gi-title').textContent = group.name;
    const giAvatar = groupAvatarEl(group, 'avatar-xl');
    giAvatar.id = 'gi-avatar';
    const oldAvatar = $('#gi-avatar');
    if (oldAvatar) oldAvatar.replaceWith(giAvatar);
    $('#gi-photo-btn').hidden = group.ownerId !== state.me.id;
    $('#gi-count').textContent = memberLabel(group.members.length);
    const list = $('#gi-members');
    list.innerHTML = '';
    for (const member of group.members) {
      const li = document.createElement('li');
      li.className = 'member-row';
      li.append(avatarEl(member));
      const name = document.createElement('div');
      name.className = 'member-name';
      name.textContent = member.displayName || member.username;
      if (member.id === group.ownerId) {
        const badge = document.createElement('span');
        badge.className = 'owner-badge';
        badge.textContent = 'صاحب الجروب';
        name.append(badge);
      }
      li.append(name);
      if (group.ownerId === state.me.id && member.id !== group.ownerId) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'icon-btn member-remove';
        rm.setAttribute('aria-label', 'شيل من الجروب');
        rm.textContent = '✕';
        rm.addEventListener('click', async (event) => {
          event.stopPropagation();
          if (!confirm('تشيل ' + (member.displayName || member.username) + ' من الجروب؟')) return;
          try {
            await api('/api/groups/' + encodeURIComponent(state.active.id) + '/remove', {
              method: 'POST',
              body: { userId: member.id },
            });
            toast('اتشال من الجروب');
            await refreshChats();
            await openGroupInfo();
          } catch (err) {
            toast(err.message);
          }
        });
        li.append(rm);
      }
      li.addEventListener('click', () => {
        closeSheet('sheet-group-info');
        openProfile(member.id);
      });
      list.append(li);
    }

    $('#gi-leave').hidden = group.ownerId === state.me.id;
    $('#gi-search').value = '';
    $('#gi-results').innerHTML = '';
    openSheet('sheet-group-info');
  } catch (err) {
    toast(err.message);
  }
}

$('#gi-photo-btn').addEventListener('click', () => $('#group-photo-input').click());

$('#group-photo-input').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file || !state.active || state.active.type !== 'group') return;
  try {
    toast('بنرفع الصورة…');
    const { blob } = await compressImage(file, 800, 0.85);
    const res = await fetch('/api/groups/' + encodeURIComponent(state.active.id) + '/photo', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
      body: blob,
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) throw new Error(data.message || 'مش قادر يرفع الصورة');
    if (data.group) {
      state.active.group = data.group;
      $('#peer-avatar').replaceWith(Object.assign(groupAvatarEl(data.group), { id: 'peer-avatar' }));
    }
    await refreshChats();
    await openGroupInfo();
    toast('اتغيرت صورة الجروب');
  } catch (err) {
    toast(err.message);
  }
});

$('#peer-btn').addEventListener('click', () => {
  if (!state.active) return;
  if (state.active.type === 'group') openGroupInfo();
  else openProfile(state.active.id);
});

let giSearchTimer = null;
$('#gi-search').addEventListener('input', () => {
  clearTimeout(giSearchTimer);
  const q = $('#gi-search').value.trim();
  if (!q) {
    $('#gi-results').innerHTML = '';
    return;
  }
  giSearchTimer = setTimeout(async () => {
    try {
      const data = await api('/api/search?q=' + encodeURIComponent(q));
      const list = $('#gi-results');
      list.innerHTML = '';
      for (const user of data.users || []) {
        if (state.groupMembers.some((m) => m.id === user.id)) continue;
        const add = document.createElement('div');
        add.className = 'pick';
        add.textContent = '+';
        list.append(
          userRow(user, async () => {
            try {
              const res = await api('/api/groups/' + encodeURIComponent(state.active.id) + '/members', {
                method: 'POST',
                body: { userIds: [user.id] },
              });
              state.groupMembers = res.group.members;
              toast('اتضاف للجروب');
              closeSheet('sheet-group-info');
              openGroupInfo();
              refreshChats();
            } catch (err) {
              toast(err.message);
            }
          }, add)
        );
      }
    } catch (err) {
      toast(err.message);
    }
  }, 220);
});

$('#gi-leave').addEventListener('click', async () => {
  if (!state.active || state.active.type !== 'group') return;
  if (!confirm('تخرج من الجروب؟')) return;
  try {
    await api('/api/groups/' + encodeURIComponent(state.active.id) + '/leave', { method: 'POST' });
    closeSheet('sheet-group-info');
    state.active = null;
    showScreen('list');
    refreshChats();
  } catch (err) {
    toast(err.message);
  }
});

/* --------------------------- البث اللحظي --------------------------- */

function connectStream() {
  if (state.stream) state.stream.close();
  const token = getToken();
  const es = new EventSource('/api/stream' + (token ? '?t=' + encodeURIComponent(token) : ''));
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

function activeMatches(message) {
  if (!state.active) return false;
  if (message.groupId) return state.active.type === 'group' && state.active.id === message.groupId;
  return state.active.type === 'dm' && (message.from === state.active.id || message.to === state.active.id);
}

function handleEvent(payload) {
  if (payload.type === 'message') {
    const m = payload.message;
    const inActiveChat = activeMatches(m);

    if (inActiveChat) {
      appendMessage(m);
      if (m.from !== state.me.id) markRead();
    }
    const chatKey = m.groupId ? 'g:' + m.groupId : 'dm:' + (m.from === state.me.id ? m.to : m.from);
    const chat = findChat(chatKey);
    bumpChat(m);
    if (m.from !== state.me.id && !inActiveChat && !(chat && chat.muted)) {
      toast(m.groupId ? 'رسالة جديدة في جروب' : 'رسالة جديدة');
    }
  }

  if (payload.type === 'group-updated') {
    refreshChats();
    if (state.active && state.active.type === 'group' && state.active.id === payload.groupId) {
      openGroupInfo().catch(() => {});
    }
  }

  if (payload.type === 'chat-removed') {
    if (state.active && state.active.type === 'group' && state.active.id === payload.groupId) {
      state.active = null;
      showScreen('list');
      toast('اتشلت من الجروب');
    }
    refreshChats();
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
    const relevant = state.active && (payload.groupId ? state.active.id === payload.groupId : state.active.id === payload.from);
    if (relevant) {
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
    if (state.active && state.active.type === 'dm' && state.active.id === payload.userId) setPeerStatus(payload.online);
    renderChats();
  }

  if (payload.type === 'chat-new') {
    refreshChats();
  }

  if (payload.type === 'request') {
    toast('وصل طلب مراسلة جديد');
    loadRequests();
  }

  if (payload.type === 'request-accepted') {
    toast('اتقبل طلب المراسلة');
    loadRequests();
    refreshChats();
  }

  if (payload.type === 'message-deleted') {
    markMessageDeleted(payload.id);
  }

  if (payload.type === 'reaction') {
    applyReactions(payload.messageId, payload.reactions);
  }

  if (payload.type === 'message-edited') {
    applyEditedMessage(payload.message);
  }
}

function handleSignedOut() {
  setToken('');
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
      if (state.me) {
        refreshChats();
        if (state.active) markRead();
      }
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

/* --------------------------- الإشعارات --------------------------- */

const PUSH_ASKED_KEY = 'chatk-push-asked';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function showPushBanner(text) {
  const el = $('#push-banner');
  if (!el) return;
  $('#push-banner-text').textContent = text;
  $('#push-enable').hidden = !(state.push && state.push.enabled);
  el.hidden = false;
}

function hidePushBanner() {
  const el = $('#push-banner');
  if (el) el.hidden = true;
}

async function initPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    showPushBanner('المتصفح ده مش بيدعم الإشعارات');
    return;
  }
  let info = null;
  try {
    info = await api('/api/push/key');
  } catch {
    info = null;
  }
  state.push = info || { enabled: false, reason: 'مش قادر يجيب إعدادات الإشعارات من السيرفر' };
  if (!state.push.enabled) {
    showPushBanner(state.push.reason || 'الإشعارات مش مفعّلة على السيرفر');
    return;
  }
  hidePushBanner();
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  if (!reg) return;
  if (Notification.permission === 'granted') {
    await subscribePush(reg, false);
    return;
  }
  if (Notification.permission === 'denied') {
    showPushBanner('الإشعارات مرفوضة من إعدادات المتصفح — افتحها من إعدادات الموقع');
    return;
  }
  if (!localStorage.getItem(PUSH_ASKED_KEY)) openSheet('sheet-push');
}

async function subscribePush(reg, ask) {
  try {
    if (ask) {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        localStorage.setItem(PUSH_ASKED_KEY, '1');
        showPushBanner('الإشعارات مقفولة — تقدر تفتحها من إعدادات المتصفح');
        return false;
      }
    }
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(state.push.publicKey),
      });
    }
    await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
    localStorage.setItem(PUSH_ASKED_KEY, '1');
    hidePushBanner();
    return true;
  } catch (err) {
    showPushBanner('مش قادر يفعّل الإشعارات: ' + (err.message || 'خطأ غير معروف'));
    return false;
  }
}

const pushEnableBtn = document.getElementById('push-enable');
if (pushEnableBtn) pushEnableBtn.addEventListener('click', async () => {
  if (!state.push || !state.push.enabled) {
    openSheet('sheet-push');
    return;
  }
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  if (!reg) {
    toast('المتصفح لسه بيسجّل التطبيق — جرّب تاني');
    return;
  }
  const ok = await subscribePush(reg, true);
  if (ok) {
    toast('الإشعارات اتفعّلت ✅');
    closeSheet('sheet-push');
  }
});

const pushAllowBtn = document.getElementById('push-allow');
if (pushAllowBtn) pushAllowBtn.addEventListener('click', async () => {
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  if (!reg) {
    toast('المتصفح لسه بيسجّل التطبيق — جرّب تاني');
    return;
  }
  const ok = await subscribePush(reg, true);
  if (ok) {
    closeSheet('sheet-push');
    toast('الإشعارات اتفعّلت ✅');
  }
});

async function openChatByKey(type, id) {
  if (!id) return;
  try {
    if (type === 'group') {
      const data = await api('/api/groups/' + encodeURIComponent(id));
      openChat({ type: 'group', id, group: data.group });
    } else {
      const data = await api('/api/profile/' + encodeURIComponent(id));
      openChat({ type: 'dm', id, peer: data.user });
    }
  } catch (err) {
    toast(err.message || 'مش قادر يفتح المحادثة');
  }
}

function handleSwMessage(event) {
  const data = event.data || {};
  if (data.type === 'open-chat' && data.chatId) openChatByKey(data.chatType, data.chatId);
}

function handleDeepLink() {
  let params;
  try {
    params = new URLSearchParams(location.search);
  } catch {
    return;
  }
  const chat = params.get('chat');
  if (!chat) return;
  history.replaceState(null, '', location.pathname);
  if (chat.startsWith('g:')) openChatByKey('group', chat.slice(2));
  else if (chat.startsWith('dm:')) openChatByKey('dm', chat.slice(3));
}

/* --------------------------- قفل التطبيق --------------------------- */

const LOCK_KEY = 'chatk-lock';
const LOCK_ITER = 150000;

function lockConfig() {
  try {
    const raw = localStorage.getItem(LOCK_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function setLockConfig(cfg) {
  try {
    localStorage.setItem(LOCK_KEY, JSON.stringify(cfg));
  } catch {
    /* التخزين المحلي مقفول */
  }
}

function clearLockConfig() {
  try {
    localStorage.removeItem(LOCK_KEY);
  } catch {
    /* مش مشكلة */
  }
}

function bufToB64(buf) {
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64ToBuf(str) {
  const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function pinHash(pin, saltB64, iter) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: b64ToBuf(saltB64), iterations: iter, hash: 'SHA-256' },
    key,
    256
  );
  return bufToB64(bits);
}

async function savePin(pin) {
  const salt = bufToB64(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await pinHash(pin, salt, LOCK_ITER);
  const prev = lockConfig();
  const cfg = { v: 1, salt, iter: LOCK_ITER, hash, bio: prev ? prev.bio || null : null };
  setLockConfig(cfg);
  return cfg;
}

async function checkPin(pin) {
  const cfg = lockConfig();
  if (!cfg) return true;
  return (await pinHash(pin, cfg.salt, cfg.iter)) === cfg.hash;
}

async function bioAvailable() {
  if (!window.PublicKeyCredential || !navigator.credentials) return false;
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

async function enableBio() {
  const cfg = lockConfig();
  if (!cfg) return false;
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'شاتك', id: location.hostname },
      user: {
        id: new TextEncoder().encode(state.me ? state.me.id : 'chatk'),
        name: state.me ? state.me.username : 'chatk',
        displayName: state.me ? state.me.displayName || state.me.username : 'شاتك',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      timeout: 60000,
      attestation: 'none',
    },
  });
  if (!cred) return false;
  cfg.bio = bufToB64(cred.rawId);
  setLockConfig(cfg);
  return true;
}

async function unlockWithBio() {
  const cfg = lockConfig();
  if (!cfg || !cfg.bio) return false;
  const res = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rpId: location.hostname,
      allowCredentials: [{ id: b64ToBuf(cfg.bio), type: 'public-key' }],
      userVerification: 'required',
      timeout: 60000,
    },
  });
  return !!res;
}

function showLock() {
  const cfg = lockConfig();
  if (!cfg) return;
  state.locked = true;
  $('#lock').hidden = false;
  $('#lock-pin').value = '';
  $('#lock-password').value = '';
  $('#lock-recover').hidden = true;
  $('#lock-error').textContent = '';
  $('#lock-bio').hidden = !cfg.bio;
  setTimeout(() => $('#lock-pin').focus(), 150);
}

function hideLock() {
  state.locked = false;
  $('#lock').hidden = true;
  $('#lock-pin').value = '';
  $('#lock-error').textContent = '';
}

async function tryUnlock() {
  const pin = $('#lock-pin').value.trim();
  if (pin.length !== 4) {
    $('#lock-error').textContent = 'الرقم ٤ أرقام';
    return;
  }
  if (await checkPin(pin)) {
    hideLock();
    return;
  }
  $('#lock-error').textContent = 'الرقم مش صح';
  $('#lock-pin').value = '';
}

$('#lock-submit').addEventListener('click', tryUnlock);
$('#lock-pin').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    tryUnlock();
  }
});

$('#lock-bio').addEventListener('click', async () => {
  try {
    if (await unlockWithBio()) hideLock();
    else $('#lock-error').textContent = 'مش قادر يتحقق من البصمة';
  } catch {
    $('#lock-error').textContent = 'البصمة مش متاحة دلوقتي — استخدم الرقم';
  }
});

$('#lock-forgot').addEventListener('click', () => {
  $('#lock-recover').hidden = false;
  $('#lock-password').focus();
});

$('#lock-recover-btn').addEventListener('click', async () => {
  const password = $('#lock-password').value;
  if (!password) {
    $('#lock-error').textContent = 'اكتب كلمة المرور';
    return;
  }
  try {
    await api('/api/login', { method: 'POST', body: { username: state.me ? state.me.username : '', password } });
    clearLockConfig();
    hideLock();
    toast('اتشال القفل — تقدر تحدد رقم جديد من البروفايل');
  } catch (err) {
    $('#lock-error').textContent = err.message || 'كلمة المرور مش صح';
  }
});

$('#lock-setup').addEventListener('click', async () => {
  const cfg = lockConfig();
  $('#lock-pin-new').value = '';
  $('#lock-pin-confirm').value = '';
  $('#lock-remove').hidden = !cfg;
  const canBio = await bioAvailable();
  $('#bio-row').hidden = !(canBio && cfg);
  $('#bio-toggle').checked = !!(cfg && cfg.bio);
  openSheet('sheet-lock');
});

$('#lock-save').addEventListener('click', async () => {
  const pin = $('#lock-pin-new').value.trim();
  const confirmPin = $('#lock-pin-confirm').value.trim();
  if (!/^\d{4}$/.test(pin)) {
    toast('الرقم لازم ٤ أرقام');
    return;
  }
  if (pin !== confirmPin) {
    toast('الرقمين مش زي بعض');
    return;
  }
  try {
    await savePin(pin);
    closeSheet('sheet-lock');
    toast('اتحفظ القفل ✅');
  } catch (err) {
    toast('مش قادر يحفظ القفل');
  }
});

$('#lock-remove').addEventListener('click', () => {
  clearLockConfig();
  closeSheet('sheet-lock');
  toast('اتشال القفل');
});

$('#bio-toggle').addEventListener('change', async (event) => {
  const cfg = lockConfig();
  if (!cfg) return;
  if (event.target.checked) {
    try {
      const ok = await enableBio();
      if (!ok) throw new Error('no credential');
      toast('اتفعّلت البصمة ✅');
    } catch {
      event.target.checked = false;
      toast('البصمة مش متاحة على الجهاز ده');
    }
  } else {
    cfg.bio = null;
    setLockConfig(cfg);
    toast('اتشالت البصمة');
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    state.hiddenAt = Date.now();
    return;
  }
  if (state.hiddenAt && lockConfig() && !state.locked && state.me) showLock();
});

/* --------------------- البحث في الرسايل --------------------- */

let msgSearchTimer = null;

$('#msg-search').addEventListener('input', () => {
  const q = $('#msg-search').value.trim();
  $('#msg-search-clear').hidden = !q;
  clearTimeout(msgSearchTimer);
  const hint = $('#msg-search-hint');
  if (q.length < 2) {
    $('#msg-search-panel').hidden = true;
    $('#msg-search-results').innerHTML = '';
    hint.hidden = false;
    hint.textContent = 'اكتب كلمتين على الأقل';
    return;
  }
  $('#msg-search-panel').hidden = false;
  msgSearchTimer = setTimeout(() => runMessageSearch(q), 350);
});

$('#msg-search-clear').addEventListener('click', () => {
  $('#msg-search').value = '';
  $('#msg-search-clear').hidden = true;
  $('#msg-search-panel').hidden = true;
  $('#msg-search-results').innerHTML = '';
});

async function runMessageSearch(q) {
  const hint = $('#msg-search-hint');
  hint.hidden = true;
  try {
    const data = await api('/api/search/messages?q=' + encodeURIComponent(q));
    const results = data.results || [];
    const list = $('#msg-search-results');
    list.innerHTML = '';
    if (!results.length) {
      hint.hidden = false;
      hint.textContent = 'مفيش رسايل فيها الكلمة دي';
      return;
    }
    for (const r of results) {
      const li = document.createElement('li');
      li.className = 'search-result';
      const top = document.createElement('div');
      top.className = 'search-result-top';
      const where = document.createElement('span');
      where.className = 'search-result-where';
      where.textContent = r.chatType === 'group' ? r.groupName : r.peerName || r.peerUsername;
      const when = document.createElement('span');
      when.className = 'search-result-time';
      when.textContent = fmtListTime(r.at);
      top.append(where, when);
      const text = document.createElement('div');
      text.className = 'search-result-text';
      const who = r.from === state.me.id ? 'إنت' : r.fromName;
      text.textContent = (who ? who + ': ' : '') + r.body;
      li.append(top, text);
      li.addEventListener('click', () => {
        $('#msg-search').value = '';
        $('#msg-search-clear').hidden = true;
        $('#msg-search-panel').hidden = true;
        $('#msg-search-results').innerHTML = '';
        if (r.chatType === 'group') {
          openChat({ type: 'group', id: r.chatId, group: { id: r.chatId, name: r.groupName } }, { aroundId: r.id, highlight: r.id });
        } else {
          openChat(
            { type: 'dm', id: r.chatId, peer: { id: r.chatId, displayName: r.peerName, username: r.peerUsername } },
            { aroundId: r.id, highlight: r.id }
          );
        }
      });
      list.append(li);
    }
  } catch (err) {
    hint.hidden = false;
    hint.textContent = err.message || 'مش قادر يبحث دلوقتي';
  }
}

/* ------------------------------ البدء ------------------------------ */

(async function boot() {
  initTheme();
  applyWallpaper(wallpaperOn());
  setAuthMode('login');
  registerServiceWorker();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', handleSwMessage);
  }
  showSplash('بنجهّز التطبيق…', false);

  // إعدادات السيرفر (نسخة + حالة قاعدة البيانات) — بنحاول كذا مرة
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const cfg = await api('/api/config');
      state.signupCodeRequired = !!cfg.signupCodeRequired;
      $('#code-wrap').hidden = !state.signupCodeRequired;
      if (cfg.version) setVersions(cfg.version);
      if (cfg.durable === false || cfg.problem) {
        const warn = $('#auth-db-warn');
        warn.hidden = false;
        warn.textContent = cfg.problem || 'قاعدة البيانات مش متوصلة — الرسايل مش هتتحفظ.';
      }
      break;
    } catch {
      if (attempt === 3) break;
      await sleep(1500);
    }
  }

  // الجلسة: 401 = سجّل دخول، أي مشكلة تانية = نستنى السيرفر
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const data = await api('/api/me');
      hideSplash();
      enterApp(data);
      handleDeepLink();
      return;
    } catch (err) {
      if (err.status === 401) {
        hideSplash();
        showScreen('auth');
        return;
      }
      if (err.status === 503) {
        hideSplash();
        showScreen('auth');
        const warn = $('#auth-db-warn');
        warn.hidden = false;
        warn.textContent = err.message;
        return;
      }
      showSplash(attempt < 3 ? 'السيرفر بيصحى… استنى ثانية' : 'لسه بنستنى السيرفر…', attempt >= 3);
      await sleep(2500);
    }
  }

  showSplash('السيرفر مش راضي يرد دلوقتي. اضغط "جرّب تاني".', true);
})();

/* ================= 2.7: intro animation ================= */
(function introPlay() {
  const el = document.getElementById("intro");
  if (!el) return;
  const v = document.getElementById("intro-video");
  let done = false;
  function hide() {
    if (done) return;
    done = true;
    el.classList.add("intro-hide");
    setTimeout(function () { el.remove(); }, 500);
  }
  if (!v) { hide(); return; }
  v.addEventListener("ended", hide);
  v.addEventListener("error", hide);
  const pr = v.play();
  if (pr && pr.catch) pr.catch(hide);
  setTimeout(hide, 6000);
})();

/* ================= 3.0: حذف الحساب ================= */
(function wireDeleteAccount() {
  const btn = document.getElementById('profile-delete-account');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    if (!confirm('حذف الحساب نهائيًا؟ كل رسايلك ومحادثاتك هتتشال ومش هترجع.')) return;
    if (!confirm('متأكد؟ ده آخر تأكيد.')) return;
    btn.disabled = true;
    try {
      await api('/api/account/delete', { method: 'POST', body: { confirm: true } });
    } catch (err) {
      btn.disabled = false;
      toast(err.message || 'مش قادر يحذف الحساب');
      return;
    }
    setToken('');
    location.reload();
  });
})();
