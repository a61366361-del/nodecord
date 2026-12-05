const crypto = require('node:crypto');
const db = require('./db');

// SMTP настройки можно задать через переменные окружения (courier).
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const MAIL_FROM = process.env.SMTP_FROM || (SMTP_USER || 'nodecord@localhost');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(candidate, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function validEmail(email) { return typeof email === 'string' && EMAIL_RE.test(email); }

function findUserByUsername(username) {
  return db.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').get(username);
}
function findUserByEmail(email) {
  return db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email);
}

function createPendingEmailCode(email, purpose = 'register') {
  const code = crypto.randomInt(100000, 999999).toString();
  const now = Date.now();
  const expires = now + 15 * 60 * 1000; // 15 минут
  db.prepare('DELETE FROM email_codes WHERE email = ? AND purpose = ?').run(email, purpose);
  db.prepare('INSERT INTO email_codes (email, code, purpose, created_at, expires_at) VALUES (?,?,?,?,?)')
    .run(email, code, purpose, now, expires);
  return code;
}

function verifyEmailCode(email, code, purpose = 'register') {
  const row = db.prepare('SELECT * FROM email_codes WHERE lower(email) = lower(?) AND purpose = ?')
    .get(email, purpose);
  if (!row) return false;
  if (row.expires_at < Date.now()) { db.prepare('DELETE FROM email_codes WHERE id = ?').run(row.id); return false; }
  if (row.code !== String(code).trim()) return false;
  db.prepare('DELETE FROM email_codes WHERE id = ?').run(row.id);
  return true;
}

function createUser(username, email, password) {
  if (findUserByUsername(username)) return { error: 'Пользователь с таким именем уже существует' };
  if (findUserByEmail(email)) return { error: 'Email уже используется' };
  const created = Date.now();
  const info = db.prepare(
    'INSERT INTO users (username, email, password_hash, created_at) VALUES (?, ?, ?, ?)'
  ).run(username, email, hashPassword(password), created);
  return { id: Number(info.lastInsertRowid), username, email, created_at: created };
}

function markEmailVerified(userId) {
  db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(userId);
}

function getUserById(id) {
  return db.prepare('SELECT id, username, email, email_verified, avatar_color, created_at FROM users WHERE id = ?').get(id);
}

// ---- SMTP send (minimal, uses node:net; falls back to logging if unconfigured) ----
const net = require('node:net');
const tls = require('node:tls');

function sendEmail(to, subject, text) {
  // If SMTP not configured, log the content so a local admin/user can read the code.
  if (!SMTP_HOST || !SMTP_USER) {
    console.log(`[EMAIL-FALLBACK] To: ${to} | Subject: ${subject}`);
    console.log(`[EMAIL-FALLBACK] Body:\n${text}`);
    return Promise.resolve({ fallback: true, preview: text });
  }
  return new Promise((resolve, reject) => {
    let sock;
    const lines = [];
    let step = 0;
    let data = '';
    const socketFor = (port, host, secure) => secure
      ? tls.connect({ port, host, rejectUnauthorized: false })
      : net.connect(port, host);
    sock = socketFor(SMTP_PORT, SMTP_HOST, SMTP_PORT === 465);
    const on = (tag, fn) => sock.on(tag, fn);
    sock.setEncoding('utf8');
    sock.on('error', reject);
    sock.on('data', (chunk) => {
      data += chunk;
      if (!data.includes('\r\n')) return;
      const last = data.trimEnd().split('\r\n').pop();
      data = '';
      const code = parseInt(last.slice(0, 3), 10);
      if (code >= 400) { sock.end(); return reject(new Error('SMTP error: ' + last)); }
      try { stepFn(step++); } catch (e) { sock.end(); reject(e); }
    });
    const send = (cmd) => sock.write(cmd + '\r\n');
    const stepFn = (n) => {
      switch (n) {
        case 0: send(`EHLO ${require('node:os').hostname()}`); break;
        case 1: send(`AUTH LOGIN`); break;
        case 2: send(Buffer.from(SMTP_USER).toString('base64')); break;
        case 3: send(Buffer.from(SMTP_PASS).toString('base64')); break;
        case 4: send(`MAIL FROM:<${MAIL_FROM}>`); break;
        case 5: send(`RCPT TO:<${to}>`); break;
        case 6: send('DATA'); break;
        case 7:
          send(`Subject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text}\r\n.`);
          break;
        case 8: send('QUIT'); sock.end(); resolve({ ok: true }); break;
        default: break;
      }
    };
    // Start the dialogue
    setImmediate(() => { /* first line is 220 greeting already in data handler */ });
  });
}

module.exports = {
  hashPassword, verifyPassword,
  validEmail, createPendingEmailCode, verifyEmailCode,
  findUserByUsername, findUserByEmail, createUser, markEmailVerified, getUserById,
  sendEmail,
};