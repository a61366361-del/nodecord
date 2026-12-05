/* NodeCord client — Discord-like messenger with voice/video via WebRTC */

const $ = (sel) => document.querySelector(sel);
let state = {
  token: null,
  user: null,
  servers: [],
  currentServer: null,
  channels: [],
  currentChannel: null,
  members: [],
  presence: new Map(), // channelId -> [{userId,username}]
};
let socket = null;
let localStream = null;
let peerConnections = new Map(); // userId -> RTCPeerConnection
let myVoice = { channelId: null, muted: false, deafened: false };

/* ---------------- auth ---------------- */
const authScreen = $('#auth-screen');
let authMode = 'login';
$('#auth-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  authMode = btn.dataset.tab;
  document.querySelectorAll('#auth-tabs button').forEach(b => b.classList.toggle('active', b === btn));
  $('#auth-username').placeholder = authMode === 'login' ? 'Имя пользователя' : 'Имя пользователя';
  $('#auth-submit').textContent = authMode === 'login' ? 'Войти' : 'Зарегистрироваться';
  ['#auth-username', '#auth-password'].forEach(s => $(s).value = '');
  hideError();
});
$('#auth-submit').addEventListener('click', doAuth);
$('#auth-card').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth(); });

function hideError(){ $('#auth-error').classList.add('hidden'); $('#auth-error').textContent=''; }
function showError(m){ $('#auth-error').textContent = m; $('#auth-error').classList.remove('hidden'); }

async function doAuth(){
  const username = $('#auth-username').value.trim();
  const password = $('#auth-password').value;
  if (!username || !password) return showError('Заполните оба поля');
  const res = await fetch(`/api/${authMode}`, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username,password}) });
  const data = await res.json();
  if (!res.ok){ showError(data.error || 'Ошибка'); return; }
  state.token = data.token;
  state.user = data.user;
  localStorage.setItem('nodecord_token', state.token);
  authScreen.classList.add('hidden');
  $('#app').classList.remove('hidden');
  connectSocket();
  loadServers();
  renderUserChip();
}

/* ---------------- websocket ---------------- */
function connectSocket(){
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${proto}://${location.host}`);
  socket.onopen = () => socket.send(JSON.stringify({ type:'auth', token: state.token }));
  socket.onmessage = (ev) => handleWs(JSON.parse(ev.data));
  socket.onclose = () => { setTimeout(connectSocket, 2000); };
}

function handleWs(msg){
  switch(msg.type){
    case 'ready': break;
    case 'error': console.warn(msg.message); break;
    case 'chat':
      if (state.currentChannel && msg.channelId === state.currentChannel.id) {
        addMessage(msg.message);
      }
      break;
    case 'voice_joined':
      if (state.presence.has(msg.channelId)) {
        state.presence.get(msg.channelId).push({ userId: msg.userId, username: msg.username });
      }
      if (myVoice.channelId === msg.channelId) renderVoice();
      break;
    case 'voice_left':
      if (state.presence.has(msg.channelId)) {
        state.presence.get(msg.channelId) = state.presence.get(msg.channelId).filter(x => x.userId !== msg.userId);
      }
      if (myVoice.channelId === msg.channelId) { removePeer(msg.userId); renderVoice(); }
      break;
    case 'voice_members':
      state.presence.set(msg.channelId, msg.members);
      renderVoice();
      break;
    case 'signal':
      handleSignal(msg);
      break;
    default: break;
  }
}

/* ---------------- servers / channels ---------------- */
async function loadServers(){
  const res = await fetch('/api/servers', { headers:{ Authorization: state.token } });
  const data = await res.json();
  state.servers = data.servers || [];
  renderRail();
  if (state.servers.length) selectServer(state.servers[0].id, true);
  else renderEmpty();
}

