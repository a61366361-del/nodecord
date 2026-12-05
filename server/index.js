const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('./db');
const auth = require('./auth');
const api = require('./api');
const socket = require('./ws');

const sessions = new Map(); // token -> { id, username }
const pendingRegistrations = new Map(); // email -> { username, email, password }

const HOST = process.env.HOST || '0.0.0.0';
const PORT = parseInt(process.env.PORT || '3000', 10);

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

function requireAuth(req, res) {
  const token = req.headers['authorization'];
  if (!token) return null;
  const user = sessions.get(token);
  if (!user) return null;
  return { id: user.id, username: user.username, token };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  // ---- static client ----
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    const file = path.join(__dirname, '..', 'client', 'index.html');
    if (fs.existsSync(file)) {
      const body = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(body);
    }
  }
  if (req.method === 'GET' && p.startsWith('/assets/')) {
    const file = path.join(__dirname, '..', 'client', p);
    if (fs.existsSync(file)) {
      const ext = path.extname(file);
      const mime = { '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'application/octet-stream';
      const body = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8` });
      return res.end(body);
    }
  }

  // ---- REST API ----
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' }); return res.end(); }
  res.setHeader('Access-Control-Allow-Origin', '*');

  try {
    // Auth
    // Step 1: request registration, send confirmation code to email
    if (p === '/api/register' && req.method === 'POST') {
      const { username, email, password } = await readBody(req);
      if (!username || username.length < 2) return sendJson(res, 400, { error: 'Имя не короче 2 символов' });
      if (!password || password.length < 4) return sendJson(res, 400, { error: 'Пароль не короче 4 символов' });
      if (!auth.validEmail(email)) return sendJson(res, 400, { error: 'Некорректный email' });
      if (auth.findUserByUsername(username)) return sendJson(res, 400, { error: 'Пользователь с таким именем уже существует' });
      if (auth.findUserByEmail(email)) return sendJson(res, 400, { error: 'Email уже используется' });
      // store pending data in memory map until verified
      const code = auth.createPendingEmailCode(email, 'register');
      pendingRegistrations.set(email, { username, email, password });
      const subj = 'NodeCord: код подтверждения';
      await auth.sendEmail(email, subj, `Здравствуйте!\n\nВаш код подтверждения для NodeCord: ${code}\n\nКод действителен 15 минут. Если вы не регистрировались — проигнорируйте это письмо.`);
      return sendJson(res, 200, { ok: true, sent: true });
    }

    // Step 2: confirm code, create account
    if (p === '/api/verify' && req.method === 'POST') {
      const { email, code } = await readBody(req);
      const reg = pendingRegistrations.get(email);
      if (!reg) return sendJson(res, 400, { error: 'Сначала запросите код' });
      if (!auth.verifyEmailCode(email, code, 'register')) return sendJson(res, 400, { error: 'Неверный или просроченный код' });
      const r = auth.createUser(reg.username, reg.email, reg.password);
      if (r.error) return sendJson(res, 400, { error: r.error });
      pendingRegistrations.delete(email);
      auth.markEmailVerified(r.id);
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, { id: r.id, username: r.username });
      return sendJson(res, 201, { token, user: { id: r.id, username: r.username, email: r.email } });
    }

    // Resend code
    if (p === '/api/resend-code' && req.method === 'POST') {
      const { email } = await readBody(req);
      if (!pendingRegistrations.has(email)) return sendJson(res, 400, { error: 'Сначала запросите код' });
      const code = auth.createPendingEmailCode(email, 'register');
      await auth.sendEmail(email, 'NodeCord: код подтверждения', `Ваш код подтверждения: ${code} (действителен 15 мин)`);
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/login' && req.method === 'POST') {
      const { username, password } = await readBody(req);
      // allow login by username or email
      const user = auth.findUserByUsername(username) || (auth.validEmail(username) ? auth.findUserByEmail(username) : null);
      if (!user || !auth.verifyPassword(password, user.password_hash)) {
        return sendJson(res, 401, { error: 'Неверное имя/email или пароль' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, { id: user.id, username: user.username });
      return sendJson(res, 200, { token, user: { id: user.id, username: user.username, email: user.email } });
    }

    const u = requireAuth(req, res);
    if (!u) return sendJson(res, 401, { error: 'Требуется авторизация' });

    // ---- Me ----
    if (p === '/api/me' && req.method === 'GET') {
      const me = auth.getUserById(u.id);
      return sendJson(res, 200, { user: me });
    }

    // ---- Friends ----
    if (p === '/api/friends' && req.method === 'GET') {
      const friends = api.getFriends(u.id);
      const reqs = api.getFriendRequests(u.id);
      const dms = api.myDmChannels(u.id);
      return sendJson(res, 200, { friends, requests: reqs, dms });
    }

    if (p === '/api/friends/search' && req.method === 'GET') {
      const q = url.searchParams.get('q') || '';
      return sendJson(res, 200, { users: api.searchUsers(q, u.id) });
    }

    if (p === '/api/friends/requests' && req.method === 'POST') {
      const body = await readBody(req);
      const target = auth.findUserByUsername(body.to) || (auth.validEmail(body.to) ? auth.findUserByEmail(body.to) : null);
      if (!target) return sendJson(res, 404, { error: 'Пользователь не найден' });
      const r = api.sendFriendRequest(u.id, target.id);
      if (r.error) return sendJson(res, 400, { error: r.error });
      return sendJson(res, 200, { ok: true, accepted: !!r.accepted });
    }

    const reqMatch = p.match(/^\/api\/friends\/requests\/(\d+)$/);
    if (reqMatch && req.method === 'POST') {
      const reqId = Number(reqMatch[1]);
      const body = await readBody(req);
      const reqRow = db.prepare('SELECT * FROM friend_requests WHERE id = ?').get(reqId);
      if (!reqRow || reqRow.to_user !== u.id) return sendJson(res, 404, { error: 'Запрос не найден' });
      if (body.action === 'accept') { api.acceptRequest(u.id, reqRow.from_user); }
      else if (body.action === 'decline') { api.declineRequest(u.id, reqRow.from_user); }
      else return sendJson(res, 400, { error: 'Неверное действие' });
      return sendJson(res, 200, { ok: true });
    }

    // ---- Direct messages ----
    if (p === '/api/dm/open' && req.method === 'POST') {
      const body = await readBody(req);
      const target = auth.findUserByUsername(body.to) || (auth.validEmail(body.to) ? auth.findUserByEmail(body.to) : null);
      if (!target) return sendJson(res, 404, { error: 'Пользователь не найден' });
      if (!api.areFriends(u.id, target.id)) return sendJson(res, 403, { error: 'Можно писать только друзьям' });
      const dm = api.getOrCreateDM(u.id, target.id);
      return sendJson(res, 200, { channelId: dm.id });
    }

    const dmMsgMatch = p.match(/^\/api\/dm\/(\d+)\/messages$/);
    if (dmMsgMatch && req.method === 'GET') {
      const chId = Number(dmMsgMatch[1]);
      if (!api.isDmMember(chId, u.id)) return sendJson(res, 403, { error: 'Нет доступа' });
      return sendJson(res, 200, { messages: api.getDmMessages(chId) });
    }
    if (dmMsgMatch && req.method === 'POST') {
      const chId = Number(dmMsgMatch[1]);
      if (!api.isDmMember(chId, u.id)) return sendJson(res, 403, { error: 'Нет доступа' });
      const body = await readBody(req);
      const content = (body.content || '').toString().trim();
      if (!content) return sendJson(res, 400, { error: 'Пустое сообщение' });
      const created = Date.now();
      const info = db.prepare('INSERT INTO dm_messages (channel_id, user_id, content, created_at) VALUES (?,?,?,?)')
        .run(chId, u.id, content, created);
      const msg = db.prepare(`
        SELECT m.id, m.content, m.created_at, m.user_id, u.username, u.avatar_color
        FROM dm_messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?
      `).get(Number(info.lastInsertRowid));
      socket.broadcastDm(chId, msg, u.id);
      return sendJson(res, 201, { message: msg });
    }

    // ---- Servers ----
    if (p === '/api/servers' && req.method === 'GET') {
      return sendJson(res, 200, { servers: api.getUserServers(u.id) });
    }

    if (p === '/api/servers' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.name || !body.name.trim()) return sendJson(res, 400, { error: 'Название сервера обязательно' });
      const now = Date.now();
      const info = db.prepare('INSERT INTO servers (name, owner_id, created_at) VALUES (?,?,?)').run(body.name.trim(), u.id, now);
      const serverId = Number(info.lastInsertRowid);
      db.prepare('INSERT INTO server_members (server_id, user_id, joined_at) VALUES (?,?,?)').run(serverId, u.id, now);
      db.prepare('INSERT INTO channels (server_id, name, kind, created_at) VALUES (?,?,?,?)').run(serverId, 'general', 'text', now);
      return sendJson(res, 201, { server: { id: serverId, name: body.name.trim(), owner_id: u.id } });
    }

    // ---- Channels ----
    const chanMatch = p.match(/^\/api\/servers\/(\d+)$/);
    if (chanMatch && req.method === 'GET') {
      const serverId = Number(chanMatch[1]);
      if (!api.isMember(serverId, u.id)) return sendJson(res, 403, { error: 'Нет доступа' });
      return sendJson(res, 200, { channels: api.getChannels(serverId) });
    }

    const chMatch = p.match(/^\/api\/servers\/(\d+)\/channels$/);
    if (chMatch && req.method === 'POST') {
      const serverId = Number(chMatch[1]);
      if (!api.isMember(serverId, u.id)) return sendJson(res, 403, { error: 'Нет доступа' });
      const body = await readBody(req);
      if (!body.name || !body.name.trim()) return sendJson(res, 400, { error: 'Имя канала обязательно' });
      const now = Date.now();
      const info = db.prepare('INSERT INTO channels (server_id, name, kind, created_at) VALUES (?,?,?,?)')
        .run(serverId, body.name.trim(), body.kind === 'voice' ? 'voice' : 'text', now);
      return sendJson(res, 201, { channel: { id: Number(info.lastInsertRowid), name: body.name.trim(), kind: body.kind === 'voice' ? 'voice' : 'text' } });
    }

    // ---- Members ----
    const memMatch = p.match(/^\/api\/servers\/(\d+)\/members$/);
    if (memMatch && req.method === 'GET') {
      const serverId = Number(memMatch[1]);
      if (!api.isMember(serverId, u.id)) return sendJson(res, 403, { error: 'Нет доступа' });
      const members = db.prepare(`
        SELECT u.id, u.username, u.avatar_color FROM server_members m JOIN users u ON u.id = m.user_id
        WHERE m.server_id = ? ORDER BY u.username
      `).all(serverId);
      return sendJson(res, 200, { members });
    }

    // ---- Messages ----
    const msgMatch = p.match(/^\/api\/channels\/(\d+)\/messages$/);
    if (msgMatch && req.method === 'GET') {
      const channelId = Number(msgMatch[1]);
      const before = url.searchParams.get('before') ? Number(url.searchParams.get('before')) : null;
      const rows = api.getMessages(channelId, before);
      return sendJson(res, 200, { messages: rows });
    }

    if (msgMatch && req.method === 'POST') {
      const channelId = Number(msgMatch[1]);
      const ch = db.prepare('SELECT kind, server_id FROM channels WHERE id = ?').get(channelId);
      if (!ch || ch.kind !== 'text') return sendJson(res, 400, { error: 'Канал не найден или не текстовый' });
      if (!api.isMember(ch.server_id, u.id)) return sendJson(res, 403, { error: 'Нет доступа' });
      const body = await readBody(req);
      const content = (body.content || '').toString().trim();
      if (!content) return sendJson(res, 400, { error: 'Пустое сообщение' });
      const created = Date.now();
      const info = db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?,?,?,?)')
        .run(channelId, u.id, content, created);
      const msg = db.prepare(`
        SELECT m.id, m.content, m.created_at, m.user_id, u.username, u.avatar_color
        FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?
      `).get(Number(info.lastInsertRowid));
      socket.broadcastChat(channelId, msg);
      return sendJson(res, 201, { message: msg });
    }

    return sendJson(res, 404, { error: 'Не найдено' });
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: 'Ошибка сервера' });
  }
});

// Seed a demo server + channels if empty
function seed() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM servers').get().c;
  if (count > 0) return;
  // demo users
  const alice = auth.findUserByUsername('demo');
  if (alice) return;
  const u1 = auth.createUser('demo', 'demo@example.com', 'demo1234');
  const u2 = auth.createUser('guest', 'guest@example.com', 'demo1234');
  auth.markEmailVerified(u1.id);
  auth.markEmailVerified(u2.id);
  const now = Date.now();
  const sInfo = db.prepare('INSERT INTO servers (name, owner_id, created_at) VALUES (?,?,?)').run('Демо-сервер', u1.id, now);
  const sId = Number(sInfo.lastInsertRowid);
  db.prepare('INSERT INTO server_members VALUES (?,?,?)').run(sId, u1.id, now);
  db.prepare('INSERT INTO server_members VALUES (?,?,?)').run(sId, u2.id, now);
  db.prepare('INSERT INTO channels (server_id,name,kind,created_at) VALUES (?,?,?,?)').run(sId, 'общий', 'text', now);
  db.prepare('INSERT INTO channels (server_id,name,kind,created_at) VALUES (?,?,?,?)').run(sId, 'голос', 'voice', now);
  console.log('Демо-данные созданы: demo / demo1234');
}

socket.init(server, sessions);
seed();

server.listen(PORT, HOST, () => {
  console.log(`NodeCord запущен: http://localhost:${PORT}`);
  console.log(`Для доступа с других устройств в локальной сети: http://<ваш-IP-адрес>:${PORT}`);
});