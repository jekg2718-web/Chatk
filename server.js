'use strict';
/*
 * شاتك — ماسنجر شخصي بسيط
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
const SIGNUP_CODE = process.env.SIGNUP_CODE || ''; // اختياري: لو حطيته، التسجيل يحتاج كود دعوة

const MAX_BODY = 4000;          // أقصى طول للرسالة
const MAX_USERNAME = 20;
const MIN_USERNAME = 3;
const MIN_PASSWORD = 6;
const SESSION_DAYS = 90;

const USERNAME_RE = /^[\p{L}\p{N}_.]+$/u;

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

/* كلمة المرور: scrypt مع ملح عشوائي */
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

/* ------------------------------------------------------------------ */
/* التخزين ١: ملف JSON على القرص (بدون أي إعداد)                        */
/* ------------------------------------------------------------------ */

function createFileStore() {
  const file = path.join(DATA_DIR, 'store.json');
  let db = { seq: 0, users: [], sessions: [], messages: [] };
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
      }
    } catch (err) {
      console.error('[store] تعذّر قراءة الملف، سنبدأ بقاعدة فارغة:', err.message);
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

  const pub = (u) => (u ? { id: u.id, username: u.username, displayName: u.displayName || u.username } : null);

  return {
    kind: 'file',
    durable: false,
    async init() {},
    async close() { if (timer) { clearTimeout(timer); timer = null; } writeNow(); },

    async createUser({ username, displayName, passHash }) {
      const key = usernameKey(username);
      if (db.users.some((u) => u.key === key)) return null;
      const user = {
        id: newId(),
        username: normalizeUsername(username),
        key,
        displayName: (displayName || '').trim() || normalizeUsername(username),
        passHash,
        createdAt: nowISO(),
      };
      db.users.push(user);
      save();
      return pub(user);
    },

    async findUserByKey(key) {
      const u = db.users.find((x) => x.key === key);
      return u ? { ...pub(u), passHash: u.passHash } : null;
    },

    async findUserById(id) {
      const u = db.users.find((x) => x.id === id);
      return pub(u);
    },

    async searchUsers(query, excludeId, limit = 12) {
      const q = usernameKey(query);
      if (!q) return [];
      const starts = [];
      const contains = [];
      for (const u of db.users) {
        if (u.id === excludeId) continue;
        if (u.key === q) starts.unshift(pub(u));
        else if (u.key.startsWith(q)) starts.push(pub(u));
        else if (u.key.includes(q) || (u.displayName || '').toLowerCase().includes(q)) contains.push(pub(u));
      }
      return starts.concat(contains).slice(0, limit);
    },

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

    async createMessage({ senderId, recipientId, body }) {
      db.seq += 1;
      const msg = { id: db.seq, from: senderId, to: recipientId, body, at: nowISO(), readAt: null };
      db.messages.push(msg);
      save();
      return msg;
    },

    async listMessages(userId, peerId, beforeId, limit) {
      const rows = db.messages.filter(
        (m) =>
          ((m.from === userId && m.to === peerId) || (m.from === peerId && m.to === userId)) &&
          (!beforeId || m.id < beforeId)
      );
      return rows.slice(-limit);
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
      return { peerId, upTo };
    },

    async listChats(userId) {
      const byPeer = new Map();
      for (const m of db.messages) {
        if (m.from !== userId && m.to !== userId) continue;
        const peerId = m.from === userId ? m.to : m.from;
        let entry = byPeer.get(peerId);
        if (!entry) {
          entry = { peerId, last: null, unread: 0 };
          byPeer.set(peerId, entry);
        }
        if (!entry.last || m.id > entry.last.id) entry.last = m;
        if (m.to === userId && !m.readAt) entry.unread += 1;
      }
      const chats = [];
      for (const entry of byPeer.values()) {
        const peer = pub(db.users.find((u) => u.id === entry.peerId));
        if (!peer) continue;
        chats.push({
          peer,
          last: {
            id: entry.last.id,
            from: entry.last.from,
            body: entry.last.body,
            at: entry.last.at,
            readAt: entry.last.readAt,
          },
          unread: entry.unread,
        });
      }
      chats.sort((a, b) => b.last.id - a.last.id);
      return chats.slice(0, 100);
    },

    async countUnread(userId) {
      return db.messages.filter((m) => m.to === userId && !m.readAt).length;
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
  const pub = (row) =>
    row ? { id: row.id, username: row.username, displayName: row.display_name || row.username } : null;
  const toMsg = (row) => ({
    id: Number(row.id),
    from: row.sender_id,
    to: row.recipient_id,
    body: row.body,
    at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    readAt: row.read_at ? (row.read_at instanceof Date ? row.read_at.toISOString() : row.read_at) : null,
  });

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
          recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          body TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          read_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS messages_sender_idx ON messages (sender_id, id DESC);
        CREATE INDEX IF NOT EXISTS messages_recipient_idx ON messages (recipient_id, id DESC);
        CREATE INDEX IF NOT EXISTS messages_unread_idx ON messages (recipient_id) WHERE read_at IS NULL;
      `);
      console.log('[pg] الجداول جاهزة');
    },

    async close() {
      await pool.end();
    },

    async createUser({ username, displayName, passHash }) {
      const key = usernameKey(username);
      try {
        const res = await q(
          `INSERT INTO users (id, username, username_key, display_name, pass_hash)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (username_key) DO NOTHING
           RETURNING *`,
          [newId(), normalizeUsername(username), key, (displayName || '').trim() || normalizeUsername(username), passHash]
        );
        return res.rows[0] ? pub(res.rows[0]) : null;
      } catch (err) {
        console.error('[pg] createUser:', err.message);
        throw err;
      }
    },

    async findUserByKey(key) {
      const res = await q('SELECT * FROM users WHERE username_key = $1', [key]);
      const row = res.rows[0];
      return row ? { ...pub(row), passHash: row.pass_hash } : null;
    },

    async findUserById(id) {
      const res = await q('SELECT * FROM users WHERE id = $1', [id]);
      return pub(res.rows[0]);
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
      return res.rows.map(pub);
    },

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

    async createMessage({ senderId, recipientId, body }) {
      const res = await q(
        `INSERT INTO messages (sender_id, recipient_id, body) VALUES ($1, $2, $3) RETURNING *`,
        [senderId, recipientId, body]
      );
      return toMsg(res.rows[0]);
    },

    async listMessages(userId, peerId, beforeId, limit) {
      const params = [userId, peerId];
      let where = '((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))';
      if (beforeId) {
        params.push(beforeId);
        where += ` AND id < $${params.length}`;
      }
      params.push(limit);
      const res = await q(
        `SELECT * FROM (
           SELECT * FROM messages WHERE ${where} ORDER BY id DESC LIMIT $${params.length}
         ) t ORDER BY id ASC`,
        params
      );
      return res.rows.map(toMsg);
    },

    async markRead(userId, peerId) {
      const res = await q(
        `UPDATE messages SET read_at = now()
         WHERE recipient_id = $1 AND sender_id = $2 AND read_at IS NULL
         RETURNING id`,
        [userId, peerId]
      );
      let upTo = 0;
      for (const row of res.rows) upTo = Math.max(upTo, Number(row.id));
      return { peerId, upTo };
    },

    async listChats(userId) {
      const res = await q(
        `WITH conv AS (
           SELECT CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END AS peer_id,
                  id, sender_id, body, created_at, read_at
           FROM messages
           WHERE sender_id = $1 OR recipient_id = $1
         ),
         last AS (
           SELECT DISTINCT ON (peer_id) peer_id, id, sender_id, body, created_at, read_at
           FROM conv ORDER BY peer_id, id DESC
         ),
         unread AS (
           SELECT sender_id AS peer_id, count(*)::int AS n
           FROM messages WHERE recipient_id = $1 AND read_at IS NULL GROUP BY sender_id
         )
         SELECT l.*, u.username, u.display_name, coalesce(un.n, 0) AS unread
         FROM last l
         JOIN users u ON u.id = l.peer_id
         LEFT JOIN unread un ON un.peer_id = l.peer_id
         ORDER BY l.id DESC
         LIMIT 100`,
        [userId]
      );
      return res.rows.map((row) => ({
        peer: { id: row.peer_id, username: row.username, displayName: row.display_name || row.username },
        last: {
          id: Number(row.id),
          from: row.sender_id,
          body: row.body,
          at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
          readAt: row.read_at ? (row.read_at instanceof Date ? row.read_at.toISOString() : row.read_at) : null,
        },
        unread: row.unread,
      }));
    },

    async countUnread(userId) {
      const res = await q('SELECT count(*)::int AS n FROM messages WHERE recipient_id = $1 AND read_at IS NULL', [userId]);
      return res.rows[0].n;
    },
  };
}

const store = DATABASE_URL ? createPostgresStore(DATABASE_URL) : createFileStore();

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
  '.svg': 'image/svg+xml',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
    "connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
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

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('bad_json'));
      }
    });
    req.on('error', reject);
  });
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
  const bits = [
    `sid=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps(req)) bits.push('Secure');
  return bits.join('; ');
}

/* ------------------------------------------------------------------ */
/* تحديد المحاولات (حماية بسيطة من التخمين)                             */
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
/* البث اللحظي (Server-Sent Events) + الحضور                            */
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

async function broadcastPresence(userId, online) {
  try {
    const chats = await store.listChats(userId);
    for (const chat of chats) pushTo(chat.peer.id, { type: 'presence', userId, online });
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

async function currentUser(req) {
  const cookies = parseCookies(req);
  const token = cookies.sid;
  if (!token) return null;
  const session = await store.getSession(hashToken(token));
  if (!session) return null;
  return store.findUserById(session.userId);
}

/* ------------------------------------------------------------------ */
/* المسارات                                                            */
/* ------------------------------------------------------------------ */

const appState = { startedAt: nowISO() };

async function handleAPI(req, res, url) {
  const route = url.pathname.replace(/\/+$/, '') || '/api';
  const method = req.method || 'GET';
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';

  /* ---------- حالة الخدمة ---------- */
  if (route === '/api/health') {
    return sendJSON(res, 200, {
      ok: true,
      app: APP_NAME,
      storage: store.kind,
      durable: store.durable,
      startedAt: appState.startedAt,
      users: undefined,
    });
  }

  /* ---------- إعدادات عامة (بدون تسجيل دخول) ---------- */
  if (route === '/api/config') {
    return sendJSON(res, 200, { appName: APP_NAME, signupCodeRequired: !!SIGNUP_CODE });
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

    const user = await store.createUser({
      username,
      displayName,
      passHash: hashPassword(password),
    });
    if (!user) {
      return sendJSON(res, 409, { error: 'username_taken', message: 'اسم المستخدم ده محجوز، جرّب اسم تاني' });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    await store.createSession(hashToken(token), user.id);
    res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_DAYS * 86400));
    return sendJSON(res, 201, { user, chats: [], unread: 0, durable: store.durable, appName: APP_NAME });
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
    const user = { id: found.id, username: found.username, displayName: found.displayName };
    const chats = await store.listChats(user.id);
    const unread = await store.countUnread(user.id);
    return sendJSON(res, 200, { user, chats, unread, durable: store.durable, appName: APP_NAME });
  }

  /* ---------- من هنا: كل شيء يحتاج تسجيل دخول ---------- */
  const me = await currentUser(req);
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
    return sendJSON(res, 200, {
      user: me,
      chats,
      unread,
      durable: store.durable,
      appName: APP_NAME,
      storage: store.kind,
    });
  }

  if (route === '/api/chats' && method === 'GET') {
    const chats = await store.listChats(me.id);
    for (const chat of chats) chat.online = isOnline(chat.peer.id);
    return sendJSON(res, 200, { chats, unread: await store.countUnread(me.id) });
  }

  if (route === '/api/search' && method === 'GET') {
    const query = url.searchParams.get('q') || '';
    if (usernameKey(query).length < 1) return sendJSON(res, 200, { users: [] });
    const users = await store.searchUsers(query, me.id, 12);
    return sendJSON(res, 200, { users });
  }

  if (route === '/api/messages' && method === 'GET') {
    const peerId = url.searchParams.get('peer') || '';
    const before = Number(url.searchParams.get('before') || 0) || null;
    const peer = await store.findUserById(peerId);
    if (!peer) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
    const messages = await store.listMessages(me.id, peerId, before, 50);
    return sendJSON(res, 200, { peer, messages, online: isOnline(peerId) });
  }

  if (route === '/api/messages' && method === 'POST') {
    const body = await readBody(req);
    const text = String(body.body || '').trim();
    const to = String(body.to || '');
    if (!text) return sendJSON(res, 400, { error: 'empty', message: 'الرسالة فاضية' });
    if (text.length > MAX_BODY) return sendJSON(res, 400, { error: 'too_long', message: 'الرسالة طويلة أوي' });
    if (to === me.id) return sendJSON(res, 400, { error: 'self', message: 'مش ممكن تبعت لنفسك' });
    const peer = await store.findUserById(to);
    if (!peer) return sendJSON(res, 404, { error: 'no_such_user', message: 'المستخدم غير موجود' });
    if (tooManyAttempts('msg:' + me.id, 60, 60 * 1000)) {
      return sendJSON(res, 429, { error: 'rate_limited', message: 'بتبعت بسرعة أوي، استنى شوية' });
    }
    const message = await store.createMessage({ senderId: me.id, recipientId: to, body: text });
    pushTo(to, { type: 'message', message });
    pushTo(me.id, { type: 'message', message });
    return sendJSON(res, 201, { message });
  }

  if (route === '/api/read' && method === 'POST') {
    const body = await readBody(req);
    const peerId = String(body.peer || '');
    if (!peerId) return sendJSON(res, 400, { error: 'no_peer', message: 'مفيش محادثة' });
    const result = await store.markRead(me.id, peerId);
    if (result.upTo) pushTo(peerId, { type: 'read', peerId: me.id, upTo: result.upTo });
    return sendJSON(res, 200, { ok: true, upTo: result.upTo, unread: await store.countUnread(me.id) });
  }

  if (route === '/api/typing' && method === 'POST') {
    const body = await readBody(req);
    const to = String(body.to || '');
    if (to) pushTo(to, { type: 'typing', from: me.id });
    return sendJSON(res, 200, { ok: true });
  }

  if (route === '/api/ping' && method === 'POST') {
    return sendJSON(res, 200, { ok: true, at: nowISO() });
  }

  if (route === '/api/stream' && method === 'GET') {
    return openStream(req, res, me.id);
  }

  return sendJSON(res, 404, { error: 'not_found', message: 'المسار غير موجود' });
}

/* ------------------------------------------------------------------ */
/* الملفات الثابتة + صفحة التطبيق                                      */
/* ------------------------------------------------------------------ */

const STATIC_FILES = ['index.html', 'app.js', 'styles.css'];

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
  return `/* شاتك — service worker */
const CACHE = 'chatak-v1';
const SHELL = ['/', '/index.html', '/app.js', '/styles.css', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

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
  event.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('/index.html')))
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
    if (url.pathname.startsWith('/api/')) {
      await handleAPI(req, res, url);
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      return serveStatic(req, res, 'index.html');
    }
    if (url.pathname === '/app.js' || url.pathname === '/styles.css') {
      return serveStatic(req, res, url.pathname.slice(1));
    }
    if (url.pathname === '/manifest.webmanifest') {
      return sendBuffer(res, 200, Buffer.from(manifest(), 'utf8'), MIME['.webmanifest'], 'no-cache');
    }
    if (url.pathname === '/sw.js') {
      return sendBuffer(res, 200, Buffer.from(serviceWorker(), 'utf8'), MIME['.js'], 'no-cache');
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

async function main() {
  await store.init();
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