function renderEmpty(){
  $('#rail').innerHTML = '<button class="btn add" title="Создать сервер" onclick="createServerPrompt()">+</button>';
  $('#server-header').textContent = 'Нет серверов';
  $('#channel-list').innerHTML = '<div class="empty-mid">Создайте сервер</div>';
  showEmptyMain('<div style="font-size:60px">🌐</div><div>Создайте свой первый сервер</div><button class="btn primary" onclick="createServerPrompt()">Создать сервер</button>');
}

function showEmptyMain(html){
  $('#empty-main-content').innerHTML = html || '<div style="font-size:48px">🌐</div><div>Нет каналов. Создайте канал.</div>';
  $('#text-view').classList.add('hidden');
  $('#voice-view').classList.add('hidden');
  $('#empty-main').classList.remove('hidden');
}

function renderRail(){
  let html = '<div class="sep"></div>';
  for (const s of state.servers){
    const active = state.currentServer && s.id === state.currentServer.id ? ' active' : '';
    html += `<button class="btn${active}" title="${esc(s.name)}" data-server="${s.id}" onclick="selectServer(${s.id})">${esc(initial(s.name))}</button>`;
  }
  html += '<div class="sep"></div><button class="btn add" title="Создать сервер" onclick="createServerPrompt()">+</button>';
  $('#rail').innerHTML = html;
}

function initial(name){ return (name || '?').trim().charAt(0).toUpperCase(); }

async function selectServer(id, silent){
  state.currentServer = state.servers.find(s => s.id === id) || null;
  if (!state.currentServer) return;
  renderRail();
  $('#server-header').textContent = state.currentServer.name;
  $('#server-header').title = state.currentServer.name;
  await loadChannels(id);
  if (id === $('#login-hint')) {}
}

async function loadChannels(serverId){
  const res = await fetch(`/api/servers/${serverId}`, { headers:{ Authorization: state.token } });
  const data = await res.json();
  state.channels = data.channels || [];
  renderChannelList();
  const first = state.channels.find(c => c.kind === 'text') || state.channels[0];
  if (first) selectChannel(first.id);
  else { state.currentChannel = null; showEmptyMain(); }
}

function renderChannelList(){
  const texts = state.channels.filter(c => c.kind === 'text');
  const voices = state.channels.filter(c => c.kind === 'voice');
  let html = '<div class="section">ТЕКСТОВЫЕ</div>';
  for (const c of texts) html += channelHtml(c);
  if (voices.length){ html += '<div class="section">ГОЛОСОВЫЕ</div>'; for (const c of voices) html += channelHtml(c); }
  html += '<div style="margin-top:10px"><button class="btn primary" style="width:100%" onclick="createChannelPrompt()">+ Канал</button></div>';
  $('#channel-list').innerHTML = html;
}

function channelHtml(c){
  const active = state.currentChannel && state.currentChannel.id === c.id ? ' active' : '';
  const glyph = c.kind === 'voice' ? '🔊' : '#';
  const online = myVoice.channelId === c.id ? ' (вы)' : '';
  const n = c.kind === 'voice' && state.presence.has(c.id) ? state.presence.get(c.id).length : 0;
  return `<div class="channel${active}" data-channel="${c.id}" onclick="selectChannel(${c.id})" title="${esc(c.name)}">
    <span class="glyph">${glyph}</span><span>${esc(c.name)}</span>${n ? `<span style="margin-left:auto;font-size:11px;color:var(--green)">${n}${online}</span>` : ''}
  </div>`;
}

async function selectChannel(id){
  const ch = state.channels.find(c => c.id === id);
  if (!ch) return;
  state.currentChannel = ch;
  renderChannelList();
  if (ch.kind === 'text'){
    showTextView();
    renderChatHeader(ch);
    loadMessages(ch.id);
    loadMembers();
  } else {
    showVoiceView();
    enterVoice(ch.id);
  }
}

function showTextView(){
  $('#text-view').classList.remove('hidden');
  $('#voice-view').classList.add('hidden');
  $('#empty-main').classList.add('hidden');
  if (myVoice.channelId) leaveVoice();
}
function showVoiceView(){
  $('#voice-view').classList.remove('hidden');
  $('#text-view').classList.add('hidden');
  $('#empty-main').classList.add('hidden');
}

