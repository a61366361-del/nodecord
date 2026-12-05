const db = require('./db');

function publicUser(u) {
  return { id: u.id, username: u.username, avatar_color: u.avatar_color };
}

function getUserServers(userId) {
  return db.prepare(`
    SELECT s.id, s.name, s.owner_id
    FROM servers s
    JOIN server_members m ON m.server_id = s.id
    WHERE m.user_id = ?
    ORDER BY s.id
  `).all(userId).map(s => ({ ...s, owner: s.owner_id === userId }));
}

function isMember(serverId, userId) {
  return !!db.prepare('SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?').get(serverId, userId);
}

function getChannels(serverId) {
  return db.prepare('SELECT id, name, kind FROM channels WHERE server_id = ? ORDER BY id').all(serverId);
}

function getMessages(channelId, beforeId = null, limit = 50) {
  if (beforeId) {
    return db.prepare(`
      SELECT m.id, m.content, m.created_at, m.user_id, u.username, u.avatar_color
      FROM messages m JOIN users u ON u.id = m.user_id
      WHERE m.channel_id = ? AND m.id < ?
      ORDER BY m.id DESC LIMIT ?
    `).all(channelId, beforeId, limit);
  }
  return db.prepare(`
    SELECT m.id, m.content, m.created_at, m.user_id, u.username, u.avatar_color
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.channel_id = ?
    ORDER BY m.id DESC LIMIT ?
  `).all(channelId, limit);
}

/* ---------------- friends ---------------- */
function searchUsers(query, selfId, limit = 10) {
  if (!query || !query.trim()) return [];
  return db.prepare(`
    SELECT id, username, avatar_color FROM users
    WHERE lower(username) LIKE lower(?) AND id != ?
    ORDER BY username LIMIT ?
  `).all(`%${query.trim()}%`, selfId, limit);
}

function areFriends(a, b) {
  return !!db.prepare('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?').get(a, b)
      && !!db.prepare('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?').get(b, a);
}

function getFriendRequests(userId) {
  const incoming = db.prepare(`
    SELECT fr.id, fr.from_user, fr.created_at, u.username, u.avatar_color
    FROM friend_requests fr JOIN users u ON u.id = fr.from_user
    WHERE fr.to_user = ? AND fr.status = 'pending' ORDER BY fr.created_at DESC
  `).all(userId).map(r => ({ id: r.id, from: r.from_user, username: r.username, avatar_color: r.avatar_color, created_at: r.created_at, direction: 'incoming' }));
  const outgoing = db.prepare(`
    SELECT fr.id, fr.to_user, fr.created_at, u.username, u.avatar_color
    FROM friend_requests fr JOIN users u ON u.id = fr.to_user
    WHERE fr.from_user = ? AND fr.status = 'pending' ORDER BY fr.created_at DESC
  `).all(userId).map(r => ({ id: r.id, to: r.to_user, username: r.username, avatar_color: r.avatar_color, created_at: r.created_at, direction: 'outgoing' }));
  return { incoming, outgoing };
}

function getFriends(userId) {
  return db.prepare(`
    SELECT u.id, u.username, u.avatar_color, f.created_at
    FROM friends f JOIN users u ON u.id = f.friend_id
    WHERE f.user_id = ? ORDER BY u.username
  `).all(userId);
}

function pendingRequestExists(from, to) {
  return db.prepare('SELECT 1 FROM friend_requests WHERE from_user = ? AND to_user = ? AND status = "pending"')
    .get(from, to);
}

function sendFriendRequest(from, to) {
  if (from === to) return { error: 'Нельзя добавить самого себя' };
  if (areFriends(from, to)) return { error: 'Уже друзья' };
  if (pendingRequestExists(from, to)) return { error: 'Запрос уже отправлен' };
  const reverse = db.prepare('SELECT 1 FROM friend_requests WHERE from_user = ? AND to_user = ? AND status = "pending"').get(to, from);
  if (reverse) {
    // mutual — auto accept
    acceptRequest(to, from);
    return { ok: true, accepted: true };
  }
  const now = Date.now();
  db.prepare('INSERT INTO friend_requests (from_user, to_user, created_at, status) VALUES (?,?,?,"pending")').run(from, to, now);
  return { ok: true };
}

function acceptRequest(toUser, fromUser) {
  const now = Date.now();
  db.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, created_at) VALUES (?,?,?)').run(toUser, fromUser, now);
  db.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, created_at) VALUES (?,?,?)').run(fromUser, toUser, now);
  db.prepare('UPDATE friend_requests SET status = "accepted" WHERE from_user = ? AND to_user = ?').run(fromUser, toUser);
}

function declineRequest(toUser, fromUser) {
  db.prepare('UPDATE friend_requests SET status = "declined" WHERE from_user = ? AND to_user = ? AND status = "pending"').run(fromUser, toUser);
}

function getOrCreateDM(a, b) {
  // find existing
  const ch = db.prepare(`
    SELECT dmc.id, dmc.created_at FROM dm_channels dmc
    WHERE EXISTS (SELECT 1 FROM dm_members m WHERE m.channel_id = dmc.id AND m.user_id = ?)
      AND EXISTS (SELECT 1 FROM dm_members m WHERE m.channel_id = dmc.id AND m.user_id = ?)
      AND (SELECT COUNT(*) FROM dm_members m2 WHERE m2.channel_id = dmc.id) = 2
  `).get(a, b);
  if (ch) return { id: ch.id, existing: true };
  const now = Date.now();
  const info = db.prepare('INSERT INTO dm_channels (created_at) VALUES (?)').run(now);
  const id = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO dm_members (channel_id, user_id) VALUES (?,?)').run(id, a);
  db.prepare('INSERT INTO dm_members (channel_id, user_id) VALUES (?,?)').run(id, b);
  return { id, existing: false };
}

function myDmChannels(userId) {
  return db.prepare(`
    SELECT dmc.id,
      (SELECT u.username FROM dm_members m2 JOIN users u ON u.id = m2.user_id
        WHERE m2.channel_id = dmc.id AND m2.user_id != ?) AS other_username,
      (SELECT u.id FROM dm_members m2 JOIN users u ON u.id = m2.user_id
        WHERE m2.channel_id = dmc.id AND m2.user_id != ?) AS other_id,
      (SELECT u.avatar_color FROM dm_members m2 JOIN users u ON u.id = m2.user_id
        WHERE m2.channel_id = dmc.id AND m2.user_id != ?) AS other_color
    FROM dm_channels dmc
    JOIN dm_members m ON m.channel_id = dmc.id AND m.user_id = ?
    ORDER BY dmc.id
  `).all(userId, userId, userId, userId);
}

function getDmMessages(channelId, limit = 100) {
  return db.prepare(`
    SELECT m.id, m.content, m.created_at, m.user_id, u.username, u.avatar_color
    FROM dm_messages m JOIN users u ON u.id = m.user_id
    WHERE m.channel_id = ? ORDER BY m.id DESC LIMIT ?
  `).all(channelId, limit);
}

function isDmMember(channelId, userId) {
  return !!db.prepare('SELECT 1 FROM dm_members WHERE channel_id = ? AND user_id = ?').get(channelId, userId);
}

module.exports = {
  publicUser, getUserServers, isMember, getChannels, getMessages,
  searchUsers, areFriends, getFriendRequests, getFriends,
  pendingRequestExists, sendFriendRequest, acceptRequest, declineRequest,
  getOrCreateDM, myDmChannels, getDmMessages, isDmMember,
};