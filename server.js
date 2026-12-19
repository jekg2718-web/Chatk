'use strict';
/*
 * شاتك (Chatk) — ماسنجر شخصي بسيط
 * Node.js فقط. لا مكتبات خارجية إلا "pg" عند استخدام قاعدة بيانات Postgres.
 * التشغيل: node server.js
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATABASE_URL = process.env.DATABASE_URL || '';
const APP_NAME = process.env.APP_NAME || 'شاتك';   // الاسم اللي يظهر في الواجهة
const APP_SLUG = 'Chatk';                         // الاسم الإنجليزي (الريبو والمانيفست)
const APP_VERSION = '3.0';                        // يظهر في الشاشة عشان نتأكد إن آخر نسخة هي اللي شغالة
const SIGNUP_CODE = process.env.SIGNUP_CODE || ''; // اختياري: لو حطيته، التسجيل يحتاج كود دعوة

const MAX_BODY = 4000;             // أقصى طول للرسالة النصية
const MAX_BIO = 160;               // أقصى طول للوصف
const MAX_USERNAME = 20;
const MIN_USERNAME = 3;
const MIN_PASSWORD = 6;
const SESSION_DAYS = 90;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VOICE_BYTES = 6 * 1024 * 1024;

const USERNAME_RE = /^[\p{L}\p{N}_.]+$/u;
const MEDIA_KINDS = new Set(['image', 'voice']);

/* ------------------------------------------------------------------ */
/* أدوات عامة                                                          */
/* ------------------------------------------------------------------ */

function nowISO() {
  return new Date().toISOString();
}

function newId() {
  return crypto.randomBytes(9).toString('base64url');
}

function normalizeUsername(raw) {
  return String(raw || '').normalize('NFC').trim().replace(/\s+/g, '');
}

function usernameKey(raw) {
  return normalizeUsername(raw).toLocaleLowerCase('und');
}

function validUsername(name) {
  const n = normalizeUsername(name);
  if (n.length < MIN_USERNAME || n.length > MAX_USERNAME) return false;
  return USERNAME_RE.test(n);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(password, salt, expected.length);
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/* محادثة فردية: مفتاح ثابت مهما كان ترتيب الطرفين */
function dmKey(a, b) {
  return 'dm:' + [a, b].sort().join('|');
}

function groupKey(id) {
  return 'g:' + id;
}

function profileKey(userId) {
  return 'profile:' + userId;
}

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/aac': 'aac',
};

function cleanMime(raw) {
  const mime = String(raw || '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[mime] ? mime : '';
}

/* ------------------------------------------------------------------ */
/* تجهيز شكل المحادثة في القائمة (مشترك بين التخزينين)                  */
/* ------------------------------------------------------------------ */

function pubUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName || u.username,
    bio: u.bio || '',
    avatar: u.avatar || null,
  };
}

function pubMessage(m) {
  const deleted = !!m.deletedAt;
  return {
    id: m.id,
    from: m.from,
    to: m.to || null,
    groupId: m.groupId || null,
    kind: deleted ? 'deleted' : m.kind || 'text',
    body: deleted ? '' : m.body || '',
    mediaId: deleted ? null : m.mediaId || null,
    at: m.at,
    readAt: m.readAt || null,
    deleted,
    replyToId: deleted ? null : m.replyToId || null,
    replyTo: deleted ? null : m.replyTo || null,
    editedAt: deleted ? null : m.editedAt || null,
    edited: deleted ? false : !!m.editedAt,
    reactions: deleted ? [] : m.reactions || [],
  };
}

// تفاعلات مسموحة بس (قائمة ثابتة زي أي ماسنجر)
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const MAX_EDIT_BODY = 4000;

/* فلترة المحادثات: المحظور والمخفي */
function filterChatEntries(entries, blocks, hides, userId) {
  return entries.filter((entry) => {
    if (entry.type !== 'dm' || !entry.peer) return true;
    const peerId = entry.peer.id;
    const blocked = blocks.some(
      (b) =>
        (b.blockerId === userId && b.blockedId === peerId) || (b.blockerId === peerId && b.blockedId === userId)
    );
    if (blocked) return false;
    const hide = hides.find((h) => h.peerId === peerId);
    if (hide) {
      if (!entry.last) return false;
      if (entry.last.id <= hide.upToId) return false;
    }
    return true;
  });
}

function makeChatEntry({ type, id, peer, group, last, unread, muted, archived }) {
  const entry = {
    key: type === 'group' ? groupKey(id) : 'dm:' + id,
    type,
    id,
    last: last
      ? {
          id: last.id,
          from: last.from,
          kind: last.deletedAt || last.deleted ? 'deleted' : last.kind || 'text',
          body: last.body || '',
          at: last.at,
          readAt: last.readAt || null,
        }
      : null,
    unread: unread || 0,
    muted: !!muted,
    archived: !!archived,
    sortId: last ? last.id : 0,
  };
  if (type === 'dm') entry.peer = peer;
  else entry.group = group;
  return entry;
}

/* ------------------------------------------------------------------ */
/* التخزين ١: ملف JSON على القرص (بدون أي إعداد)                        */
/* ------------------------------------------------------------------ */