function renderChatHeader(ch){
  $('#chat-header').innerHTML = `<span class="glyph" style="color:var(--text-dim)">#</span> ${esc(ch.name)}`;
}

/* ---------------- messages ---------------- */
async function loadMessages(channelId){
  const res = await fetch(`/api/channels/${channelId}/messages`, { headers:{ Authorization: state.token } });
  const data = await res.json();
  const list = data.messages || [];
  const box = $('#messages');
  box.innerHTML = '';
  list.slice().reverse().forEach(m => addMessage(m, false));
  box.scrollTop = box.scrollHeight;
}

function addMessage(m, scroll=true){
  const box = $('#messages');
  const div = document.createElement('div');
  div.className = 'msg';
  const time = new Date(m.created_at).toLocaleTimeString('ru-RU', { hour:'2-digit', minute:'2-digit' });
  div.innerHTML = `
    <div class="avatar" style="background:${m.avatar_color || '#5865f2'}">${esc((m.username||'?')[0].toUpperCase())}</div>
    <div style="flex:1">
      <div><span class="author">${esc(m.username)}</span><span class="time">${time}</span></div>
      <div class="content">${esc(m.content)}</div>
    </div>`;
  box.appendChild(div);
  if (scroll) box.scrollTop = box.scrollHeight;
}

$('#msg-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#msg-input');
  const content = input.value.trim();
  if (!content || !state.currentChannel) return;
  const res = await fetch(`/api/channels/${state.currentChannel.id}/messages`, {
    method:'POST', headers:{ Authorization: state.token, 'Content-Type':'application/json' }, body: JSON.stringify({ content })
  });
  if (res.ok){ const d = await res.json(); addMessage(d.message); }
  input.value = '';
});

/* ---------------- members ---------------- */
async function loadMembers(){
  if (!state.currentChannel) return;
  const serverId = state.currentServer.id;
  const res = await fetch(`/api/servers/${serverId}/members`, { headers:{ Authorization: state.token } });
  const data = await res.json();
  if (data.members) renderMembers(data.members);
}

function renderMembers(members){
  const online = state.presence.get(myVoice.channelId) || [];
  const onlineIds = new Set(online.map(x => x.userId));
  let html = '<h3>Участники</h3>';
  for (const m of members){
    const on = onlineIds.has(m.id) && myVoice.channelId;
    const dot = on ? 'background:var(--green)' : 'background:#3f4147';
    html += `<div class="member" title="${on ? 'В голосовом канале' : ''}"><div class="dot" style="${dot}"></div><div class="name">${esc(m.username)}</div></div>`;
  }
  $('#members').innerHTML = html;
}

