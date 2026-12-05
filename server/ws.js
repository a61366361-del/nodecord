const { WebSocketServer } = require('ws');
const db = require('./db');
const api = require('./api');

const clients = new Map(); // socket -> { userId, username, joinedVoice: Set<channelId> }

function send(ws, type, data) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type, ...data }));
  }
}

function broadcastVoice(channelId, type, data, excludeId) {
  for (const [ws, c] of clients) {
    if (c.joinedVoice.has(channelId) && c.userId !== excludeId) {
      send(ws, type, { channelId, ...data });
    }
  }
}

function broadcastChat(channelId, message) {
  const ch = db.prepare('SELECT kind, server_id FROM channels WHERE id = ?').get(channelId);
  if (!ch) return;
  for (const [ws, c] of clients) {
    if (c.userId === message.user_id) continue;
    if (!api.isMember(ch.server_id, c.userId)) continue;
    send(ws, 'chat', { channelId, message });
  }
}

function broadcastDm(channelId, message, senderId) {
  for (const [ws, c] of clients) {
    if (c.userId === senderId) continue;
    if (!api.isDmMember(channelId, c.userId)) continue;
    send(ws, 'dm', { channelId, message });
  }
}

function currentPresence() {
  const presence = [];
  for (const [, c] of clients) {
    for (const ch of c.joinedVoice) presence.push({ userId: c.userId, username: c.name, channelId: ch });
  }
  return presence;
}

function init(server, sessions) {
  const wss = new WebSocketServer({ server });

  wss.on('connection', (ws, req) => {
    let userId = null;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.type === 'auth') {
        const user = sessions.get(msg.token);
        if (!user) { send(ws, 'error', { message: 'Неверный токен' }); ws.close(); return; }
        userId = user.id;
        clients.set(ws, { userId, username: user.username, joinedVoice: new Set(), name: user.username });
        send(ws, 'ready', { userId, username: user.username, presence: currentPresence() });
        return;
      }

      if (userId == null) return;

      switch (msg.type) {
        case 'voice_join': {
          const c = clients.get(ws);
          c.joinedVoice.add(msg.channelId);
          broadcastVoice(msg.channelId, 'voice_joined', { userId, username: c.name });
          const members = presenceIn(msg.channelId).filter(x => x.userId !== userId);
          send(ws, 'voice_members', { channelId: msg.channelId, members });
        }
        break;

        case 'voice_leave': {
          const c = clients.get(ws);
          c.joinedVoice.delete(msg.channelId);
          broadcastVoice(msg.channelId, 'voice_left', { userId });
        }
        break;

        case 'voice_state': {
          const c = clients.get(ws);
          if (!c.joinedVoice.has(msg.channelId)) break;
          broadcastVoice(msg.channelId, 'voice_state', {
            userId,
            muted: !!msg.muted,
            deafened: !!msg.deafened
          }, userId);
        }
        break;

        case 'signal': {
          const { channelId, toUserId, signal } = msg;
          const c = clients.get(ws);
          if (toUserId == null) {
            broadcastVoice(channelId, 'signal', { fromUserId: userId, fromUsername: c.name, signal }, userId);
          } else {
            for (const [otherWs, oc] of clients) {
              if (oc.userId === toUserId && oc.joinedVoice.has(channelId)) {
                send(otherWs, 'signal', { channelId, fromUserId: userId, fromUsername: c.name, signal });
              }
            }
          }
        }
        break;

        default:
          break;
      }
    });

    ws.on('close', () => {
      if (userId == null) return;
      const c = clients.get(ws);
      if (c) {
        for (const ch of c.joinedVoice) {
          broadcastVoice(ch, 'voice_left', { userId }, userId);
        }
      }
      clients.delete(ws);
    });
  });

  const interval = setInterval(() => {
    for (const [ws] of clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  wss.on('close', () => clearInterval(interval));

  return wss;
}

function presenceIn(channelId) {
  const out = [];
  for (const [, c] of clients) {
    if (c.joinedVoice.has(channelId)) out.push({ userId: c.userId, username: c.name });
  }
  return out;
}

module.exports = { init, broadcastChat, broadcastDm };