function createFileStore() {
  const file = path.join(DATA_DIR, 'store.json');
  const mediaDir = path.join(DATA_DIR, 'media');
  let db = {
    seq: 0,
    users: [],
    sessions: [],
    messages: [],
    chatGroups: [],
    groupMembers: [],
    groupReads: [],
    media: [],
    requests: [],
    blocks: [],
    hides: [],
    chatPrefs: [],
    pushSubs: [],
    reactions: [],
    settings: {},
  };
  let timer = null;
  let writing = false;
  let dirty = false;

  function load() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        db.users = parsed.users || [];
        db.sessions = parsed.sessions || [];
        db.messages = parsed.messages || [];
        db.seq = parsed.seq || 0;
        db.chatGroups = parsed.chatGroups || [];
        db.groupMembers = parsed.groupMembers || [];
        db.groupReads = parsed.groupReads || [];
        db.media = parsed.media || [];
        db.requests = parsed.requests || [];
        db.blocks = parsed.blocks || [];
        db.hides = parsed.hides || [];
        db.chatPrefs = parsed.chatPrefs || [];
        db.pushSubs = parsed.pushSubs || [];
        db.reactions = parsed.reactions || [];
        db.settings = parsed.settings || {};
      }
    } catch (err) {
      console.error('[store] تعذّر قراءة الملف، سنبدأ بقاعدة فارغة:', err.message);
    }
    // ترقية ناعمة للبيانات القديمة
    for (const u of db.users) {
      if (u.bio === undefined) u.bio = '';
      if (u.avatar === undefined) u.avatar = null;
    }
    for (const m of db.messages) {
      if (m.kind === undefined) m.kind = 'text';
      if (m.groupId === undefined) m.groupId = null;
      if (m.mediaId === undefined) m.mediaId = null;
      if (m.deletedAt === undefined) m.deletedAt = null;
      if (m.replyToId === undefined) m.replyToId = null;
      if (m.editedAt === undefined) m.editedAt = null;
    }
    for (const g of db.chatGroups) {
      if (g.photo === undefined) g.photo = null;
    }
  }

  function writeNow() {
    if (writing) {
      dirty = true;
      return;
    }
    writing = true;
    dirty = false;
    const tmp = file + '.tmp';
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, file);
    } catch (err) {
      console.error('[store] فشل الحفظ:', err.message);
    } finally {
      writing = false;
      if (dirty) writeNow();
    }
  }

  function save() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      writeNow();
    }, 150);
  }

  load();

  const userById = (id) => db.users.find((u) => u.id === id);
  const isMember = (groupId, userId) =>
    db.groupMembers.some((gm) => gm.groupId === groupId && gm.userId === userId);

  // الرد على رسالة: بنجيب ملخص الرسالة اللي اترد عليها مع كل رسالة
  const replyOf = (id) => {
    if (!id) return null;
    const q = db.messages.find((x) => x.id === id);
    if (!q) return null;
    return {
      id: q.id,
      from: q.from,
      kind: q.deletedAt ? 'deleted' : q.kind || 'text',
      body: q.deletedAt ? '' : q.body || '',
    };
  };
  const reactionsOf = (id) =>
    db.reactions
      .filter((r) => r.messageId === id)
      .map((r) => ({ user: r.userId, emoji: r.emoji }));
  const msgOut = (m) => {
    const out = pubMessage(m);
    out.replyTo = m.deletedAt ? null : replyOf(m.replyToId);
    out.reactions = m.deletedAt ? [] : reactionsOf(m.id);
    return out;
  };

  return {
    kind: 'file',
    durable: false,

    async init() {},

    async close() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      writeNow();
    },

    /* ------------------------------ المستخدمون ------------------------------ */

    async createUser({ username, displayName, passHash }) {
      const key = usernameKey(username);
      if (db.users.some((u) => u.key === key)) return null;
      const user = {
        id: newId(),
        username: normalizeUsername(username),
        key,
        displayName: (displayName || '').trim() || normalizeUsername(username),
        passHash,
        bio: '',
        avatar: null,
        createdAt: nowISO(),
      };
      db.users.push(user);
      save();
      return pubUser(user);
    },

    async findUserByKey(key) {
      const u = db.users.find((x) => x.key === key);
      return u ? { ...pubUser(u), passHash: u.passHash } : null;
    },

    async findUserById(id) {
      return pubUser(userById(id));
    },

    async searchUsers(query, excludeId, limit = 12) {
      const q = usernameKey(query);
      if (!q) return [];
      const starts = [];
      const contains = [];
      for (const u of db.users) {
        if (u.id === excludeId) continue;
        if (u.key === q) starts.unshift(pubUser(u));
        else if (u.key.startsWith(q)) starts.push(pubUser(u));
        else if (u.key.includes(q) || (u.displayName || '').toLowerCase().includes(q)) contains.push(pubUser(u));
      }
      return starts.concat(contains).slice(0, limit);
    },

    async updateProfile(userId, { bio }) {
      const u = userById(userId);
      if (!u) return null;
      u.bio = String(bio || '').slice(0, MAX_BIO);
      save();
      return pubUser(u);
    },

    async deleteAccount(userId) {
      db.messages = db.messages.filter((m) => m.from !== userId);
      db.reactions = db.reactions.filter((r) => r.userId !== userId);
      db.chatPrefs = db.chatPrefs.filter((p) => p.userId !== userId);
      db.hides = db.hides.filter((h) => h.userId !== userId && h.peerId !== userId);
      db.blocks = db.blocks.filter((b) => b.blockerId !== userId && b.blockedId !== userId);
      db.requests = db.requests.filter((r) => r.fromId !== userId && r.toId !== userId);
      db.pushSubs = db.pushSubs.filter((s) => s.userId !== userId);
      db.groupReads = db.groupReads.filter((g) => g.userId !== userId);
      db.groupMembers = db.groupMembers.filter((g) => g.userId !== userId);
      db.chatGroups = db.chatGroups.filter((g) => g.ownerId !== userId);
      db.media = db.media.filter((m) => m.ownerId !== userId);
      db.sessions = db.sessions.filter((s) => s.userId !== userId);
      db.users = db.users.filter((u) => u.id !== userId);
      save();
      return true;
    },

    async setAvatar(userId, mediaId) {
      const u = userById(userId);
      if (!u) return null;
      u.avatar = mediaId;
      save();
      return pubUser(u);
    },

    /* ------------------------------ الجلسات ------------------------------ */

    async createSession(tokenHash, userId) {
      db.sessions.push({ tokenHash, userId, createdAt: nowISO() });
      const cutoff = Date.now() - SESSION_DAYS * 864e5;
      db.sessions = db.sessions.filter((s) => new Date(s.createdAt).getTime() > cutoff);
      save();
    },

    async getSession(tokenHash) {
      const s = db.sessions.find((x) => x.tokenHash === tokenHash);
      return s ? { userId: s.userId } : null;
    },

    async deleteSession(tokenHash) {
      db.sessions = db.sessions.filter((x) => x.tokenHash !== tokenHash);
      save();
    },

    /* ------------------------------ الرسايل ------------------------------ */

    async createMessage({ senderId, recipientId, groupId, kind, body, mediaId, replyToId }) {
      db.seq += 1;
      const msg = {
        id: db.seq,
        from: senderId,
        to: recipientId || null,
        groupId: groupId || null,
        kind: kind || 'text',
        body: body || '',
        mediaId: mediaId || null,
        replyToId: replyToId || null,
        at: nowISO(),
        readAt: null,
        deletedAt: null,
        editedAt: null,
      };
      db.messages.push(msg);
      save();
      return msgOut(msg);
    },

    async listDirectMessages(userId, peerId, beforeId, limit) {
      const rows = db.messages.filter(
        (m) =>
          !m.groupId &&
          ((m.from === userId && m.to === peerId) || (m.from === peerId && m.to === userId)) &&
          (!beforeId || m.id < beforeId)
      );
      return rows.slice(-limit).map(msgOut);
    },

    async listGroupMessages(groupId, beforeId, limit) {
      const rows = db.messages.filter((m) => m.groupId === groupId && (!beforeId || m.id < beforeId));
      return rows.slice(-limit).map(msgOut);
    },

    async markRead(userId, peerId) {
      let upTo = 0;
      for (const m of db.messages) {
        if (m.to === userId && m.from === peerId && !m.readAt) {
          m.readAt = nowISO();
          if (m.id > upTo) upTo = m.id;
        }
      }
      if (upTo) save();
      return { upTo };
    },

    async markGroupRead(groupId, userId) {
      const last = db.messages.filter((m) => m.groupId === groupId).reduce((max, m) => Math.max(max, m.id), 0);
      let rec = db.groupReads.find((r) => r.groupId === groupId && r.userId === userId);
      if (!rec) {
        rec = { groupId, userId, lastReadId: 0 };
        db.groupReads.push(rec);
      }
      if (last > rec.lastReadId) {
        rec.lastReadId = last;
        save();
      }
      return { upTo: last };
    },

    /* ------------------------------ الجروبات ------------------------------ */

    async createGroup({ name, ownerId, memberIds }) {
      const group = {
        id: newId(),
        name: String(name || '').trim().slice(0, 60) || 'جروب جديد',
        ownerId,
        createdAt: nowISO(),
      };
      db.chatGroups.push(group);
      const all = Array.from(new Set([ownerId, ...(memberIds || [])]));
      for (const userId of all) {
        if (!userById(userId)) continue;
        db.groupMembers.push({ groupId: group.id, userId, joinedAt: nowISO() });
      }
      save();
      return this.getGroup(group.id);
    },

    async getGroup(groupId) {
      const g = db.chatGroups.find((x) => x.id === groupId);
      if (!g) return null;
      const members = db.groupMembers
        .filter((gm) => gm.groupId === groupId)
        .map((gm) => pubUser(userById(gm.userId)))
        .filter(Boolean);
      return { id: g.id, name: g.name, ownerId: g.ownerId, createdAt: g.createdAt, photo: g.photo || null, members };
    },

    async addGroupMembers(groupId, userIds) {
      for (const userId of userIds || []) {
        if (!userById(userId)) continue;
        if (isMember(groupId, userId)) continue;
        db.groupMembers.push({ groupId, userId, joinedAt: nowISO() });
      }
      save();
      return this.getGroup(groupId);
    },

    async isGroupMember(groupId, userId) {
      return isMember(groupId, userId);
    },

    async leaveGroup(groupId, userId) {
      db.groupMembers = db.groupMembers.filter((gm) => !(gm.groupId === groupId && gm.userId === userId));
      save();
      return true;
    },

    async removeGroupMember(groupId, userId) {
      db.groupMembers = db.groupMembers.filter((gm) => !(gm.groupId === groupId && gm.userId === userId));
      save();
      return this.getGroup(groupId);
    },

    async setGroupPhoto(groupId, mediaId) {
      const g = db.chatGroups.find((x) => x.id === groupId);
      if (!g) return null;
      g.photo = mediaId || null;
      save();
      return this.getGroup(groupId);
    },

    async listGroupsForUser(userId) {
      return db.chatGroups
        .filter((g) => isMember(g.id, userId))
        .map((g) => ({ id: g.id, name: g.name, ownerId: g.ownerId, createdAt: g.createdAt }));
    },

    /* ------------------------------ قائمة المحادثات ------------------------------ */

    async listChats(userId) {
      const entries = [];
      const byPeer = new Map();
      const byGroup = new Map();

      for (const m of db.messages) {
        if (m.groupId) {
          if (!isMember(m.groupId, userId)) continue;
          let e = byGroup.get(m.groupId);
          if (!e) {
            e = { last: null, unread: 0 };
            byGroup.set(m.groupId, e);
          }
          if (!e.last || m.id > e.last.id) e.last = m;
          continue;
        }
        if (m.from !== userId && m.to !== userId) continue;
        const peerId = m.from === userId ? m.to : m.from;
        let e = byPeer.get(peerId);
        if (!e) {
          e = { last: null, unread: 0 };
          byPeer.set(peerId, e);
        }
        if (!e.last || m.id > e.last.id) e.last = m;
        if (m.to === userId && !m.readAt) e.unread += 1;
      }

      for (const [peerId, e] of byPeer) {
        const peer = pubUser(userById(peerId));
        if (!peer) continue;
        entries.push(makeChatEntry({ type: 'dm', id: peerId, peer, last: e.last, unread: e.unread }));
      }


      for (const g of db.chatGroups) {
        if (!isMember(g.id, userId)) continue;
        const e = byGroup.get(g.id) || { last: null, unread: 0 };
        const readRec = db.groupReads.find((r) => r.groupId === g.id && r.userId === userId);
        const lastReadId = readRec ? readRec.lastReadId : 0;
        const unread = db.messages.filter(
          (m) => m.groupId === g.id && m.id > lastReadId && m.from !== userId
        ).length;
        const memberCount = db.groupMembers.filter((gm) => gm.groupId === g.id).length;
        entries.push(
          makeChatEntry({
            type: 'group',
            id: g.id,
            group: { id: g.id, name: g.name, ownerId: g.ownerId, memberCount, photo: g.photo || null },
            last: e.last,
            unread,
          })
        );
      }

      const prefs = await this.getChatPrefs(userId);
      for (const entry of entries) {
        const pref = prefs[entry.key];
        if (pref) {
          entry.muted = !!pref.muted;
          entry.archived = !!pref.archived;
        }
      }

      const filtered = filterChatEntries(entries, db.blocks, db.hides.filter((h) => h.userId === userId), userId);
      filtered.sort((a, b) => b.sortId - a.sortId);
      return filtered.slice(0, 100);
    },

    async countUnread(userId) {
      const chats = await this.listChats(userId);
      return chats.reduce((sum, chat) => sum + (chat.muted ? 0 : chat.unread || 0), 0);
    },

    /* ------------------------ كتم وأرشفة المحادثات ------------------------ */

    /* ------------------------ إعدادات السيرفر ------------------------ */

    async getSetting(key) {
      return db.settings && db.settings[key] ? String(db.settings[key]) : null;
    },

    async setSettingIfAbsent(key, value) {
      if (!db.settings) db.settings = {};
      if (!db.settings[key]) {
        db.settings[key] = String(value);
        save();
      }
      return db.settings[key];
    },

    async getChatPrefs(userId) {
      const map = {};
      for (const p of db.chatPrefs) {
        if (p.userId === userId) map[p.key] = { muted: !!p.muted, archived: !!p.archived };
      }
      return map;
    },

    async setChatPref({ userId, key, muted, archived }) {
      let rec = db.chatPrefs.find((p) => p.userId === userId && p.key === key);
      if (!rec) {
        rec = { userId, key, muted: false, archived: false };
        db.chatPrefs.push(rec);
      }
      if (typeof muted === 'boolean') rec.muted = muted;
      if (typeof archived === 'boolean') rec.archived = archived;
      save();
      return { key, muted: !!rec.muted, archived: !!rec.archived };
    },

    /* ------------------------ بحث في الرسايل ------------------------ */

    async searchMessages(userId, query, limit = 40) {
      const needle = String(query || '').toLowerCase();
      if (!needle) return [];
      const myGroups = new Set(
        db.groupMembers.filter((gm) => gm.userId === userId).map((gm) => gm.groupId)
      );
      const out = [];
      for (let i = db.messages.length - 1; i >= 0 && out.length < limit; i--) {
        const m = db.messages[i];
        if (m.deletedAt || m.kind !== 'text') continue;
        if (!String(m.body || '').toLowerCase().includes(needle)) continue;
        const isGroup = !!m.groupId;
        if (isGroup) {
          if (!myGroups.has(m.groupId)) continue;
        } else if (m.from !== userId && m.to !== userId) {
          continue;
        }
        const peerId = isGroup ? null : m.from === userId ? m.to : m.from;
        const sender = userById(m.from);
        const peer = peerId ? userById(peerId) : null;
        const group = isGroup ? db.chatGroups.find((g) => g.id === m.groupId) : null;
        out.push({
          id: m.id,
          kind: m.kind,
          body: m.body || '',
          at: m.at,
          from: m.from,
          fromName: sender ? sender.displayName || sender.username : '',
          convKey: isGroup ? 'g:' + m.groupId : 'dm:' + peerId,
          chatType: isGroup ? 'group' : 'dm',
          chatId: isGroup ? m.groupId : peerId,
          peerName: peer ? peer.displayName || peer.username : '',
          peerUsername: peer ? peer.username : '',
          groupName: group ? group.name : '',
        });
      }
      return out;
    },

    /* ------------------------ اشتراكات الإشعارات ------------------------ */

    async savePushSub({ userId, endpoint, p256dh, auth, ua }) {
      const existing = db.pushSubs.find((s) => s.endpoint === endpoint);
      if (existing) {
        existing.userId = userId;
        existing.p256dh = p256dh;
        existing.auth = auth;
        existing.ua = ua || '';
        save();
        return existing;
      }
      const rec = { id: newId(), userId, endpoint, p256dh, auth, ua: ua || '', createdAt: nowISO() };
      db.pushSubs.push(rec);
      save();
      return rec;
    },

    async deletePushSub(endpoint) {
      db.pushSubs = db.pushSubs.filter((s) => s.endpoint !== endpoint);
      save();
      return true;
    },

    async listPushSubs(userId) {
      return db.pushSubs.filter((s) => s.userId === userId).map((s) => ({ ...s }));
    },

    /* ------------------------ طلبات المراسلة ------------------------ */

    async createRequest({ fromId, toId, message }) {
      const existing = db.requests.find(
        (r) =>
          (r.fromId === fromId && r.toId === toId) ||
          (r.fromId === toId && r.toId === fromId)
      );
      if (existing) {
        if (existing.status === 'rejected' && existing.fromId === fromId) {
          existing.status = 'pending';
          existing.message = message || '';
          existing.createdAt = nowISO();
          existing.respondedAt = null;
          save();
        }
        return { ...existing };
      }
      const req = {
        id: newId(),
        fromId,
        toId,
        message: String(message || '').slice(0, 300),
        status: 'pending',
        createdAt: nowISO(),
        respondedAt: null,
      };
      db.requests.push(req);
      save();
      return { ...req };
    },

    async getRequestBetween(a, b) {
      const req = db.requests.find(
        (r) => (r.fromId === a && r.toId === b) || (r.fromId === b && r.toId === a)
      );
      return req ? { ...req } : null;
    },

    async getRequestById(id) {
      const req = db.requests.find((r) => r.id === id);
      return req ? { ...req } : null;
    },

    async respondRequest(id, userId, accept) {
      const req = db.requests.find((r) => r.id === id && r.toId === userId && r.status === 'pending');
      if (!req) return null;
      req.status = accept ? 'accepted' : 'rejected';
      req.respondedAt = nowISO();
      save();
      return { ...req };
    },

    async listRequests(userId) {
      const incoming = db.requests
        .filter((r) => r.toId === userId && r.status === 'pending')
        .map((r) => ({
          id: r.id,
          message: r.message || '',
          at: r.createdAt,
          user: pubUser(userById(r.fromId)),
        }))
        .filter((r) => r.user);
      const outgoing = db.requests
        .filter((r) => r.fromId === userId && r.status !== 'accepted')
        .map((r) => ({
          id: r.id,
          status: r.status,
          at: r.createdAt,
          user: pubUser(userById(r.toId)),
        }))
        .filter((r) => r.user);
      return { incoming, outgoing };
    },

    async canMessage(a, b) {
      const blocked = db.blocks.some(
        (x) => (x.blockerId === a && x.blockedId === b) || (x.blockerId === b && x.blockedId === a)
      );
      if (blocked) return false;
      const anyMessage = db.messages.some(
        (m) => !m.groupId && ((m.from === a && m.to === b) || (m.from === b && m.to === a))
      );
      if (anyMessage) return true;
      const req = await this.getRequestBetween(a, b);
      return !!(req && req.status === 'accepted');
    },

    /* ------------------------ الحظر والإخفاء ------------------------ */

    async blockUser(blockerId, blockedId) {
      if (!db.blocks.some((b) => b.blockerId === blockerId && b.blockedId === blockedId)) {
        db.blocks.push({ blockerId, blockedId, createdAt: nowISO() });
        save();
      }
      return true;
    },

    async unblockUser(blockerId, blockedId) {
      db.blocks = db.blocks.filter((b) => !(b.blockerId === blockerId && b.blockedId === blockedId));
      save();
      return true;
    },

    async blockState(a, b) {
      return {
        iBlocked: db.blocks.some((x) => x.blockerId === a && x.blockedId === b),
        blockedMe: db.blocks.some((x) => x.blockerId === b && x.blockedId === a),
      };
    },

    async listBlocks(userId) {
      return db.blocks
        .filter((b) => b.blockerId === userId)
        .map((b) => pubUser(userById(b.blockedId)))
        .filter(Boolean);
    },

    async hideChat(userId, peerId, upToId) {
      const existing = db.hides.find((h) => h.userId === userId && h.peerId === peerId);
      if (existing) {
        if (upToId > existing.upToId) existing.upToId = upToId;
      } else {
        db.hides.push({ userId, peerId, upToId });
      }
      save();
      return true;
    },

    async unhideChat(userId, peerId) {
      db.hides = db.hides.filter((h) => !(h.userId === userId && h.peerId === peerId));
      save();
      return true;
    },

    // المحادثات المخفية اللي لسه مخفية فعلًا (مجاش فيها رسالة جديدة بعد الحذف)
    async listHiddenChats(userId) {
      const out = [];
      for (const hide of db.hides.filter((h) => h.userId === userId)) {
        const peer = userById(hide.peerId);
        if (!peer) continue;
        const blocked = db.blocks.some(
          (b) =>
            (b.blockerId === userId && b.blockedId === hide.peerId) ||
            (b.blockerId === hide.peerId && b.blockedId === userId)
        );
        if (blocked) continue;
        const last = db.messages
          .filter(
            (m) =>
              !m.groupId &&
              ((m.from === userId && m.to === hide.peerId) || (m.from === hide.peerId && m.to === userId))
          )
          .reduce((acc, m) => (!acc || m.id > acc.id ? m : acc), null);
        if (last && last.id > hide.upToId) continue; // رجعت تظهر خلاص
        out.push({
          peer: pubUser(peer),
          upToId: hide.upToId,
          last: last
            ? {
                id: last.id,
                from: last.from,
                kind: last.deletedAt ? 'deleted' : last.kind || 'text',
                body: last.body || '',
                at: last.at,
              }
            : null,
        });
      }
      out.sort((a, b) => (b.last ? b.last.id : 0) - (a.last ? a.last.id : 0));
      return out;
    },

    async getHides(userId) {
      return db.hides.filter((h) => h.userId === userId).map((h) => ({ ...h }));
    },

    async getBlocks(userId) {
      return db.blocks.map((b) => ({ ...b }));
    },

    /* ------------------------ حذف رسالة ------------------------ */

    async getMessage(id) {
      const m = db.messages.find((x) => x.id === Number(id));
      return m ? msgOut(m) : null;
    },

    async deleteMessage(id, userId) {
      const m = db.messages.find((x) => x.id === Number(id));
      if (!m) return null;
      if (m.from !== userId) return { error: 'not_owner' };
      m.deletedAt = nowISO();
      m.body = '';
      m.mediaId = null;
      db.reactions = db.reactions.filter((r) => r.messageId !== m.id);
      save();
      return msgOut(m);
    },

    async setReaction(messageId, userId, emoji) {
      const id = Number(messageId);
      const existing = db.reactions.find((r) => r.messageId === id && r.userId === userId);
      if (existing) {
        if (existing.emoji === emoji) db.reactions = db.reactions.filter((r) => r !== existing);
        else existing.emoji = emoji;
      } else {
        db.reactions.push({ messageId: id, userId, emoji, createdAt: nowISO() });
      }
      save();
      return reactionsOf(id);
    },

    async editMessage(id, userId, body) {
      const m = db.messages.find((x) => x.id === Number(id));
      if (!m) return null;
      if (m.from !== userId) return { error: 'not_owner' };
      if (m.deletedAt) return { error: 'deleted' };
      if ((m.kind || 'text') !== 'text') return { error: 'not_text' };
      m.body = String(body || '');
      m.editedAt = nowISO();
      save();
      return msgOut(m);
    },

    /* ------------------------------ الميديا ------------------------------ */

    async saveMedia({ ownerId, scopeKey, mime, size, width, height, duration, buffer }) {
      const meta = {
        id: newId(),
        ownerId,
        scopeKey,
        mime,
        size: buffer.length,
        width: width || null,
        height: height || null,
        duration: duration || null,
        createdAt: nowISO(),
      };
      fs.mkdirSync(mediaDir, { recursive: true });
      fs.writeFileSync(path.join(mediaDir, meta.id), buffer);
      db.media.push(meta);
      save();
      return { id: meta.id, mime: meta.mime, size: meta.size, width: meta.width, height: meta.height, duration: meta.duration };
    },

    async getMediaMeta(ids) {
      const map = {};
      for (const m of db.media) {
        if (ids.includes(m.id)) {
          map[m.id] = { id: m.id, mime: m.mime, size: m.size, width: m.width, height: m.height, duration: m.duration };
        }
      }
      return map;
    },

    async getMedia(id) {
      const meta = db.media.find((m) => m.id === id);
      if (!meta) return null;
      try {
        const buffer = fs.readFileSync(path.join(mediaDir, meta.id));
        return { meta, buffer };
      } catch {
        return null;
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* التخزين ٢: Postgres (يبقى محفوظًا مهما أُعيد تشغيل السيرفر)           */
/* ------------------------------------------------------------------ */

function createPostgresStore(connectionString) {
  let pg;
  try {
    pg = require('pg');
  } catch {
    console.error('\n[خطأ] لم يتم العثور على مكتبة pg. شغّل: npm install\n');
    process.exit(1);
  }
  const hasSslMode = /[?&]sslmode=/.test(connectionString);
  const isLocal = /localhost|127\.0\.0\.1|host=\//.test(connectionString);
  const pool = new pg.Pool({
    connectionString,
    ...(hasSslMode || isLocal ? {} : { ssl: { rejectUnauthorized: false } }),
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });
  pool.on('error', (err) => console.error('[pg] خطأ في الاتصال:', err.message));

  const q = (text, params) => pool.query(text, params);

  const pubUserRow = (row) =>
    row
      ? {
          id: row.id,
          username: row.username,
          displayName: row.display_name || row.username,
          bio: row.bio || '',
          avatar: row.avatar_id || null,
        }
      : null;

  const iso = (value) => (value instanceof Date ? value.toISOString() : value || null);

  const toMsg = (row) => {
    const hasReply = row.reply_from !== undefined && row.reply_from !== null;
    return {
      id: Number(row.id),
      from: row.sender_id,
      to: row.recipient_id || null,
      groupId: row.group_id || null,
      kind: row.deleted_at ? 'deleted' : row.kind || 'text',
      body: row.deleted_at ? '' : row.body || '',
      mediaId: row.deleted_at ? null : row.media_id || null,
      at: iso(row.created_at),
      readAt: iso(row.read_at),
      deleted: !!row.deleted_at,
      editedAt: iso(row.edited_at),
      edited: !!row.edited_at,
      replyToId: row.reply_to_id ? Number(row.reply_to_id) : null,
      replyTo:
        hasReply && !row.deleted_at
          ? {
              id: Number(row.reply_to_id),
              from: row.reply_from,
              kind: row.reply_deleted ? 'deleted' : row.reply_kind || 'text',
              body: row.reply_deleted ? '' : row.reply_body || '',
            }
          : null,
    };
  };

  const attachReactions = async (msgs) => {
    const ids = msgs.map((m) => m.id).filter(Boolean);
    if (!ids.length) return msgs;
    const res = await q('SELECT message_id, user_id, emoji FROM reactions WHERE message_id = ANY($1) ORDER BY created_at ASC', [ids]);
    const map = {};
    for (const row of res.rows) {
      const key = Number(row.message_id);
      if (!map[key]) map[key] = [];
      map[key].push({ user: row.user_id, emoji: row.emoji });
    }
    for (const m of msgs) m.reactions = map[m.id] || [];
    return msgs;
  };

  const mapReq = (row) =>
    row
      ? {
          id: row.id,
          fromId: row.from_id,
          toId: row.to_id,
          message: row.message || '',
          status: row.status,
          createdAt: iso(row.created_at),
          respondedAt: iso(row.responded_at),
        }
      : null;

  return {
    kind: 'postgres',
    durable: true,

    async init() {
      await q(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          username_key TEXT NOT NULL UNIQUE,
          display_name TEXT,
          pass_hash TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS messages (
          id BIGSERIAL PRIMARY KEY,
          sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          recipient_id TEXT REFERENCES users(id) ON DELETE CASCADE,
          body TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          read_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS messages_sender_idx ON messages (sender_id, id DESC);
        CREATE INDEX IF NOT EXISTS messages_recipient_idx ON messages (recipient_id, id DESC);
        CREATE INDEX IF NOT EXISTS messages_unread_idx ON messages (recipient_id) WHERE read_at IS NULL;

        ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_id TEXT;
        ALTER TABLE messages ADD COLUMN IF NOT EXISTS group_id TEXT;
        ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'text';
        ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_id TEXT;
        ALTER TABLE messages ALTER COLUMN recipient_id DROP NOT NULL;

        CREATE TABLE IF NOT EXISTS chat_groups (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS group_members (
          group_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (group_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS group_reads (
          group_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          last_read_id BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (group_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS media (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          mime TEXT NOT NULL,
          byte_size INTEGER NOT NULL,
          width INTEGER,
          height INTEGER,
          duration INTEGER,
          bytes BYTEA NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS messages_group_idx ON messages (group_id, id DESC);
        CREATE INDEX IF NOT EXISTS group_members_user_idx ON group_members (user_id);

        ALTER TABLE messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

        CREATE TABLE IF NOT EXISTS dm_requests (
          id TEXT PRIMARY KEY,
          from_id TEXT NOT NULL,
          to_id TEXT NOT NULL,
          message TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          responded_at TIMESTAMPTZ
        );
        CREATE UNIQUE INDEX IF NOT EXISTS dm_requests_pair_idx ON dm_requests (from_id, to_id);

        CREATE TABLE IF NOT EXISTS blocks (
          blocker_id TEXT NOT NULL,
          blocked_id TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (blocker_id, blocked_id)
        );

        CREATE TABLE IF NOT EXISTS chat_hides (
          user_id TEXT NOT NULL,
          peer_id TEXT NOT NULL,
          up_to_id BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (user_id, peer_id)
        );

        ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id BIGINT;
        ALTER TABLE chat_groups ADD COLUMN IF NOT EXISTS photo_id TEXT;
        ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;

        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS reactions (
          message_id BIGINT NOT NULL,
          user_id TEXT NOT NULL,
          emoji TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (message_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS reactions_message_idx ON reactions (message_id);

        CREATE TABLE IF NOT EXISTS chat_prefs (
          user_id TEXT NOT NULL,
          conv_key TEXT NOT NULL,
          muted BOOLEAN NOT NULL DEFAULT false,
          archived BOOLEAN NOT NULL DEFAULT false,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (user_id, conv_key)
        );

        CREATE TABLE IF NOT EXISTS push_subs (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          ua TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS push_subs_user_idx ON push_subs (user_id);
      `);
      console.log('[pg] الجداول جاهزة');
    },

    async close() {
      await pool.end();
    },

    /* ------------------------------ المستخدمون ------------------------------ */

    async createUser({ username, displayName, passHash }) {
      const key = usernameKey(username);
      const res = await q(
        `INSERT INTO users (id, username, username_key, display_name, pass_hash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (username_key) DO NOTHING
         RETURNING *`,
        [newId(), normalizeUsername(username), key, (displayName || '').trim() || normalizeUsername(username), passHash]
      );
      return res.rows[0] ? pubUserRow(res.rows[0]) : null;
    },

    async findUserByKey(key) {
      const res = await q('SELECT * FROM users WHERE username_key = $1', [key]);
      const row = res.rows[0];
      return row ? { ...pubUserRow(row), passHash: row.pass_hash } : null;
    },

    async findUserById(id) {
      const res = await q('SELECT * FROM users WHERE id = $1', [id]);
      return pubUserRow(res.rows[0]);
    },

    async searchUsers(query, excludeId, limit = 12) {
      const term = usernameKey(query);
      if (!term) return [];
      const res = await q(
        `SELECT * FROM users
         WHERE id <> $2
           AND (username_key LIKE $1 OR lower(coalesce(display_name,'')) LIKE $1)
         ORDER BY (username_key = $3) DESC, (username_key LIKE $4) DESC, username_key ASC
         LIMIT $5`,
        [`%${term}%`, excludeId, term, `${term}%`, limit]
      );
      return res.rows.map(pubUserRow);
    },

    async updateProfile(userId, { bio }) {
      const res = await q('UPDATE users SET bio = $2 WHERE id = $1 RETURNING *', [
        userId,
        String(bio || '').slice(0, MAX_BIO),
      ]);
      return pubUserRow(res.rows[0]);
    },

    async deleteAccount(userId) {
      await q('BEGIN');
      try {
        await q('DELETE FROM reactions WHERE user_id = $1', [userId]);
        await q('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE sender_id = $1)', [userId]);
        await q('DELETE FROM messages WHERE sender_id = $1', [userId]);
        await q('DELETE FROM chat_prefs WHERE user_id = $1', [userId]);
        await q('DELETE FROM chat_hides WHERE user_id = $1 OR peer_id = $1', [userId]);
        await q('DELETE FROM blocks WHERE blocker_id = $1 OR blocked_id = $1', [userId]);
        await q('DELETE FROM dm_requests WHERE from_id = $1 OR to_id = $1', [userId]);
        await q('DELETE FROM push_subs WHERE user_id = $1', [userId]);
        await q('DELETE FROM group_reads WHERE user_id = $1', [userId]);
        await q('DELETE FROM group_members WHERE user_id = $1', [userId]);
        await q('DELETE FROM chat_groups WHERE owner_id = $1', [userId]);
        await q('DELETE FROM media WHERE owner_id = $1', [userId]);
        await q('DELETE FROM sessions WHERE user_id = $1', [userId]);
        await q('DELETE FROM users WHERE id = $1', [userId]);
        await q('COMMIT');
      } catch (err) {
        await q('ROLLBACK');
        throw err;
      }
      return true;
    },

    async setAvatar(userId, mediaId) {
      const res = await q('UPDATE users SET avatar_id = $2 WHERE id = $1 RETURNING *', [userId, mediaId]);
      return pubUserRow(res.rows[0]);
    },

    /* ------------------------------ الجلسات ------------------------------ */

    async createSession(tokenHash, userId) {
      await q('INSERT INTO sessions (token_hash, user_id) VALUES ($1, $2)', [tokenHash, userId]);
      await q("DELETE FROM sessions WHERE created_at < now() - interval '90 days'");
    },

    async getSession(tokenHash) {
      const res = await q('SELECT user_id FROM sessions WHERE token_hash = $1', [tokenHash]);
      return res.rows[0] ? { userId: res.rows[0].user_id } : null;
    },

    async deleteSession(tokenHash) {
      await q('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
    },

    /* ------------------------------ الرسايل ------------------------------ */

    async createMessage({ senderId, recipientId, groupId, kind, body, mediaId, replyToId }) {
      const res = await q(
        `INSERT INTO messages (sender_id, recipient_id, group_id, kind, body, media_id, reply_to_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [senderId, recipientId || null, groupId || null, kind || 'text', body || '', mediaId || null, replyToId || null]
      );
      const msg = toMsg(res.rows[0]);
      const fresh = await this.getMessage(msg.id);
      return fresh || msg;
    },

    async listDirectMessages(userId, peerId, beforeId, limit) {
      const params = [userId, peerId];
      let where = 'group_id IS NULL AND ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))';
      if (beforeId) {
        params.push(beforeId);
        where += ` AND id < $${params.length}`;
      }
      params.push(limit);
      const res = await q(
        `SELECT t.*, r.sender_id AS reply_from, r.kind AS reply_kind, r.body AS reply_body,
                (r.deleted_at IS NOT NULL) AS reply_deleted
         FROM (
           SELECT * FROM messages WHERE ${where} ORDER BY id DESC LIMIT $${params.length}
         ) t
         LEFT JOIN messages r ON r.id = t.reply_to_id
         ORDER BY t.id ASC`,
        params
      );
      return attachReactions(res.rows.map(toMsg));
    },

    async listGroupMessages(groupId, beforeId, limit) {
      const params = [groupId];
      let where = 'group_id = $1';
      if (beforeId) {
        params.push(beforeId);
        where += ` AND id < $${params.length}`;
      }
      params.push(limit);
      const res = await q(
        `SELECT t.*, r.sender_id AS reply_from, r.kind AS reply_kind, r.body AS reply_body,
                (r.deleted_at IS NOT NULL) AS reply_deleted
         FROM (
           SELECT * FROM messages WHERE ${where} ORDER BY id DESC LIMIT $${params.length}
         ) t
         LEFT JOIN messages r ON r.id = t.reply_to_id
         ORDER BY t.id ASC`,
        params
      );
      return attachReactions(res.rows.map(toMsg));
    },

    async markRead(userId, peerId) {
      const res = await q(
        `UPDATE messages SET read_at = now()
         WHERE recipient_id = $1 AND sender_id = $2 AND read_at IS NULL AND group_id IS NULL
         RETURNING id`,
        [userId, peerId]
      );
      let upTo = 0;
      for (const row of res.rows) upTo = Math.max(upTo, Number(row.id));
      return { upTo };
    },

    async markGroupRead(groupId, userId) {
      const res = await q(
        `INSERT INTO group_reads (group_id, user_id, last_read_id)
         VALUES ($1, $2, coalesce((SELECT max(id) FROM messages WHERE group_id = $1), 0))
         ON CONFLICT (group_id, user_id) DO UPDATE
           SET last_read_id = GREATEST(group_reads.last_read_id, EXCLUDED.last_read_id)
         RETURNING last_read_id`,
        [groupId, userId]
      );
      return { upTo: Number(res.rows[0] ? res.rows[0].last_read_id : 0) };
    },

    /* ------------------------------ الجروبات ------------------------------ */

    async createGroup({ name, ownerId, memberIds }) {
      const id = newId();
      const cleanName = String(name || '').trim().slice(0, 60) || 'جروب جديد';
      await q('INSERT INTO chat_groups (id, name, owner_id) VALUES ($1, $2, $3)', [id, cleanName, ownerId]);
      const all = Array.from(new Set([ownerId, ...(memberIds || [])]));
      for (const userId of all) {
        await q(
          `INSERT INTO group_members (group_id, user_id)
           SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM users WHERE id = $2)
           ON CONFLICT DO NOTHING`,
          [id, userId]
        );
      }
      return this.getGroup(id);
    },

    async getGroup(groupId) {
      const res = await q('SELECT * FROM chat_groups WHERE id = $1', [groupId]);
      const row = res.rows[0];
      if (!row) return null;
      const members = await q(
        `SELECT u.* FROM group_members gm JOIN users u ON u.id = gm.user_id
         WHERE gm.group_id = $1 ORDER BY gm.joined_at ASC`,
        [groupId]
      );
      return {
        id: row.id,
        name: row.name,
        ownerId: row.owner_id,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
        photo: row.photo_id || null,
        members: members.rows.map(pubUserRow),
      };
    },

    async addGroupMembers(groupId, userIds) {
      for (const userId of userIds || []) {
        await q(
          `INSERT INTO group_members (group_id, user_id)
           SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM users WHERE id = $2)
           ON CONFLICT DO NOTHING`,
          [groupId, userId]
        );
      }
      return this.getGroup(groupId);
    },

    async isGroupMember(groupId, userId) {
      const res = await q('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [groupId, userId]);
      return res.rows.length > 0;
    },

    async leaveGroup(groupId, userId) {
      await q('DELETE FROM group_members WHERE group_id = $1 AND user_id = $2', [groupId, userId]);
      return true;
    },

    async removeGroupMember(groupId, userId) {
      await q('DELETE FROM group_members WHERE group_id = $1 AND user_id = $2', [groupId, userId]);
      return this.getGroup(groupId);
    },

    async setGroupPhoto(groupId, mediaId) {
      await q('UPDATE chat_groups SET photo_id = $2 WHERE id = $1', [groupId, mediaId || null]);
      return this.getGroup(groupId);
    },

    async listGroupsForUser(userId) {
      const res = await q(
        `SELECT g.* FROM chat_groups g JOIN group_members gm ON gm.group_id = g.id
         WHERE gm.user_id = $1 ORDER BY g.created_at DESC`,
        [userId]
      );
      return res.rows.map((row) => ({
        id: row.id,
        name: row.name,
        ownerId: row.owner_id,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      }));
    },

    /* ------------------------------ قائمة المحادثات ------------------------------ */

    async listChats(userId) {
      const entries = [];

      const dms = await q(
        `WITH conv AS (
           SELECT CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END AS peer_id,
                  id, sender_id, body, kind, created_at, read_at, deleted_at
           FROM messages
           WHERE (sender_id = $1 OR recipient_id = $1) AND group_id IS NULL
         ),
         last AS (
           SELECT DISTINCT ON (peer_id) peer_id, id, sender_id, body, kind, created_at, read_at, deleted_at
           FROM conv ORDER BY peer_id, id DESC
         ),
         unread AS (
           SELECT sender_id AS peer_id, count(*)::int AS n
           FROM messages
           WHERE recipient_id = $1 AND read_at IS NULL AND group_id IS NULL
           GROUP BY sender_id
         )
         SELECT l.*, u.username, u.display_name, u.bio, u.avatar_id, coalesce(un.n, 0) AS unread
         FROM last l
         JOIN users u ON u.id = l.peer_id
         LEFT JOIN unread un ON un.peer_id = l.peer_id
         ORDER BY l.id DESC
         LIMIT 100`,
        [userId]
      );

      for (const row of dms.rows) {
        entries.push(
          makeChatEntry({
            type: 'dm',
            id: row.peer_id,
            peer: {
              id: row.peer_id,
              username: row.username,
              displayName: row.display_name || row.username,
              bio: row.bio || '',
              avatar: row.avatar_id || null,
            },
            last: {
              id: Number(row.id),
              from: row.sender_id,
              kind: row.deleted_at ? 'deleted' : row.kind,
              body: row.body,
              at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
              readAt: row.read_at ? (row.read_at instanceof Date ? row.read_at.toISOString() : row.read_at) : null,
            },
            unread: row.unread,
          })
        );
      }

      const groups = await q(
        `SELECT g.id, g.name, g.owner_id, g.photo_id,
                lm.id AS last_id, lm.sender_id AS last_from, lm.body AS last_body,
                lm.kind AS last_kind, lm.created_at AS last_at, lm.deleted_at AS last_deleted,
                (SELECT count(*)::int FROM messages m2
                  WHERE m2.group_id = g.id AND m2.id > coalesce(gr.last_read_id, 0)
                    AND m2.sender_id <> $1) AS unread,
                (SELECT count(*)::int FROM group_members gm2 WHERE gm2.group_id = g.id) AS member_count
         FROM chat_groups g
         JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = $1
         LEFT JOIN group_reads gr ON gr.group_id = g.id AND gr.user_id = $1
         LEFT JOIN LATERAL (
           SELECT * FROM messages m3 WHERE m3.group_id = g.id ORDER BY m3.id DESC LIMIT 1
         ) lm ON true`,
        [userId]
      );

      for (const row of groups.rows) {
        entries.push(
          makeChatEntry({
            type: 'group',
            id: row.id,
            group: { id: row.id, name: row.name, ownerId: row.owner_id, memberCount: row.member_count, photo: row.photo_id || null },
            last: row.last_id
              ? {
                  id: Number(row.last_id),
                  from: row.last_from,
                  kind: row.last_deleted ? 'deleted' : row.last_kind,
                  body: row.last_body,
                  at: row.last_at instanceof Date ? row.last_at.toISOString() : row.last_at,
                  readAt: null,
                }
              : null,
            unread: row.unread,
          })
        );
      }

      const prefs = await this.getChatPrefs(userId);
      for (const entry of entries) {
        const pref = prefs[entry.key];
        if (pref) {
          entry.muted = !!pref.muted;
          entry.archived = !!pref.archived;
        }
      }

      const blocks = await this.getBlocks(userId);
      const hides = await this.getHides(userId);
      const filtered = filterChatEntries(entries, blocks, hides, userId);
      filtered.sort((a, b) => b.sortId - a.sortId);
      return filtered.slice(0, 100);
    },

    async countUnread(userId) {
      const chats = await this.listChats(userId);
      return chats.reduce((sum, chat) => sum + (chat.muted ? 0 : chat.unread || 0), 0);
    },

    /* ------------------------ كتم وأرشفة المحادثات ------------------------ */

    /* ------------------------ إعدادات السيرفر ------------------------ */

    async getSetting(key) {
      const res = await q('SELECT value FROM app_settings WHERE key = $1', [key]);
      return res.rows[0] ? String(res.rows[0].value) : null;
    },

    async setSettingIfAbsent(key, value) {
      await q('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [
        key,
        String(value),
      ]);
      const res = await q('SELECT value FROM app_settings WHERE key = $1', [key]);
      return res.rows[0] ? String(res.rows[0].value) : String(value);
    },

    async getChatPrefs(userId) {
      const res = await q('SELECT conv_key, muted, archived FROM chat_prefs WHERE user_id = $1', [userId]);
      const map = {};
      for (const row of res.rows) map[row.conv_key] = { muted: row.muted, archived: row.archived };
      return map;
    },

    async setChatPref({ userId, key, muted, archived }) {
      const res = await q(
        `INSERT INTO chat_prefs (user_id, conv_key, muted, archived)
         VALUES ($1, $2, coalesce($3::boolean, false), coalesce($4::boolean, false))
         ON CONFLICT (user_id, conv_key) DO UPDATE
           SET muted = CASE WHEN $3::boolean IS NULL THEN chat_prefs.muted ELSE $3::boolean END,
               archived = CASE WHEN $4::boolean IS NULL THEN chat_prefs.archived ELSE $4::boolean END,
               updated_at = now()
         RETURNING conv_key, muted, archived`,
        [userId, key, typeof muted === 'boolean' ? muted : null, typeof archived === 'boolean' ? archived : null]
      );
      const row = res.rows[0];
      return { key: row.conv_key, muted: row.muted, archived: row.archived };
    },

    /* ------------------------ بحث في الرسايل ------------------------ */

    async searchMessages(userId, query, limit = 40) {
      const needle = String(query || '').trim();
      if (!needle) return [];
      const like = '%' + needle.replace(/[%_\\]/g, (c) => '\\' + c) + '%';
      const res = await q(
        `SELECT m.id, m.sender_id, m.recipient_id, m.group_id, m.kind, m.body, m.created_at,
                g.name AS group_name,
                u.display_name AS sender_name, u.username AS sender_username,
                pu.id AS peer_id, pu.display_name AS peer_name, pu.username AS peer_username
         FROM messages m
         LEFT JOIN chat_groups g ON g.id = m.group_id
         LEFT JOIN users u ON u.id = m.sender_id
         LEFT JOIN users pu ON pu.id = CASE WHEN m.group_id IS NULL
              THEN (CASE WHEN m.sender_id = $1 THEN m.recipient_id ELSE m.sender_id END) END
         WHERE m.deleted_at IS NULL AND m.kind = 'text' AND m.body ILIKE $2
           AND (
             (m.group_id IS NULL AND (m.sender_id = $1 OR m.recipient_id = $1))
             OR (m.group_id IS NOT NULL AND EXISTS (
                  SELECT 1 FROM group_members gm WHERE gm.group_id = m.group_id AND gm.user_id = $1))
           )
         ORDER BY m.id DESC
         LIMIT $3`,
        [userId, like, limit]
      );
      return res.rows.map((row) => {
        const isGroup = !!row.group_id;
        return {
          id: Number(row.id),
          kind: row.kind,
          body: row.body || '',
          at: iso(row.created_at),
          from: row.sender_id,
          fromName: row.sender_name || row.sender_username || '',
          convKey: isGroup ? 'g:' + row.group_id : 'dm:' + row.peer_id,
          chatType: isGroup ? 'group' : 'dm',
          chatId: isGroup ? row.group_id : row.peer_id,
          peerName: row.peer_name || row.peer_username || '',
          peerUsername: row.peer_username || '',
          groupName: row.group_name || '',
        };
      });
    },

    /* ------------------------ اشتراكات الإشعارات ------------------------ */

    async savePushSub({ userId, endpoint, p256dh, auth, ua }) {
      const res = await q(
        `INSERT INTO push_subs (id, user_id, endpoint, p256dh, auth, ua)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (endpoint) DO UPDATE
           SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh,
               auth = EXCLUDED.auth, ua = EXCLUDED.ua
         RETURNING *`,
        [newId(), userId, endpoint, p256dh, auth, ua || '']
      );
      return res.rows[0];
    },

    async deletePushSub(endpoint) {
      await q('DELETE FROM push_subs WHERE endpoint = $1', [endpoint]);
      return true;
    },

    async listPushSubs(userId) {
      const res = await q('SELECT * FROM push_subs WHERE user_id = $1', [userId]);
      return res.rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        endpoint: row.endpoint,
        p256dh: row.p256dh,
        auth: row.auth,
      }));
    },

    /* ------------------------ طلبات المراسلة ------------------------ */

    async createRequest({ fromId, toId, message }) {
      const existing = await this.getRequestBetween(fromId, toId);
      if (existing) {
        if (existing.status === 'rejected' && existing.fromId === fromId) {
          const res = await q(
            `UPDATE dm_requests SET status = 'pending', message = $2, created_at = now(), responded_at = NULL
             WHERE id = $1 RETURNING *`,
            [existing.id, String(message || '').slice(0, 300)]
          );
          return mapReq(res.rows[0]);
        }
        return existing;
      }
      const res = await q(
        `INSERT INTO dm_requests (id, from_id, to_id, message) VALUES ($1, $2, $3, $4) RETURNING *`,
        [newId(), fromId, toId, String(message || '').slice(0, 300)]
      );
      return mapReq(res.rows[0]);
    },

    async getRequestBetween(a, b) {
      const res = await q(
        `SELECT * FROM dm_requests
         WHERE (from_id = $1 AND to_id = $2) OR (from_id = $2 AND to_id = $1)
         ORDER BY created_at DESC LIMIT 1`,
        [a, b]
      );
      return mapReq(res.rows[0]);
    },

    async getRequestById(id) {
      const res = await q('SELECT * FROM dm_requests WHERE id = $1', [id]);
      return mapReq(res.rows[0]);
    },

    async respondRequest(id, userId, accept) {
      const res = await q(
        `UPDATE dm_requests SET status = $3, responded_at = now()
         WHERE id = $1 AND to_id = $2 AND status = 'pending' RETURNING *`,
        [id, userId, accept ? 'accepted' : 'rejected']
      );
      return mapReq(res.rows[0]);
    },

    async listRequests(userId) {
      const incoming = await q(
        `SELECT r.*, u.username, u.display_name, u.bio, u.avatar_id
         FROM dm_requests r JOIN users u ON u.id = r.from_id
         WHERE r.to_id = $1 AND r.status = 'pending'
         ORDER BY r.created_at DESC LIMIT 50`,
        [userId]
      );
      const outgoing = await q(
        `SELECT r.*, u.username, u.display_name, u.bio, u.avatar_id
         FROM dm_requests r JOIN users u ON u.id = r.to_id
         WHERE r.from_id = $1 AND r.status <> 'accepted'
         ORDER BY r.created_at DESC LIMIT 50`,
        [userId]
      );
      const reqUser = (row, idKey) => ({
        id: row[idKey],
        username: row.username,
        displayName: row.display_name || row.username,
        bio: row.bio || '',
        avatar: row.avatar_id || null,
      });
      return {
        incoming: incoming.rows.map((row) => ({
          id: row.id,
          message: row.message || '',
          at: iso(row.created_at),
          user: reqUser(row, 'from_id'),
        })),
        outgoing: outgoing.rows.map((row) => ({
          id: row.id,
          status: row.status,
          at: iso(row.created_at),
          user: reqUser(row, 'to_id'),
        })),
      };
    },

    async canMessage(a, b) {
      const blocked = await q(
        `SELECT 1 FROM blocks
         WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1`,
        [a, b]
      );
      if (blocked.rows.length) return false;
      const msgs = await q(
        `SELECT 1 FROM messages
         WHERE group_id IS NULL AND ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))
         LIMIT 1`,
        [a, b]
      );
      if (msgs.rows.length) return true;
      const req = await this.getRequestBetween(a, b);
      return !!(req && req.status === 'accepted');
    },

    /* ------------------------ الحظر والإخفاء ------------------------ */

    async blockUser(blockerId, blockedId) {
      await q(
        'INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [blockerId, blockedId]
      );
      return true;
    },

    async unblockUser(blockerId, blockedId) {
      await q('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [blockerId, blockedId]);
      return true;
    },

    async blockState(a, b) {
      const res = await q(
        `SELECT blocker_id, blocked_id FROM blocks
         WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
        [a, b]
      );
      let iBlocked = false;
      let blockedMe = false;
      for (const row of res.rows) {
        if (row.blocker_id === a) iBlocked = true;
        if (row.blocker_id === b) blockedMe = true;
      }
      return { iBlocked, blockedMe };
    },

    async listBlocks(userId) {
      const res = await q(
        `SELECT u.* FROM blocks b JOIN users u ON u.id = b.blocked_id
         WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`,
        [userId]
      );
      return res.rows.map(pubUserRow);
    },

    async hideChat(userId, peerId, upToId) {
      await q(
        `INSERT INTO chat_hides (user_id, peer_id, up_to_id) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, peer_id) DO UPDATE SET up_to_id = GREATEST(chat_hides.up_to_id, EXCLUDED.up_to_id)`,
        [userId, peerId, upToId]
      );
      return true;
    },

    async getHides(userId) {
      const res = await q('SELECT user_id, peer_id, up_to_id FROM chat_hides WHERE user_id = $1', [userId]);
      return res.rows.map((row) => ({ userId: row.user_id, peerId: row.peer_id, upToId: Number(row.up_to_id) }));
    },

    async unhideChat(userId, peerId) {
      await q('DELETE FROM chat_hides WHERE user_id = $1 AND peer_id = $2', [userId, peerId]);
      return true;
    },

    // المحادثات المخفية اللي لسه مخفية فعلًا (مجاش فيها رسالة جديدة بعد الحذف)
    async listHiddenChats(userId) {
      const res = await q(
        `SELECT h.peer_id, h.up_to_id,
                u.username, u.display_name, u.avatar_id,
                lm.id AS last_id, lm.sender_id AS last_from, lm.body AS last_body,
                lm.kind AS last_kind, lm.created_at AS last_at, lm.deleted_at AS last_deleted
         FROM chat_hides h
         JOIN users u ON u.id = h.peer_id
         LEFT JOIN LATERAL (
           SELECT * FROM messages m
           WHERE m.group_id IS NULL
             AND ((m.sender_id = $1 AND m.recipient_id = h.peer_id)
               OR (m.sender_id = h.peer_id AND m.recipient_id = $1))
           ORDER BY m.id DESC LIMIT 1
         ) lm ON true
         WHERE h.user_id = $1
           AND (lm.id IS NULL OR lm.id <= h.up_to_id)
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = $1 AND b.blocked_id = h.peer_id)
                OR (b.blocker_id = h.peer_id AND b.blocked_id = $1)
           )
         ORDER BY h.up_to_id DESC`,
        [userId]
      );
      return res.rows.map((row) => ({
        peer: {
          id: row.peer_id,
          username: row.username,
          displayName: row.display_name || row.username,
          bio: '',
          avatar: row.avatar_id || null,
        },
        upToId: Number(row.up_to_id),
        last: row.last_id
          ? {
              id: Number(row.last_id),
              from: row.last_from,
              kind: row.last_deleted ? 'deleted' : row.last_kind,
              body: row.last_body || '',
              at: row.last_at instanceof Date ? row.last_at.toISOString() : row.last_at,
            }
          : null,
      }));
    },

    async getBlocks(userId) {
      const res = await q('SELECT blocker_id, blocked_id FROM blocks');
      return res.rows.map((row) => ({ blockerId: row.blocker_id, blockedId: row.blocked_id }));
    },

    /* ------------------------ حذف رسالة ------------------------ */

    async getMessage(id) {
      const res = await q(
        `SELECT m.*, r.sender_id AS reply_from, r.kind AS reply_kind, r.body AS reply_body,
                (r.deleted_at IS NOT NULL) AS reply_deleted
         FROM messages m LEFT JOIN messages r ON r.id = m.reply_to_id
         WHERE m.id = $1`,
        [id]
      );
      if (!res.rows[0]) return null;
      const list = await attachReactions([toMsg(res.rows[0])]);
      return list[0];
    },

    async setReaction(messageId, userId, emoji) {
      const id = Number(messageId);
      const existing = await q('SELECT emoji FROM reactions WHERE message_id = $1 AND user_id = $2', [id, userId]);
      if (existing.rows[0]) {
        if (existing.rows[0].emoji === emoji) {
          await q('DELETE FROM reactions WHERE message_id = $1 AND user_id = $2', [id, userId]);
        } else {
          await q('UPDATE reactions SET emoji = $3, created_at = now() WHERE message_id = $1 AND user_id = $2', [id, userId, emoji]);
        }
      } else {
        await q('INSERT INTO reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)', [id, userId, emoji]);
      }
      const res = await q(
        'SELECT user_id, emoji FROM reactions WHERE message_id = $1 ORDER BY created_at ASC',
        [id]
      );
      return res.rows.map((row) => ({ user: row.user_id, emoji: row.emoji }));
    },

    async editMessage(id, userId, body) {
      const res = await q(
        `UPDATE messages SET body = $3, edited_at = now()
         WHERE id = $1 AND sender_id = $2 AND deleted_at IS NULL AND kind = 'text'
         RETURNING id`,
        [id, userId, String(body || '')]
      );
      if (!res.rows[0]) return null;
      return this.getMessage(id);
    },

    async deleteMessage(id, userId) {
      const existing = await this.getMessage(id);
      if (!existing) return null;
      if (existing.from !== userId) return { error: 'not_owner' };
      const res = await q(
        `UPDATE messages SET deleted_at = now(), body = '', media_id = NULL
         WHERE id = $1 AND sender_id = $2 RETURNING *`,
        [id, userId]
      );
      if (!res.rows[0]) return null;
      await q('DELETE FROM reactions WHERE message_id = $1', [id]);
      return toMsg(res.rows[0]);
    },

    /* ------------------------------ الميديا ------------------------------ */

    async saveMedia({ ownerId, scopeKey, mime, size, width, height, duration, buffer }) {
      const id = newId();
      await q(
        `INSERT INTO media (id, owner_id, scope_key, mime, byte_size, width, height, duration, bytes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, ownerId, scopeKey, mime, buffer.length, width || null, height || null, duration || null, buffer]
      );
      return { id, mime, size: buffer.length, width: width || null, height: height || null, duration: duration || null };
    },

    async getMediaMeta(ids) {
      if (!ids.length) return {};
      const res = await q('SELECT id, mime, byte_size, width, height, duration FROM media WHERE id = ANY($1)', [ids]);
      const map = {};
      for (const row of res.rows) {
        map[row.id] = {
          id: row.id,
          mime: row.mime,
          size: row.byte_size,
          width: row.width,
          height: row.height,
          duration: row.duration,
        };
      }
      return map;
    },

    async getMedia(id) {
      const res = await q('SELECT * FROM media WHERE id = $1', [id]);
      const row = res.rows[0];
      if (!row) return null;
      return {
        meta: {
          id: row.id,
          ownerId: row.owner_id,
          scopeKey: row.scope_key,
          mime: row.mime,
          size: row.byte_size,
          width: row.width,
          height: row.height,
          duration: row.duration,
        },
        buffer: row.bytes,
      };
    },
  };
}

const store = DATABASE_URL ? createPostgresStore(DATABASE_URL) : createFileStore();

/* ------------------------------------------------------------------ */
/* الإشعارات (Web Push)                                                */
/* ------------------------------------------------------------------ */

// المفاتيح: من متغيرات البيئة لو موجودة، وإلا بتتولد مرة واحدة وتتحفظ في القاعدة
let vapidPublic = String(process.env.VAPID_PUBLIC_KEY || '').trim();
let vapidPrivate = String(process.env.VAPID_PRIVATE_KEY || '').trim();
let vapidSource = vapidPublic && vapidPrivate ? 'env' : '';
const VAPID_SUBJECT = String(process.env.VAPID_SUBJECT || 'mailto:chatk@example.com').trim();

let webpush = null;
let webpushError = '';

function loadWebpush() {
  if (webpush || webpushError) return webpush;
  try {
    webpush = require('web-push');
    if (vapidPublic && vapidPrivate) {
      webpush.setVapidDetails(VAPID_SUBJECT, vapidPublic, vapidPrivate);
    }
  } catch {
    webpushError = 'مكتبة الإشعارات (web-push) مش متسطبة على السيرفر — شغّل npm install';
  }
  return webpush;
}

// توليد المفاتيح مرة واحدة بس وتخزينها في القاعدة، عشان تفضل هي هي بعد أي إعادة تشغيل
async function ensureVapidKeys() {
  if (vapidPublic && vapidPrivate) {
    vapidSource = 'env';
    return;
  }
  const lib = loadWebpush();
  if (!lib) return;
  try {
    let pub = await store.getSetting('vapid_public_key');
    let priv = await store.getSetting('vapid_private_key');
    if (!pub || !priv) {
      const keys = lib.generateVAPIDKeys();
      pub = await store.setSettingIfAbsent('vapid_public_key', keys.publicKey);
      priv = await store.setSettingIfAbsent('vapid_private_key', keys.privateKey);
    }
    if (pub && priv) {
      vapidPublic = pub;
      vapidPrivate = priv;
      vapidSource = 'generated';
      lib.setVapidDetails(VAPID_SUBJECT, vapidPublic, vapidPrivate);
    }
  } catch (err) {
    console.error('[push] مش قادر يجهّز مفاتيح الإشعارات:', err.message);
  }
}

const PUSH_ENABLED = false; // 2.9: الإشعارات اتشالت بالكامل

function pushStatus() {
  if (!PUSH_ENABLED) return { enabled: false, reason: '' };
  if (!loadWebpush()) return { enabled: false, reason: webpushError };
  if (!vapidPublic || !vapidPrivate) {
    return {
      enabled: false,
      reason:
        'الإشعارات مش متفعّلة: السيرفر مش قادر يجهّز مفاتيح VAPID. شغّل npm install وأعد النشر، أو ضيف VAPID_PUBLIC_KEY و VAPID_PRIVATE_KEY في متغيرات البيئة.',
    };
  }
  return { enabled: true, publicKey: vapidPublic, source: vapidSource || 'generated' };
}

async function sendPushTo(userId, payload) {
  if (!pushStatus().enabled) return { sent: 0, failed: 0 };
  let subs = [];
  try {
    subs = await store.listPushSubs(userId);
  } catch {
    return { sent: 0, failed: 0 };
  }
  let sent = 0;
  let failed = 0;
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload),
        { TTL: 900 }
      );
      sent += 1;
    } catch (err) {
      failed += 1;
      const code = err && (err.statusCode || err.status);
      if (code === 404 || code === 410) {
        try {
          await store.deletePushSub(sub.endpoint);
        } catch {
          /* اشتراك ميت */
        }
      }
    }
  }
  return { sent, failed };
}

function pushPreview(kind, body) {
  if (kind === 'image') return '📷 صورة';
  if (kind === 'voice') return '🎤 رسالة صوتية';
  const text = String(body || '').replace(/\s+/g, ' ').trim();
  return text.length > 120 ? text.slice(0, 117) + '…' : text || 'رسالة جديدة';
}

async function notifyNewMessage({ message, senderName, recipients, groupName }) {
  if (!pushStatus().enabled) return;
  const body = pushPreview(message.kind, message.body);
  for (const userId of recipients) {
    if (!userId || userId === message.from) continue;
    await sendPushTo(userId, {
      title: groupName ? groupName + ' · ' + senderName : senderName,
      body,
      convKey: message.groupId ? 'g:' + message.groupId : 'dm:' + message.from,
      chatId: message.groupId || message.from,
      chatType: message.groupId ? 'group' : 'dm',
      at: message.at,
      tag: message.groupId ? 'g:' + message.groupId : 'dm:' + message.from,
    });
  }
}

/* ------------------------------------------------------------------ */
/* أدوات HTTP                                                          */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; " +
    "script-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function sendJSON(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(body);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, ...SECURITY_HEADERS });
  res.end(body);
}

function sendBuffer(res, status, buf, type, cache = 'public, max-age=86400') {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': buf.length,
    'Cache-Control': cache,
    ...SECURITY_HEADERS,
  });
  res.end(buf);
}

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('too_large'), { code: 'too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readBody(req, limit = 64 * 1024) {
  const buf = await readRawBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('bad_json'), { code: 'bad_json' });
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isHttps(req) {
  return (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function sessionCookie(req, value, maxAgeSeconds) {
  const bits = [`sid=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (isHttps(req)) bits.push('Secure');
  return bits.join('; ');
}

/* ------------------------------------------------------------------ */
/* تحديد المحاولات                                                     */
/* ------------------------------------------------------------------ */

const attempts = new Map();

function tooManyAttempts(key, max, windowMs) {
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec || now > rec.resetAt) {
    attempts.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  rec.count += 1;
  return rec.count > max;
}

function clearAttempts(key) {
  attempts.delete(key);
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (now > v.resetAt) attempts.delete(k);
}, 60000).unref();

/* ------------------------------------------------------------------ */
/* البث اللحظي (SSE) + الحضور                                          */
/* ------------------------------------------------------------------ */

const clients = new Map(); // userId -> Set<res>

function pushTo(userId, payload) {
  const set = clients.get(userId);
  if (!set || !set.size) return;
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) {
    try {
      res.write(data);
    } catch {
      set.delete(res);
    }
  }
}

function isOnline(userId) {
  const set = clients.get(userId);
  return !!(set && set.size);
}

async function pushToGroupMembers(groupId, payload, exceptUserId) {
  try {
    const group = await store.getGroup(groupId);
    if (!group) return;
    for (const member of group.members) {
      if (exceptUserId && member.id === exceptUserId) continue;
      pushTo(member.id, payload);
    }
  } catch (err) {
    console.error('[group push]', err.message);
  }
}

async function broadcastPresence(userId, online) {
  try {
    const chats = await store.listChats(userId);
    for (const chat of chats) {
      if (chat.type === 'dm' && chat.peer) pushTo(chat.peer.id, { type: 'presence', userId, online });
    }
  } catch (err) {
    console.error('[presence]', err.message);
  }
}

function openStream(req, res, userId) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...SECURITY_HEADERS,
  });
  res.write(': connected\n\n');

  if (!clients.has(userId)) clients.set(userId, new Set());
  const set = clients.get(userId);
  const wasOffline = set.size === 0;
  set.add(res);

  if (wasOffline) broadcastPresence(userId, true);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
    }
  }, 20000);
  heartbeat.unref();

  req.on('close', () => {
    clearInterval(heartbeat);
    const s = clients.get(userId);
    if (!s) return;
    s.delete(res);
    if (s.size === 0) {
      clients.delete(userId);
      broadcastPresence(userId, false);
    }
  });
}

/* ------------------------------------------------------------------ */
/* الجلسة                                                              */
/* ------------------------------------------------------------------ */

function requestToken(req, url) {
  const header = req.headers['x-session'];
  if (header && typeof header === 'string') return header.trim();
  const cookies = parseCookies(req);
  if (cookies.sid) return cookies.sid;
  if (url && url.searchParams.get('t')) return url.searchParams.get('t');
  return '';
}

async function currentUser(req, url) {
  const token = requestToken(req, url);
  if (!token) return null;
  try {
    const session = await store.getSession(hashToken(token));
    if (!session) return null;
    return store.findUserById(session.userId);
  } catch (err) {
    console.error('[session]', err.message);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* المسارات                                                            */
/* ------------------------------------------------------------------ */

const appState = { startedAt: nowISO(), dbError: null };

function dbProblem() {
  if (!DATABASE_URL) {
    return 'مفيش قاعدة بيانات متوصلة (DATABASE_URL مش موجود). أي رسايل جديدة هتضيع مع أول إعادة تشغيل.';
  }
  if (appState.dbError) {
    return 'قاعدة البيانات مش راضية تتوصل: ' + appState.dbError;
  }
  return null;
}

function isImageMime(mime) {
  return mime.startsWith('image/');
}

async function relationBetween(meId, otherId) {
  if (meId === otherId) return { status: 'self', canMessage: false };
  const block = await store.blockState(meId, otherId);
  if (block.iBlocked) return { status: 'blocked_by_me', canMessage: false };
  if (block.blockedMe) return { status: 'blocked_me', canMessage: false };
  if (await store.canMessage(meId, otherId)) return { status: 'can_message', canMessage: true };
  const req = await store.getRequestBetween(meId, otherId);
  if (req && req.status === 'pending') {
    return {
      status: req.fromId === meId ? 'pending_out' : 'pending_in',
      requestId: req.id,
      canMessage: false,
    };
  }
  if (req && req.status === 'rejected') {
    return {
      status: req.fromId === meId ? 'rejected_out' : 'rejected_in',
      requestId: req.id,
      canMessage: false,
    };
  }
  return { status: 'none', canMessage: false };
}

async function attachMediaMeta(messages) {
  const ids = Array.from(new Set(messages.filter((m) => m.mediaId).map((m) => m.mediaId)));
  if (!ids.length) return messages;
  const metas = await store.getMediaMeta(ids);
  for (const m of messages) {
    if (m.mediaId && metas[m.mediaId]) m.media = metas[m.mediaId];
  }
  return messages;
}

async function handleAPI(req, res, url) {
  const route = url.pathname.replace(/\/+$/, '') || '/api';
  const method = req.method || 'GET';
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';

  /* ---------- حالة الخدمة ---------- */
  if (route === '/api/health') {
    const problem = dbProblem();
    return sendJSON(res, 200, {
      ok: true,
      degraded: !!problem,
      app: APP_NAME,
      version: APP_VERSION,
      storage: store.kind,
      durable: store.durable,
      startedAt: appState.startedAt,
      problem,
    });
  }

  /* ---------- إعدادات عامة ---------- */
  if (route === '/api/config') {
    return sendJSON(res, 200, {
      appName: APP_NAME,
      version: APP_VERSION,
      signupCodeRequired: !!SIGNUP_CODE,
      storage: store.kind,
      durable: store.durable && !appState.dbError,
      problem: dbProblem(),
    });
  }

  /* ---------- تسجيل حساب جديد ---------- */
  if (route === '/api/register' && method === 'POST') {
    const body = await readBody(req);
    if (SIGNUP_CODE && String(body.code || '').trim() !== SIGNUP_CODE) {
      return sendJSON(res, 403, { error: 'bad_code', message: 'كود الدعوة مش صح' });
    }
    const username = normalizeUsername(body.username);
    const password = String(body.password || '');
    const displayName = String(body.displayName || '').trim().slice(0, 40);

    if (!validUsername(username)) {
      return sendJSON(res, 400, { error: 'bad_username', message: 'اسم المستخدم من ٣ إلى ٢٠ حرفًا (حروف وأرقام و _ . فقط، بدون مسافات)' });
    }
    if (password.length < MIN_PASSWORD) {
      return sendJSON(res, 400, { error: 'weak_password', message: `كلمة المرور ${MIN_PASSWORD} أحرف على الأقل` });
    }
    if (tooManyAttempts('reg:' + ip, 10, 60 * 60 * 1000)) {
      return sendJSON(res, 429, { error: 'rate_limited', message: 'محاولات كثيرة، جرّب بعد شوية' });
    }

    const user = await store.createUser({ username, displayName, passHash: hashPassword(password) });
    if (!user) {
      return sendJSON(res, 409, { error: 'username_taken', message: 'اسم المستخدم ده محجوز، جرّب اسم تاني' });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    await store.createSession(hashToken(token), user.id);
    res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_DAYS * 86400));
    return sendJSON(res, 201, {
      user,
      token,
      chats: [],
      unread: 0,
      hidden: 0,
      durable: store.durable,
      appName: APP_NAME,
      version: APP_VERSION,
    });
  }

  /* ---------- تسجيل الدخول ---------- */
  if (route === '/api/login' && method === 'POST') {
    const body = await readBody(req);
    const key = usernameKey(body.username);
    const password = String(body.password || '');
    const attemptKey = 'login:' + ip + ':' + key;

    if (tooManyAttempts(attemptKey, 12, 15 * 60 * 1000)) {
      return sendJSON(res, 429, { error: 'rate_limited', message: 'محاولات دخول كثيرة، استنى ربع ساعة وجرّب' });
    }

    const found = await store.findUserByKey(key);
    if (!found || !verifyPassword(password, found.passHash)) {
      return sendJSON(res, 401, { error: 'bad_credentials', message: 'الاسم أو كلمة المرور مش صح' });
    }
    clearAttempts(attemptKey);
    const token = crypto.randomBytes(32).toString('base64url');
    await store.createSession(hashToken(token), found.id);
    res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_DAYS * 86400));
    const user = { id: found.id, username: found.username, displayName: found.displayName, bio: found.bio || '', avatar: found.avatar || null };
    const chats = await store.listChats(user.id);
    const unread = await store.countUnread(user.id);
    const hidden = await store.listHiddenChats(user.id);
    return sendJSON(res, 200, {
      user,
      token,
      chats,
      unread,
      hidden: hidden.length,
      durable: store.durable,
      appName: APP_NAME,
      version: APP_VERSION,
    });
  }

  /* ---------- من هنا: كل شيء يحتاج تسجيل دخول ---------- */
  const me = await currentUser(req, url);
  if (!me) return sendJSON(res, 401, { error: 'unauthorized', message: 'لازم تسجّل دخول' });

  if (route === '/api/logout' && method === 'POST') {
    const token = parseCookies(req).sid;
    if (token) await store.deleteSession(hashToken(token));
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    return sendJSON(res, 200, { ok: true });
  }

  if (route === '/api/me' && method === 'GET') {
    const chats = await store.listChats(me.id);
    const unread = await store.countUnread(me.id);
    const hidden = await store.listHiddenChats(me.id);
    return sendJSON(res, 200, {
      user: me,
      chats,
      unread,
      hidden: hidden.length,
      durable: store.durable,
      appName: APP_NAME,
      version: APP_VERSION,
      storage: store.kind,
    });
  }

  if (route === '/api/chats' && method === 'GET') {
    const chats = await store.listChats(me.id);
    for (const chat of chats) {
      if (chat.type === 'dm' && chat.peer) chat.online = isOnline(chat.peer.id);
    }
    const hidden = await store.listHiddenChats(me.id);
    return sendJSON(res, 200, { chats, unread: await store.countUnread(me.id), hidden: hidden.length });
  }

  // المحادثات المخفية (اللي اتشالت من القايمة)
  if (route === '/api/chats/hidden' && method === 'GET') {
    const hidden = await store.listHiddenChats(me.id);
    return sendJSON(res, 200, { hidden });
  }

  if (route === '/api/chats/unhide' && method === 'POST') {
    const body = await readBody(req);
    const peerId = String(body.peer || '');
    if (!peerId) return sendJSON(res, 400, { error: 'bad_target', message: 'مفيش محادثة محددة' });
    await store.unhideChat(me.id, peerId);
    return sendJSON(res, 200, { ok: true, hidden: (await store.listHiddenChats(me.id)).length });
  }

  if (route === '/api/search' && method === 'GET') {
    const query = url.searchParams.get('q') || '';
    if (usernameKey(query).length < 1) return sendJSON(res, 200, { users: [] });
    const users = await store.searchUsers(query, me.id, 12);
    return sendJSON(res, 200, { users });
  }

  // بحث في نص الرسايل (مش في الناس)
  if (route === '/api/search/messages' && method === 'GET') {
    const query = String(url.searchParams.get('q') || '').trim();
    if (query.length < 2) return sendJSON(res, 200, { results: [] });
    if (tooManyAttempts('msearch:' + me.id, 40, 60 * 1000)) {
      return sendJSON(res, 429, { error: 'rate_limited', message: 'بحث كتير أوي — استنى شوية' });
    }
    const results = await store.searchMessages(me.id, query, 40);
    return sendJSON(res, 200, { results });
  }

  // كتم / أرشفة محادثة
  if (route === '/api/chats/prefs' && method === 'POST') {
    const body = await readBody(req);
    const key = String(body.key || '');
    if (!key.startsWith('dm:') && !key.startsWith('g:')) {
      return sendJSON(res, 400, { error: 'bad_key', message: 'محادثة غير معروفة' });
    }
    if (key.startsWith('g:')) {
      if (!(await store.isGroupMember(key.slice(2), me.id))) {
        return sendJSON(res, 403, { error: 'not_member', message: 'إنت مش عضو في الجروب ده' });
      }
    } else {
      const peer = await store.findUserById(key.slice(3));
      if (!peer) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
    }
    const pref = await store.setChatPref({
      userId: me.id,
      key,
      muted: typeof body.muted === 'boolean' ? body.muted : undefined,
      archived: typeof body.archived === 'boolean' ? body.archived : undefined,
    });
    return sendJSON(res, 200, { pref, unread: await store.countUnread(me.id) });
  }

  /* ---------- البروفايل ---------- */

  if (route === '/api/profile' && method === 'POST') {
    const body = await readBody(req);
    const user = await store.updateProfile(me.id, { bio: String(body.bio || '') });
    return sendJSON(res, 200, { user });
  }

  if (route === '/api/account/delete' && method === 'POST') {
    const body = await readBody(req);
    if (!body || body.confirm !== true) {
      return sendJSON(res, 400, { error: 'confirm_required', message: 'محتاج تأكيد الحذف' });
    }
    await store.deleteAccount(me.id);
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    return sendJSON(res, 200, { ok: true });
  }

  if (route === '/api/profile/avatar' && method === 'POST') {
    const mime = cleanMime(req.headers['content-type']);
    if (!mime || !isImageMime(mime)) {
      return sendJSON(res, 415, { error: 'bad_type', message: 'الصورة لازم تكون JPG أو PNG أو WebP' });
    }
    let buffer;
    try {
      buffer = await readRawBody(req, MAX_IMAGE_BYTES);
    } catch {
      return sendJSON(res, 413, { error: 'too_large', message: 'الصورة كبيرة أوي' });
    }
    if (!buffer.length) return sendJSON(res, 400, { error: 'empty', message: 'الملف فاضي' });
    const saved = await store.saveMedia({
      ownerId: me.id,
      scopeKey: profileKey(me.id),
      mime,
      size: buffer.length,
      buffer,
    });
    const user = await store.setAvatar(me.id, saved.id);
    return sendJSON(res, 200, { user, mediaId: saved.id });
  }

  if (route.startsWith('/api/profile/') && method === 'GET') {
    const targetId = route.slice('/api/profile/'.length);
    const user = await store.findUserById(targetId);
    if (!user) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
    const relation = await relationBetween(me.id, user.id);
    return sendJSON(res, 200, { user, isMe: user.id === me.id, online: isOnline(user.id), relation });
  }

  /* ---------- الجروبات ---------- */

  if (route === '/api/groups' && method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const memberIds = Array.isArray(body.memberIds) ? body.memberIds.filter((x) => typeof x === 'string').slice(0, 60) : [];
    if (!name) return sendJSON(res, 400, { error: 'no_name', message: 'اكتب اسم للجروب' });
    const group = await store.createGroup({ name, ownerId: me.id, memberIds });
    for (const member of group.members) {
      if (member.id !== me.id) pushTo(member.id, { type: 'chat-new', chatId: group.id, chatType: 'group' });
    }
    return sendJSON(res, 201, { group });
  }

  if (route.startsWith('/api/groups/') && method === 'POST') {
    const parts = route.split('/').filter(Boolean); // api, groups, :id, action
    const groupId = parts[2];
    const action = parts[3];
    const isMember = await store.isGroupMember(groupId, me.id);
    if (!isMember) return sendJSON(res, 403, { error: 'not_member', message: 'إنت مش عضو في الجروب ده' });
    const group = await store.getGroup(groupId);
    if (!group) return sendJSON(res, 404, { error: 'no_group', message: 'الجروب مش موجود' });

    if (action === 'members') {
      const body = await readBody(req);
      const userIds = Array.isArray(body.userIds) ? body.userIds.filter((x) => typeof x === 'string').slice(0, 60) : [];
      const updated = await store.addGroupMembers(groupId, userIds);
      for (const userId of userIds) pushTo(userId, { type: 'chat-new', chatId: groupId, chatType: 'group' });
      return sendJSON(res, 200, { group: updated });
    }

    if (action === 'leave') {
      if (group.ownerId === me.id) {
        return sendJSON(res, 400, { error: 'owner_cannot_leave', message: 'إنت صاحب الجروب — مش ممكن تسيبه' });
      }
      await store.leaveGroup(groupId, me.id);
      return sendJSON(res, 200, { ok: true });
    }

    if (action === 'photo') {
      if (group.ownerId !== me.id) {
        return sendJSON(res, 403, { error: 'not_owner', message: 'صاحب الجروب بس اللي يغيّر الصورة' });
      }
      const mime = cleanMime(req.headers['content-type']);
      if (!mime || !isImageMime(mime)) {
        return sendJSON(res, 415, { error: 'bad_type', message: 'الصورة لازم تكون JPG أو PNG أو WebP' });
      }
      let buffer;
      try {
        buffer = await readRawBody(req, MAX_IMAGE_BYTES);
      } catch {
        return sendJSON(res, 413, { error: 'too_large', message: 'الصورة كبيرة أوي' });
      }
      if (!buffer.length) return sendJSON(res, 400, { error: 'empty', message: 'الملف فاضي' });
      const saved = await store.saveMedia({
        ownerId: me.id,
        scopeKey: groupKey(groupId),
        mime,
        size: buffer.length,
        buffer,
      });
      const updated = await store.setGroupPhoto(groupId, saved.id);
      await pushToGroupMembers(groupId, { type: 'group-updated', groupId }, null);
      return sendJSON(res, 200, { group: updated, mediaId: saved.id });
    }

    if (action === 'remove') {
      if (group.ownerId !== me.id) {
        return sendJSON(res, 403, { error: 'not_owner', message: 'صاحب الجروب بس اللي يشيل الأعضاء' });
      }
      const body = await readBody(req);
      const userId = String(body.userId || '');
      if (!userId) return sendJSON(res, 400, { error: 'bad_target', message: 'مفيش عضو محدد' });
      if (userId === group.ownerId) {
        return sendJSON(res, 400, { error: 'owner', message: 'مش ممكن تشيل صاحب الجروب' });
      }
      if (!(await store.isGroupMember(groupId, userId))) {
        return sendJSON(res, 404, { error: 'not_member', message: 'العضو ده مش في الجروب' });
      }
      const updated = await store.removeGroupMember(groupId, userId);
      pushTo(userId, { type: 'chat-removed', groupId });
      await pushToGroupMembers(groupId, { type: 'group-updated', groupId }, null);
      return sendJSON(res, 200, { group: updated });
    }

    return sendJSON(res, 404, { error: 'not_found', message: 'المسار غير موجود' });
  }

  if (route.startsWith('/api/groups/') && method === 'GET') {
    const groupId = route.slice('/api/groups/'.length);
    if (!(await store.isGroupMember(groupId, me.id))) {
      return sendJSON(res, 403, { error: 'not_member', message: 'إنت مش عضو في الجروب ده' });
    }
    const group = await store.getGroup(groupId);
    if (!group) return sendJSON(res, 404, { error: 'no_group', message: 'الجروب مش موجود' });
    return sendJSON(res, 200, { group, isOwner: group.ownerId === me.id });
  }

  /* ---------- الرسايل ---------- */

  if (route === '/api/messages' && method === 'GET') {
    const peerId = url.searchParams.get('peer') || '';
    const groupId = url.searchParams.get('group') || '';
    const before = Number(url.searchParams.get('before') || 0) || null;

    if (groupId) {
      if (!(await store.isGroupMember(groupId, me.id))) {
        return sendJSON(res, 403, { error: 'not_member', message: 'إنت مش عضو في الجروب ده' });
      }
      const group = await store.getGroup(groupId);
      const messages = await store.listGroupMessages(groupId, before, 50);
      await attachMediaMeta(messages);
      return sendJSON(res, 200, { group, messages });
    }

    const peer = await store.findUserById(peerId);
    if (!peer) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
    const messages = await store.listDirectMessages(me.id, peerId, before, 50);
    await attachMediaMeta(messages);
    return sendJSON(res, 200, { peer, messages, online: isOnline(peerId) });
  }

  if (route === '/api/messages' && method === 'POST') {
    const body = await readBody(req);
    const kind = MEDIA_KINDS.has(body.kind) ? body.kind : 'text';
    const text = String(body.body || '').trim();
    const to = String(body.to || '');
    const groupId = String(body.group || '');
    const mediaId = body.mediaId ? String(body.mediaId) : null;
    const replyToRaw = Number(body.replyTo || 0) || 0;

    if (kind === 'text' && !text) return sendJSON(res, 400, { error: 'empty', message: 'الرسالة فاضية' });
    if (text.length > MAX_BODY) return sendJSON(res, 400, { error: 'too_long', message: 'الرسالة طويلة أوي' });
    if (kind !== 'text' && !mediaId) return sendJSON(res, 400, { error: 'no_media', message: 'مفيش ملف مرفق' });
    if (!groupId && to === me.id) return sendJSON(res, 400, { error: 'self', message: 'مش ممكن تبعت لنفسك' });
    if (tooManyAttempts('msg:' + me.id, 60, 60 * 1000)) {
      return sendJSON(res, 429, { error: 'rate_limited', message: 'بتبعت بسرعة أوي، استنى شوية' });
    }

    let peer = null;
    let group = null;

    if (groupId) {
      if (!(await store.isGroupMember(groupId, me.id))) {
        return sendJSON(res, 403, { error: 'not_member', message: 'إنت مش عضو في الجروب ده' });
      }
      group = await store.getGroup(groupId);
    } else {
      peer = await store.findUserById(to);
      if (!peer) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
      const blocked = await store.blockState(me.id, to);
      if (blocked.iBlocked || blocked.blockedMe) {
        return sendJSON(res, 403, { error: 'blocked', message: 'مش ممكن تبعت للشخص ده' });
      }
      if (!(await store.canMessage(me.id, to))) {
        return sendJSON(res, 403, { error: 'request_required', message: 'ابعت طلب مراسلة الأول' });
      }
    }

    if (mediaId) {
      const found = await store.getMedia(mediaId);
      if (!found) return sendJSON(res, 404, { error: 'no_media', message: 'الملف مش موجود' });
      const expectedScope = groupId ? groupKey(groupId) : dmKey(me.id, to);
      if (found.meta.ownerId !== me.id || found.meta.scopeKey !== expectedScope) {
        return sendJSON(res, 403, { error: 'bad_media', message: 'الملف ده مش بتاع المحادثة دي' });
      }
    }

    let replyToId = null;
    if (replyToRaw) {
      const quoted = await store.getMessage(replyToRaw);
      if (!quoted || quoted.deleted) {
        return sendJSON(res, 400, { error: 'bad_reply', message: 'الرسالة اللي بترد عليها مش موجودة' });
      }
      const sameConversation = groupId
        ? quoted.groupId === groupId
        : !quoted.groupId &&
          ((quoted.from === me.id && quoted.to === to) || (quoted.from === to && quoted.to === me.id));
      if (!sameConversation) {
        return sendJSON(res, 400, { error: 'bad_reply', message: 'الرسالة دي مش من المحادثة دي' });
      }
      replyToId = quoted.id;
    }

    const message = await store.createMessage({
      senderId: me.id,
      recipientId: groupId ? null : to,
      groupId: groupId || null,
      kind,
      body: text,
      mediaId,
      replyToId,
    });

    const payload = { type: 'message', message };
    await attachMediaMeta([message]);
    const senderName = me.displayName || me.username;
    if (groupId) {
      await pushToGroupMembers(groupId, payload, null);
      notifyNewMessage({
        message,
        senderName,
        recipients: (group.members || []).map((member) => member.id),
        groupName: group.name,
      }).catch(() => {});
    } else {
      pushTo(to, payload);
      pushTo(me.id, payload);
      notifyNewMessage({ message, senderName, recipients: [to] }).catch(() => {});
    }
    return sendJSON(res, 201, { message });
  }

  /* ---------- القراءة والكتابة ---------- */

  if (route === '/api/read' && method === 'POST') {
    const body = await readBody(req);
    const peerId = String(body.peer || '');
    const groupId = String(body.group || '');

    if (groupId) {
      if (!(await store.isGroupMember(groupId, me.id))) {
        return sendJSON(res, 403, { error: 'not_member', message: 'إنت مش عضو في الجروب ده' });
      }
      await store.markGroupRead(groupId, me.id);
      return sendJSON(res, 200, { ok: true, unread: await store.countUnread(me.id) });
    }

    if (!peerId) return sendJSON(res, 400, { error: 'no_peer', message: 'مفيش محادثة' });
    const result = await store.markRead(me.id, peerId);
    if (result.upTo) pushTo(peerId, { type: 'read', peerId: me.id, upTo: result.upTo });
    return sendJSON(res, 200, { ok: true, upTo: result.upTo, unread: await store.countUnread(me.id) });
  }

  if (route === '/api/typing' && method === 'POST') {
    const body = await readBody(req);
    const to = String(body.to || '');
    const groupId = String(body.group || '');
    if (groupId) {
      if (await store.isGroupMember(groupId, me.id)) {
        await pushToGroupMembers(groupId, { type: 'typing', from: me.id, groupId }, me.id);
      }
    } else if (to) {
      pushTo(to, { type: 'typing', from: me.id });
    }
    return sendJSON(res, 200, { ok: true });
  }

  if (route === '/api/ping' && method === 'POST') {
    return sendJSON(res, 200, { ok: true, at: nowISO() });
  }

  /* ---------- رفع الميديا ---------- */

  if (route === '/api/upload' && method === 'POST') {
    const kind = url.searchParams.get('kind') || '';
    const peerId = url.searchParams.get('peer') || url.searchParams.get('to') || '';
    const groupId = url.searchParams.get('group') || '';
    const mime = cleanMime(req.headers['content-type']);
    const limit = kind === 'voice' ? MAX_VOICE_BYTES : MAX_IMAGE_BYTES;

    if (!MEDIA_KINDS.has(kind)) return sendJSON(res, 400, { error: 'bad_kind', message: 'نوع الملف مش مدعوم' });
    if (!mime) return sendJSON(res, 415, { error: 'bad_type', message: 'صيغة الملف مش مدعومة' });
    if (kind === 'image' && !isImageMime(mime)) return sendJSON(res, 415, { error: 'bad_type', message: 'ده مش ملف صورة' });
    if (kind === 'voice' && isImageMime(mime)) return sendJSON(res, 415, { error: 'bad_type', message: 'ده مش ملف صوت' });

    let scopeKey = '';
    if (groupId) {
      if (!(await store.isGroupMember(groupId, me.id))) {
        return sendJSON(res, 403, { error: 'not_member', message: 'إنت مش عضو في الجروب ده' });
      }
      scopeKey = groupKey(groupId);
    } else {
      const peer = await store.findUserById(peerId);
      if (!peer) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
      scopeKey = dmKey(me.id, peerId);
    }

    let buffer;
    try {
      buffer = await readRawBody(req, limit);
    } catch {
      return sendJSON(res, 413, { error: 'too_large', message: 'الملف كبير أوي' });
    }
    if (!buffer.length) return sendJSON(res, 400, { error: 'empty', message: 'الملف فاضي' });

    const width = Number(url.searchParams.get('w') || 0) || null;
    const height = Number(url.searchParams.get('h') || 0) || null;
    const duration = Math.round(Number(url.searchParams.get('d') || 0)) || null;

    const media = await store.saveMedia({ ownerId: me.id, scopeKey, mime, width, height, duration, buffer });
    return sendJSON(res, 201, { media });
  }

  if (route.startsWith('/api/media/') && method === 'GET') {
    const mediaId = route.slice('/api/media/'.length);
    const found = await store.getMedia(mediaId);
    if (!found) return sendJSON(res, 404, { error: 'no_media', message: 'الملف مش موجود' });

    const { meta, buffer } = found;
    let ok = false;
    if (meta.scopeKey.startsWith('profile:')) ok = true;
    else if (meta.scopeKey.startsWith('dm:')) ok = meta.scopeKey.slice(3).split('|').includes(me.id);
    else if (meta.scopeKey.startsWith('g:')) ok = await store.isGroupMember(meta.scopeKey.slice(2), me.id);
    if (!ok) return sendJSON(res, 403, { error: 'forbidden', message: 'مش مسموح' });

    return sendBuffer(res, 200, buffer, meta.mime, 'private, max-age=604800');
  }

  /* ---------- طلبات المراسلة ---------- */

  if (route === '/api/requests' && method === 'GET') {
    const requests = await store.listRequests(me.id);
    const blocked = await store.listBlocks(me.id);
    return sendJSON(res, 200, { ...requests, blocked });
  }

  if (route === '/api/requests' && method === 'POST') {
    const body = await readBody(req);
    const to = String(body.to || '');
    if (!to || to === me.id) return sendJSON(res, 400, { error: 'bad_target', message: 'مش ممكن تبعت طلب لنفسك' });
    const target = await store.findUserById(to);
    if (!target) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
    if (tooManyAttempts('req:' + me.id, 20, 60 * 60 * 1000)) {
      return sendJSON(res, 429, { error: 'rate_limited', message: 'طلبات كثيرة، جرّب بعد شوية' });
    }
    const blocked = await store.blockState(me.id, to);
    if (blocked.iBlocked || blocked.blockedMe) {
      return sendJSON(res, 403, { error: 'blocked', message: 'مش ممكن تبعت طلب للشخص ده' });
    }
    if (await store.canMessage(me.id, to)) {
      return sendJSON(res, 409, { error: 'already_connected', message: 'إنتوا أصلاً بتتكلموا — افتح المحادثة على طول' });
    }
    const request = await store.createRequest({ fromId: me.id, toId: to, message: body.message });
    pushTo(to, { type: 'request', request: { id: request.id, user: me, message: request.message, at: request.createdAt } });
    return sendJSON(res, 201, { request });
  }

  if (route.startsWith('/api/requests/') && method === 'POST') {
    const parts = route.split('/').filter(Boolean); // api, requests, :id, respond
    const requestId = parts[2];
    if (parts[3] !== 'respond') return sendJSON(res, 404, { error: 'not_found', message: 'المسار غير موجود' });
    const body = await readBody(req);
    const accept = !!body.accept;
    const updated = await store.respondRequest(requestId, me.id, accept);
    if (!updated) return sendJSON(res, 404, { error: 'no_request', message: 'الطلب مش موجود أو اترد عليه خلاص' });
    if (accept) {
      pushTo(updated.fromId, { type: 'request-accepted', userId: me.id, requestId: updated.id });
      pushTo(updated.fromId, { type: 'chat-new', chatId: me.id, chatType: 'dm' });
    }
    return sendJSON(res, 200, { request: updated });
  }

  /* ---------- الحظر ---------- */

  if (route === '/api/block' && method === 'POST') {
    const body = await readBody(req);
    const peerId = String(body.peer || '');
    if (!peerId || peerId === me.id) return sendJSON(res, 400, { error: 'bad_target', message: 'مش ممكن تحظر نفسك' });
    const peer = await store.findUserById(peerId);
    if (!peer) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
    await store.blockUser(me.id, peerId);
    const chats = await store.listChats(me.id);
    const mine = chats.find((c) => c.type === 'dm' && c.peer && c.peer.id === peerId);
    if (mine && mine.last) await store.hideChat(me.id, peerId, mine.last.id);
    return sendJSON(res, 200, { ok: true });
  }

  if (route.startsWith('/api/block/') && method === 'DELETE') {
    const peerId = route.slice('/api/block/'.length);
    await store.unblockUser(me.id, peerId);
    return sendJSON(res, 200, { ok: true });
  }

  /* ---------- حذف المحادثة من القائمة ---------- */

  if (route.startsWith('/api/chats/') && method === 'DELETE') {
    const peerId = route.slice('/api/chats/'.length);
    const chats = await store.listChats(me.id);
    const chat = chats.find((c) => c.type === 'dm' && c.peer && c.peer.id === peerId);
    if (chat && chat.last) await store.hideChat(me.id, peerId, chat.last.id);
    return sendJSON(res, 200, { ok: true });
  }

  /* ---------- تعديل رسالة ---------- */

  if (route.startsWith('/api/messages/') && method === 'PATCH') {
    const messageId = Number(route.slice('/api/messages/'.length));
    if (!messageId) return sendJSON(res, 400, { error: 'bad_id', message: 'رسالة غير معروفة' });
    const body = await readBody(req);
    const text = String(body.body || '').trim();
    if (!text) return sendJSON(res, 400, { error: 'empty', message: 'الرسالة فاضية' });
    if (text.length > MAX_EDIT_BODY) return sendJSON(res, 400, { error: 'too_long', message: 'الرسالة طويلة أوي' });
    const existing = await store.getMessage(messageId);
    if (!existing) return sendJSON(res, 404, { error: 'no_message', message: 'الرسالة مش موجودة' });
    if (existing.from !== me.id) {
      return sendJSON(res, 403, { error: 'not_owner', message: 'مش ممكن تعدّل رسالة حد تاني' });
    }
    if (existing.deleted) return sendJSON(res, 400, { error: 'deleted', message: 'الرسالة اتحذفت' });
    if (existing.kind !== 'text') {
      return sendJSON(res, 400, { error: 'not_text', message: 'الملفات مش بتتعدّل' });
    }
    const updated = await store.editMessage(messageId, me.id, text);
    if (!updated || updated.error) {
      return sendJSON(res, 400, { error: 'edit_failed', message: 'مش قادر يعدّل الرسالة' });
    }
    const payload = { type: 'message-edited', message: updated };
    if (updated.groupId) await pushToGroupMembers(updated.groupId, payload, null);
    else {
      pushTo(updated.to, payload);
      pushTo(updated.from, payload);
    }
    return sendJSON(res, 200, { message: updated });
  }

  /* ---------- تفاعل على رسالة ---------- */

  if (route.startsWith('/api/messages/') && route.endsWith('/react') && method === 'POST') {
    const messageId = Number(route.slice('/api/messages/'.length, -'/react'.length));
    if (!messageId) return sendJSON(res, 400, { error: 'bad_id', message: 'رسالة غير معروفة' });
    const body = await readBody(req);
    const emoji = String(body.emoji || '');
    if (!REACTIONS.includes(emoji)) {
      return sendJSON(res, 400, { error: 'bad_emoji', message: 'التفاعل ده مش مدعوم' });
    }
    const existing = await store.getMessage(messageId);
    if (!existing) return sendJSON(res, 404, { error: 'no_message', message: 'الرسالة مش موجودة' });
    if (existing.deleted) return sendJSON(res, 400, { error: 'deleted', message: 'الرسالة اتحذفت' });
    if (existing.groupId) {
      if (!(await store.isGroupMember(existing.groupId, me.id))) {
        return sendJSON(res, 403, { error: 'not_member', message: 'إنت مش عضو في الجروب ده' });
      }
    } else if (existing.from !== me.id && existing.to !== me.id) {
      return sendJSON(res, 403, { error: 'not_member', message: 'الرسالة دي مش في محادثتك' });
    }
    const reactions = await store.setReaction(messageId, me.id, emoji);
    const payload = { type: 'reaction', messageId, reactions };
    if (existing.groupId) await pushToGroupMembers(existing.groupId, payload, null);
    else {
      pushTo(existing.to, payload);
      pushTo(existing.from, payload);
    }
    return sendJSON(res, 200, { messageId, reactions });
  }

  /* ---------- حذف رسالة للجميع ---------- */

  if (route.startsWith('/api/messages/') && method === 'DELETE') {
    const messageId = Number(route.slice('/api/messages/'.length));
    if (!messageId) return sendJSON(res, 400, { error: 'bad_id', message: 'رسالة غير معروفة' });
    const existing = await store.getMessage(messageId);
    if (!existing) return sendJSON(res, 404, { error: 'no_message', message: 'الرسالة مش موجودة' });
    if (existing.from !== me.id) {
      return sendJSON(res, 403, { error: 'not_owner', message: 'مش ممكن تحذف رسالة حد تاني' });
    }
    const updated = await store.deleteMessage(messageId, me.id);
    if (!updated || updated.error) {
      return sendJSON(res, 400, { error: 'delete_failed', message: 'مش قادر يحذف الرسالة' });
    }
    const payload = { type: 'message-deleted', id: messageId, from: updated.from, to: updated.to, groupId: updated.groupId };
    if (updated.groupId) await pushToGroupMembers(updated.groupId, payload, null);
    else {
      pushTo(updated.to, payload);
      pushTo(updated.from, payload);
    }
    return sendJSON(res, 200, { message: updated });
  }

  /* ---------- الإشعارات ---------- */

  if (route === '/api/push/key' && method === 'GET') {
    return sendJSON(res, 200, pushStatus());
  }

  if (route === '/api/push/subscribe' && method === 'POST') {
    const body = await readBody(req);
    const sub = body.subscription || body;
    const endpoint = String(sub.endpoint || '');
    const keys = sub.keys || {};
    if (!/^https:\/\//.test(endpoint) || !keys.p256dh || !keys.auth) {
      return sendJSON(res, 400, { error: 'bad_subscription', message: 'الاشتراك في الإشعارات مش مظبوط' });
    }
    const saved = await store.savePushSub({
      userId: me.id,
      endpoint,
      p256dh: String(keys.p256dh),
      auth: String(keys.auth),
      ua: String(req.headers['user-agent'] || '').slice(0, 200),
    });
    return sendJSON(res, 201, { ok: true, id: saved.id });
  }

  if (route === '/api/push/unsubscribe' && method === 'POST') {
    const body = await readBody(req);
    const endpoint = String(body.endpoint || '');
    if (endpoint) await store.deletePushSub(endpoint);
    return sendJSON(res, 200, { ok: true });
  }

  if (route === '/api/push/test' && method === 'POST') {
    const result = await sendPushTo(me.id, {
      title: 'شاتك',
      body: 'الإشعارات شغالة ✅',
      convKey: '',
      chatType: 'dm',
      chatId: '',
      tag: 'chatk-test',
    });
    return sendJSON(res, 200, { ok: true, enabled: pushStatus().enabled, ...result });
  }

  if (route === '/api/stream' && method === 'GET') {
    return openStream(req, res, me.id);
  }

  return sendJSON(res, 404, { error: 'not_found', message: 'المسار غير موجود' });
}

/* ------------------------------------------------------------------ */
/* الملفات الثابتة + صفحة التطبيق                                      */
/* ------------------------------------------------------------------ */

const STATIC_FILES = ['index.html', 'app.js', 'styles.css', 'splash.mp4'];

const ASSETLINKS = JSON.stringify([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'xyz.ethiodeploy.chatk', sha256_cert_fingerprints: ['4A:A4:01:44:37:A6:64:0B:FC:FB:92:78:3E:F6:5D:BF:D3:50:DC:BD:3D:85:08:7B:68:71:B6:CA:4D:82:2D:30'] } }], null, 2);

const ASSETS = {
  '/icon-192.png': 'icon-192.png',
  '/icon-512.png': 'icon-512.png',
  '/icon-maskable-512.png': 'icon-maskable-512.png',
  '/apple-touch-icon.png': 'apple-touch-icon.png',
  '/favicon.ico': 'icon-192.png',
};

function serveStatic(req, res, name, cache = 'no-cache') {
  const filePath = path.join(__dirname, name);
  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch {
    return sendText(res, 404, 'not found');
  }
  const ext = path.extname(name);
  const type = MIME[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': data.length,
    'Cache-Control': cache,
    ...SECURITY_HEADERS,
  });
  res.end(data);
}

function manifest() {
  return JSON.stringify(
    {
      name: APP_SLUG,
      short_name: APP_SLUG,
      description: 'ماسنجر بسيط: اسم مستخدم وكلمة مرور، وخلاص.',
      lang: 'ar',
      dir: 'rtl',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      display_override: ['standalone', 'fullscreen'],
      orientation: 'portrait',
      background_color: '#261D32',
      theme_color: '#603C92',
      icons: [
        { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    },
    null,
    2
  );
}

function serviceWorker() {
  return `/* شاتك — service worker (${APP_VERSION}) */
const CACHE = 'chatk-v8';
const SHELL = ['/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()).catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // الشبكة فقط لطلبات الـ API

  // صفحات وكود التطبيق: من الشبكة دايمًا عشان أي تحديث يبان فورًا
  if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/app.js' || url.pathname === '/styles.css') {
    event.respondWith(fetch(req, { cache: 'no-store' }).catch(() => caches.match(req).then((hit) => hit || Response.error())));
    return;
  }

  // الأيقونات والمانيفست: كاش مع تحديث في الخلفية
  event.respondWith(
    caches.match(req).then((hit) => {
      const network = fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => hit || Response.error());
      return hit || network;
    })
  );
});

/* ---------------- الإشعارات ---------------- */

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = data.title || 'شاتك';
  const options = {
    body: data.body || 'رسالة جديدة',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: data.tag || 'chatk',
    dir: 'rtl',
    lang: 'ar',
    data,
  };
  event.waitUntil(
    (async () => {
      const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const focused = list.find((c) => c.focused && c.visibilityState === 'visible');
      if (focused) return; // التطبيق مفتوح قصاده — مش محتاج إشعار
      await self.registration.showNotification(title, options);
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  event.waitUntil(
    (async () => {
      const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of list) {
        client.postMessage({ type: 'open-chat', chatType: data.chatType, chatId: data.chatId });
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) {
        const target = data.convKey ? '/?chat=' + encodeURIComponent(data.convKey) : '/';
        return self.clients.openWindow(target);
      }
    })()
  );
});
`;
}

/* ------------------------------------------------------------------ */
/* السيرفر                                                             */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch {
    return sendText(res, 400, 'bad request');
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, SECURITY_HEADERS);
    return res.end();
  }

  try {
    if (appState.dbError && url.pathname !== '/api/health' && url.pathname !== '/api/config') {
      if (url.pathname.startsWith('/api/')) {
        return sendJSON(res, 503, { error: 'db_down', message: 'قاعدة البيانات مش متوصلة — جرّب تاني بعد شوية' });
      }
      return sendText(res, 503, dbErrorPage(), 'text/html; charset=utf-8');
    }

    if (url.pathname.startsWith('/api/')) {
      await handleAPI(req, res, url);
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      return serveStatic(req, res, 'index.html', 'no-store');
    }
    if (url.pathname === '/app.js' || url.pathname === '/styles.css') {
      return serveStatic(req, res, url.pathname.slice(1), 'no-store');
    }
    if (url.pathname === '/manifest.webmanifest') {
      return sendBuffer(res, 200, Buffer.from(manifest(), 'utf8'), MIME['.webmanifest'], 'no-cache');
    }
    if (url.pathname === '/sw.js') {
      return sendBuffer(res, 200, Buffer.from(serviceWorker(), 'utf8'), MIME['.js'], 'no-cache');
    }
    if (url.pathname === '/.well-known/assetlinks.json') {
      return sendBuffer(res, 200, Buffer.from(ASSETLINKS, 'utf8'), MIME['.json'], 'public, max-age=3600');
    }
    if (ASSETS[url.pathname]) return serveStatic(req, res, ASSETS[url.pathname], 'public, max-age=86400');
    if (STATIC_FILES.includes(url.pathname.slice(1))) return serveStatic(req, res, url.pathname.slice(1));

    return sendText(res, 404, 'not found');
  } catch (err) {
    console.error('[server]', err);
    if (!res.headersSent) sendJSON(res, 500, { error: 'server_error', message: 'حصل خطأ في السيرفر، جرّب تاني' });
    else res.end();
  }
});

function dbErrorPage() {
  const problem = dbProblem() || 'خطأ غير معروف';
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${APP_NAME} — مشكلة في قاعدة البيانات</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;background:#f7f5fb;color:#1d1626;margin:0;padding:28px;line-height:1.7}
.box{max-width:560px;margin:8vh auto;background:#fff;border:1px solid #e8e1f1;border-radius:18px;padding:22px}
h1{font-size:19px;margin:0 0 10px}p{margin:0 0 10px;font-size:14px}
code{background:#f0ebf8;padding:2px 6px;border-radius:6px;direction:ltr;display:inline-block}
.small{color:#6f6480;font-size:12.5px}</style></head><body><div class="box">
<h1>التطبيق شغال، بس قاعدة البيانات مش متوصلة</h1>
<p>${problem}</p>
<p class="small">اتأكد إن المتغير <code>DATABASE_URL</code> متسجل في إعدادات الاستضافة بالقيمة الصح، وبعدها اعمل إعادة نشر.
لو المتغير موجود، يبقى قاعدة البيانات نفسها واقفة أو اللينك انتهت صلاحيته.</p>
<p class="small">نسخة ${APP_VERSION}</p>
</div></body></html>`;
}

async function main() {
  try {
    await store.init();
  } catch (err) {
    appState.dbError = err.message || String(err);
    console.error('\n[خطأ] قاعدة البيانات مش شغالة:', appState.dbError, '\n');
  }
  await ensureVapidKeys();
  server.listen(PORT, () => {
    console.log(`\n  ${APP_NAME} شغّال على المنفذ ${PORT}`);
    console.log(`  التخزين: ${store.kind}${store.durable ? ' (محفوظ دائمًا)' : ' (مؤقت — يُفقد عند إعادة التشغيل)'}\n`);
  });
}

async function shutdown(signal) {
  console.log(`\n[${signal}] إغلاق...`);
  try {
    if (store.close) await store.close();
  } catch {}
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

main().catch((err) => {
  console.error('فشل التشغيل:', err);
  process.exit(1);
});