/* ---------------- modal instead of prompt() ---------------- */
let modalAction = null;
function openModal(title, placeholder, action){
  $('#modal-title').textContent = title;
  $('#modal-input').value = '';
  $('#modal-input').placeholder = placeholder;
  $('#modal-error').classList.add('hidden');
  modalAction = action;
  $('#modal-backdrop').classList.remove('hidden');
  setTimeout(() => $('#modal-input').focus(), 50);
}
function closeModal(){ $('#modal-backdrop').classList.add('hidden'); modalAction = null; }
$('#modal-cancel').addEventListener('click', closeModal);
$('#modal-confirm').addEventListener('click', () => { if (modalAction) modalAction(); });
$('#modal-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && modalAction) modalAction(); });
$('#modal-backdrop').addEventListener('click', (e) => { if (e.target.id === 'modal-backdrop') closeModal(); });
function modalError(msg){ $('#modal-error').textContent = msg; $('#modal-error').classList.remove('hidden'); }

function createServerPrompt(){
  openModal('Создать сервер', 'Название сервера', async () => {
    const name = $('#modal-input').value.trim();
    if (!name) return modalError('Введите название');
    const res = await fetch('/api/servers', { method:'POST', headers:{ Authorization: state.token, 'Content-Type':'application/json' }, body: JSON.stringify({ name }) });
    if (res.ok){ closeModal(); await loadServers(); }
    else { const d = await res.json().catch(()=>({})); modalError(d.error || 'Ошибка'); }
  });
}
function createChannelPrompt(){
  openModal('Новый канал', '#имя — текстовый · 🔊имя — голосовой', async () => {
    const raw = $('#modal-input').value.trim();
    if (!raw) return modalError('Введите имя канала');
    const kind = raw.startsWith('🔊') ? 'voice' : 'text';
    const name = raw.replace(/^[#🔊\s]+/, '');
    if (!name) return modalError('Введите имя');
    const res = await fetch(`/api/servers/${state.currentServer.id}/channels`, { method:'POST', headers:{ Authorization: state.token, 'Content-Type':'application/json' }, body: JSON.stringify({ name, kind }) });
    if (res.ok){ closeModal(); await loadChannels(state.currentServer.id); }
    else { const d = await res.json().catch(()=>({})); modalError(d.error || 'Ошибка'); }
  });
}

/* ---------------- voice / webrtc ---------------- */
async function enterVoice(channelId){
  if (myVoice.channelId === channelId && localStream) return;
  if (myVoice.channelId) leaveVoice();
  myVoice = { channelId, muted:false, deafened:false };
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio:true, video:true });
  } catch(err){
    // Try audio only
    try { localStream = await navigator.mediaDevices.getUserMedia({ audio:true, video:false }); }
    catch {
      alert('Нет доступа к микрофону/камере');
      myVoice = { channelId:null, muted:false, deafened:false };
      renderChannelList();
      showTextView();
      return;
    }
  }
  socket.send(JSON.stringify({ type:'voice_join', channelId }));
  renderVoice();
  setupLocalTiles();
}

function leaveVoice(){
  if (!myVoice.channelId) return;
  const ch = myVoice.channelId;
  socket.send(JSON.stringify({ type:'voice_leave', channelId: ch }));
  myVoice = { channelId:null, muted:false, deafened:false };
  // close peers
  for (const peer of peerConnections.values()){ try{ peer.close(); }catch{} }
  peerConnections.clear();
  if (localStream){ localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  if (state.presence.has(ch)) state.presence.delete(ch);
  $('#voice-stage').innerHTML = '<div class="empty-mid">Вы вне голосового канала</div>';
  renderChannelList();
}

function setupLocalTiles(){
  const members = state.presence.get(myVoice.channelId) || [];
  renderVoice();
  // create peer connections to others
  for (const m of members){
    if (m.userId === state.user.id) continue;
    if (peerConnections.has(m.userId)) continue;
    createPeerTo(m.userId, false);
  }
  // announce presence list
}

function renderVoice(){
  const box = $('#voice-stage');
  const members = state.presence.get(myVoice.channelId) || [];
  box.innerHTML = `<h2>🔊 ${state.currentChannel ? esc(state.currentChannel.name) : ''}</h2><p>${members.length} участник(ов): ${members.map(m=>esc(m.username)).join(', ') || 'вы'}</p>`;
  renderVoiceControls();
  renderMembersCtx();
}

function renderVoiceControls(){
  $('#voice-controls').innerHTML = `
    <button class="v-btn ${myVoice.muted ? 'on' : ''}" id="btn-mute" title="Микрофон" onclick="toggleMute()">${myVoice.muted ? '🔇' : '🎤'}</button>
    <button class="v-btn on" id="btn-deafen" title="Видео" onclick="toggleVideo()">${myVoice.videoOn === false ? '🚫' : '📹'}</button>
    <button class="v-btn leave" title="Выйти" onclick="leaveVoice()">📞</button>`;
  myVoice.videoOn = myVoice.videoOn === undefined ? true : myVoice.videoOn;
}

function toggleMute(){
  myVoice.muted = !myVoice.muted;
  if (localStream) localStream.getAudioTracks().forEach(t => t.enabled = !myVoice.muted);
  socket.send(JSON.stringify({ type:'voice_state', channelId: myVoice.channelId, muted: myVoice.muted, deafened: false }));
  renderVoiceControls();
}
function toggleVideo(){
  myVoice.videoOn = !myVoice.videoOn;
  if (localStream) localStream.getVideoTracks().forEach(t => t.enabled = myVoice.videoOn);
  renderVoiceControls();
}

/* --- webrtc peer management --- */
function createPeerTo(userId, polite){
  const pc = new RTCPeerConnection({ iceServers: [{ urls:'stun:stun.l.google.com:19302' }] });
  peerConnections.set(userId, pc);
  if (localStream) localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
  pc.onicecandidate = (e) => {
    if (e.candidate) socket.send(JSON.stringify({ type:'signal', channelId: myVoice.channelId, toUserId: userId, signal:{ type:'ice', candidate:e.candidate } }));
  };
  pc.ontrack = (e) => addRemoteVideo(userId, e.streams[0] || e.stream);
  if (!polite) {
    pc.createOffer().then(o => pc.setLocalDescription(o)).then(() => {
      socket.send(JSON.stringify({ type:'signal', channelId: myVoice.channelId, toUserId: userId, signal:{ type:'offer', sdp: pc.localDescription } }));
    });
  }
  return pc;
}

function addRemoteVideo(userId, stream){
  const grid = $('#camera-grid');
  let tile = document.querySelector(`.video-tile[data-user="${userId}"]`);
  if (!tile){
    tile = document.createElement('div');
    tile.className = 'video-tile';
    tile.dataset.user = userId;
    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    const name = document.createElement('div');
    name.className = 'name';
    tile.appendChild(video); tile.appendChild(name);
    grid.appendChild(tile);
  }
  const video = tile.querySelector('video');
  video.srcObject = stream;
  const member = (state.presence.get(myVoice.channelId)||[]).find(m=>m.userId===userId);
  tile.querySelector('.name').textContent = member ? member.username : 'Пользователь';
}

function removePeer(userId){
  const pc = peerConnections.get(userId);
  if (pc){ try{ pc.close(); }catch{} peerConnections.delete(userId); }
  const tile = document.querySelector(`.video-tile[data-user="${userId}"]`);
  if (tile) tile.remove();
  // re-render camera grid area
}

function handleSignal(msg){
  const channelId = msg.channelId;
  if (myVoice.channelId !== channelId) return; // not in this channel
  const fromId = msg.fromUserId;
  let pc = peerConnections.get(fromId);
  const s = msg.signal;
  if (s.type === 'offer'){
    if (!pc) pc = createPeerTo(fromId, true);
    pc.setRemoteDescription(new RTCSessionDescription(s.sdp))
      .then(() => pc.createAnswer())
      .then(ans => pc.setLocalDescription(ans))
      .then(() => socket.send(JSON.stringify({ type:'signal', channelId, toUserId: fromId, signal:{ type:'answer', sdp: pc.localDescription } })));
  } else if (s.type === 'answer'){
    if (pc) pc.setRemoteDescription(new RTCSessionDescription(s.sdp));
  } else if (s.type === 'ice'){
    if (pc) pc.addIceCandidate(new RTCIceCandidate(s.candidate)).catch(()=>{});
  }
}

/* ---------------- utils ---------------- */
function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function renderUserChip(){
  const color = state.user.avatar_color || '#5865f2';
  $('#user-chip').innerHTML = `<div class="avatar" style="background:${color}">${esc(state.user.username[0].toUpperCase())}</div><div>${esc(state.user.username)}</div>`;
}

/* ---------------- init ---------------- */
(async function init(){
  const token = localStorage.getItem('nodecord_token');
  if (!token) return;
  try {
    const res = await fetch('/api/me', { headers:{ Authorization: token } });
    if (!res.ok) return;
    const data = await res.json();
    if (!data.user) return;
    state.token = token;
    state.user = data.user;
    authScreen.classList.add('hidden');
    $('#app').classList.remove('hidden');
    connectSocket();
    loadServers();
    renderUserChip();
  } catch {}
})();