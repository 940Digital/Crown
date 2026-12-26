import { ROLES, CARDS, CARD_KEYS, MODES, DEFAULT_MODE, inMode, cardText, roleInfo } from './cards.js';

// ---------------------------------------------------------------- utils
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SEAT_COLORS = ['#e2b04f', '#e0707f', '#57bdb0', '#a891ea', '#7cbf5a', '#e58f4a', '#5aa8e0', '#d77fd0'];
const pc = (i) => SEAT_COLORS[i % SEAT_COLORS.length];
const TYPE_LABEL = { attack: 'Attack', skill: 'Skill', defense: 'Defense', harm: 'Harm', role: 'Role', crown: 'Crown' };

const GLYPH = {
  crown: '<path d="M8 34 L10 15 L18 25 L24 11 L30 25 L38 15 L40 34 Z"/><path d="M8 39 H40"/>',
  attack: '<path d="M24 4 L27.5 30 H20.5 Z"/><path d="M14 30 H34"/><path d="M24 30 V40"/><circle cx="24" cy="43" r="2.5"/>',
  skill: '<path d="M24 6 L28 20 L42 24 L28 28 L24 42 L20 28 L6 24 L20 20 Z"/>',
  defense: '<path d="M24 6 L38 11 V24 C38 33 31 39 24 42 C17 39 10 33 10 24 V11 Z"/><path d="M24 12 V36"/>',
  harm: '<path d="M24 6 C24 6 12 21 12 29 A12 12 0 0 0 36 29 C36 21 24 6 24 6 Z"/><path d="M19 25 L29 35 M29 25 L19 35"/>',
  King: '<path d="M8 34 L10 15 L18 25 L24 11 L30 25 L38 15 L40 34 Z"/><path d="M8 39 H40"/>',
  Assassin: '<path d="M24 5 L28 28 H20 Z"/><path d="M15 28 H33"/><path d="M24 28 V39"/><circle cx="24" cy="42" r="2.5"/>',
  Rebel: '<path d="M14 42 V7"/><path d="M14 9 H36 L31 16 L36 23 H14"/>',
  Knight: '<path d="M14 40 V22 C14 13 19 8 24 8 C29 8 34 13 34 22 V40 Z"/><path d="M14 24 H34"/><path d="M24 24 V34"/>',
  Spymaster: '<path d="M5 24 C12 14 36 14 43 24 C36 34 12 34 5 24 Z"/><circle cx="24" cy="24" r="5"/>',
  Fraud: '<path d="M7 16 C16 11 32 11 41 16 C41 30 33 37 24 37 C15 37 7 30 7 16 Z"/><path d="M14 21 C16 19 19 19 21 21 M27 21 C29 19 32 19 34 21"/><path d="M19 29 C22 31 26 31 29 29"/>',
  Jester: '<path d="M8 37 L13 15 L24 29 L35 15 L40 37 Z"/><circle cx="13" cy="11" r="3"/><circle cx="35" cy="11" r="3"/><path d="M8 41 H40"/>',
  Diplomat: '<circle cx="24" cy="21" r="10"/><path d="M18 30 L14 42 L20 39 L24 43 M30 30 L34 42 L28 39 L24 43"/><path d="M20 21 H28"/>',
};
const glyph = (k, cls = '') => `<svg class="${cls}" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${GLYPH[k] || GLYPH.skill}</svg>`;

const cardName = (k) => (k === 'crown' ? 'Crown' : CARDS[k] ? CARDS[k].name : k);
const cardType = (k) => (k === 'crown' ? 'crown' : CARDS[k] ? CARDS[k].type : 'skill');
const fmtTime = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

// ---------------------------------------------------------------- state
const ui = {
  code: null, ws: null, connected: false, seat: null, token: null, room: null, view: null,
  log: [], chat: [], notes: [], rulebook: null, offset: 0,
  sel: null, form: {}, err: null, pick: new Set(),
  tab: 'log', logFilter: 'all', chatTo: [], chatView: 'all', unread: {},
  modal: null, editingRules: false, shellBuilt: false, retry: 0,
  mtab: null, seenPrompt: null, handScroll: 0, panelScroll: 0, // phone layout: open pane, last prompt seen in the Hand pane, scroll positions
};
const now = () => Date.now() + ui.offset;
const me = () => (ui.view && ui.seat != null ? ui.view.players[ui.seat] : null);
const tableSize = () => Math.min(8, Math.max(4, Number(ui.room?.settings?.seats) || 4));
const nameOf = (i) => (ui.view ? ui.view.players[i]?.name : ui.room?.seats[i]?.name) || `Seat ${i + 1}`;
// Vercel only serves the page and can't hold WebSockets, so live play always connects to the Cloudflare game server.
const GAME_SERVER = 'crown-game.boss-fleet-cloudflare.workers.dev';
const socketHost = () => (['localhost', '127.0.0.1'].includes(location.hostname) || location.hostname.endsWith('.workers.dev') ? location.host : GAME_SERVER);
const tokenKey = (code) => `crown:token:${code}`;
const gameMode = () => (ui.view && ui.view.mode) || (ui.room && ui.room.settings && ui.room.settings.mode) || DEFAULT_MODE;
const pausedAt = () => (ui.room && ui.room.pausedAt) ?? null;
const isMarket = () => gameMode() === 'market';
const hostKeyKey = (code) => `crown:host:${code}`;
const myHostKey = () => { try { return localStorage.getItem(hostKeyKey(ui.code)); } catch { return null; } };

// ---------------------------------------------------------------- formatting
function fmt(text) {
  return esc(text)
    .replace(/\[\[p:(\d+)\]\]/g, (_, i) => `<span class="tok-p" style="--pc:${pc(+i)}">${esc(nameOf(+i))}</span>`)
    .replace(/\[\[c:(\w+)\]\]/g, (_, k) => `<span class="tok-c t-${cardType(k)}" title="${esc(cardText(k))}">${esc(cardName(k))}</span>`)
    .replace(/\[\[r:(\w+)\]\]/g, (_, r) => `<span class="tok-r" title="${esc(roleInfo(r, gameMode())?.text || '')}">${esc(r)}</span>`);
}

const ICON = {
  link: '<path d="M10 14a4 4 0 0 0 6 .5l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5"/><path d="M14 10a4 4 0 0 0-6-.5l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5"/>',
  table: '<ellipse cx="12" cy="12" rx="9" ry="6"/><path d="M3 12v2c0 3.3 4 6 9 6s9-2.7 9-6v-2"/>',
  hand: '<rect x="8" y="4" width="9" height="14" rx="1.5" transform="rotate(10 12 11)"/><path d="M7.5 6.5 5 7.3a1.5 1.5 0 0 0-1 1.9l3 9.3"/>',
  chat: '<path d="M4 5h16v11H10l-4 4v-4H4z"/>',
  log: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
};
const icon = (k) => `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;

function cardHTML(key, { id, sel, dim, mark, hint, big, button = true, extra = '' } = {}) {
  const def = CARDS[key];
  const type = def.type;
  const tag = button ? 'button' : 'div';
  return `<${tag} class="card t-${type}${big ? ' big' : ''}${sel ? ' sel' : ''}${dim ? ' dim' : ''}${mark ? ' mark' : ''}" ${id ? `data-card="${id}"` : ''} ${button ? 'type="button"' : ''} aria-label="${esc(def.name)} (${TYPE_LABEL[type]} card): ${esc(cardText(key))}" ${extra}>
    <div class="band">${TYPE_LABEL[type].toUpperCase()}</div>
    <div class="nm">${esc(def.name).replace('Counterattack', 'Counter&shy;attack')}</div>
    <div class="sig">${glyph(type)}</div>
    <div class="tx">${esc(cardText(key))}</div>
    <div class="hint">${esc(hint || '')}</div>
  </${tag}>`;
}

function roleCardHTML(role, { big = true, state = '' } = {}) {
  if (!role) return `<div class="card big facedown" aria-label="Face-down role card">${glyph('crown')}</div>`;
  const info = roleInfo(role, gameMode());
  return `<div class="card t-role${big ? ' big' : ''}" aria-label="Role card: ${esc(role)}. ${esc(info.text)}">
    <div class="band">ROLE${state ? ' / ' + esc(state) : ''}</div>
    <div class="nm">${esc(role)}</div>
    <div class="sig">${glyph(role)}</div>
    <div class="tx">${esc(info.text)}</div>
    <div class="hint">${info.kind === 'static' ? 'Static ability' : info.kind === 'active' ? 'Active, once per turn' : ''}</div>
  </div>`;
}

function md(src) {
  const lines = src.split('\n');
  let out = ''; let list = null;
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\*(.+?)\*/g, '<em>$1</em>');
  const close = () => { if (list) { out += `</${list}>`; list = null; } };
  for (const raw of lines) {
    const l = raw.trimEnd();
    let m;
    if (!l.trim()) { close(); continue; }
    if ((m = l.match(/^(#{1,3})\s+(.*)$/))) { close(); const h = m[1].length; out += `<h${h}>${inline(m[2])}</h${h}>`; continue; }
    if ((m = l.match(/^\s*[-*]\s+(.*)$/))) { if (list !== 'ul') { close(); out += '<ul>'; list = 'ul'; } out += `<li>${inline(m[1])}</li>`; continue; }
    if ((m = l.match(/^\s*\d+\.\s+(.*)$/))) { if (list !== 'ol') { close(); out += '<ol>'; list = 'ol'; } out += `<li>${inline(m[1])}</li>`; continue; }
    close(); out += `<p>${inline(l)}</p>`;
  }
  close();
  return out;
}

function toast(msg, kind = 'error') {
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'info' ? ' info' : '');
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

// ---------------------------------------------------------------- networking
function send(msg) { if (ui.ws && ui.ws.readyState === 1) ui.ws.send(JSON.stringify(msg)); else toast('Not connected yet. Reconnecting...'); }

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${socketHost()}/api/rooms/${ui.code}/ws`);
  ui.ws = ws;
  ws.onopen = () => {
    ui.connected = true; ui.retry = 0;
    // The seat token lives in this tab's URL (#seat=...), so several tabs never fight over one seat.
    send({ t: 'hello', token: ui.token, hostKey: myHostKey() });
    renderTop();
  };
  ws.onclose = () => {
    ui.connected = false; renderTop();
    ui.retry = Math.min(ui.retry + 1, 6);
    setTimeout(connect, 600 * ui.retry);
  };
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data));
}

function onMessage(m) {
  switch (m.t) {
    case 'hello':
      if (ui.token && !m.token) {
        // our seat no longer exists (removed or new room); forget it
        try { if (localStorage.getItem(tokenKey(ui.code)) === ui.token) localStorage.removeItem(tokenKey(ui.code)); } catch { /* */ }
        history.replaceState(null, '', location.pathname);
      }
      ui.seat = m.seat; ui.token = m.token; ui.isHost = !!m.host;
      ui.log = []; ui.chat = []; ui.unread = {}; ui.chatTo = []; ui.chatView = 'all'; clearLogDom();
      break;
    case 'joined':
      ui.seat = m.seat; ui.token = m.token;
      try { localStorage.setItem(tokenKey(ui.code), m.token); } catch { /* */ }
      history.replaceState(null, '', `${location.pathname}#seat=${m.token}`);
      break;
    case 'reset':
      ui.log = []; ui.chat = []; ui.unread = {}; ui.chatTo = []; ui.chatView = 'all'; ui.sel = null; ui.form = {}; clearLogDom();
      break;
    case 'state': {
      const prevPrompt = ui.view && ui.view.prompts[0] && ui.view.prompts[0].id;
      const prevPhase = ui.room && ui.room.phase;
      ui.room = m.room; ui.view = m.view; ui.seat = m.seat; ui.isHost = !!m.host;
      if (m.now) ui.offset = m.now - Date.now();
      if (m.log.length) ui.log.push(...m.log);
      if (m.chat.length) {
        ui.chat.push(...m.chat);
        for (const c of m.chat) if (c.from !== ui.seat && !(chatOpen() && chatVisible(c))) ui.unread[chatKey(c.rec)] = (ui.unread[chatKey(c.rec)] || 0) + 1;
      }
      const newPrompt = ui.view && ui.view.prompts[0] && ui.view.prompts[0].id;
      if (newPrompt !== prevPrompt) { ui.err = null; ui.pick = new Set(); if (ui.view?.prompts[0]?.type !== 'turn') ui.form = {}; }
      if (prevPhase !== ui.room.phase) ui.shellBuilt = false;
      // keep selection only if the card is still in hand
      if (ui.sel && ui.sel.card && !(ui.view && ui.view.hand.some((c) => c.id === ui.sel.card))) { ui.sel = null; ui.form = {}; }
      render(m.log, m.chat);
      break;
    }
    case 'notes': ui.notes = m.notes; renderTop(); if (ui.modal === 'notes') renderModal(); break;
    case 'rulebook': ui.rulebook = m.rulebook; if (ui.modal === 'rules' && !ui.editingRules) renderModal(); break;
    case 'error': ui.err = m.msg; toast(m.msg); renderPanel(); break;
  }
}

function respond(resp) {
  const pr = ui.view && ui.view.prompts[0];
  if (!pr) return toast('Nothing to answer right now.');
  ui.err = null;
  send({ t: 'respond', id: pr.id, resp });
}
const myTurnPrompt = () => ui.view && ui.view.prompts.find((p) => p.type === 'turn');
const myOtherPrompt = () => ui.view && ui.view.prompts.find((p) => p.type !== 'turn');
function act(a) {
  const pr = myTurnPrompt();
  if (!pr) return toast('It is not your move right now.');
  ui.err = null;
  send({ t: 'respond', id: pr.id, resp: a });
  ui.sel = null; ui.form = {}; ui.pick = new Set();
}
function answer(resp) {
  const pr = myOtherPrompt();
  if (!pr) return toast('That decision has closed.');
  ui.err = null;
  send({ t: 'respond', id: pr.id, resp });
}

// ---------------------------------------------------------------- routing / boot
function boot() {
  const m = location.pathname.match(/^\/r\/([A-Za-z]{4,6})\/?$/);
  if (!m) return renderHome();
  ui.code = m[1].toUpperCase();
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('seat')) ui.token = hash.get('seat');
  $('#app').innerHTML = `<header class="top" id="top"></header><main id="main"><div class="boot">Connecting to room ${esc(ui.code)}</div></main>`;
  renderTop();
  connect();
  setInterval(tickTimers, 500);
}

function renderHome() {
  $('#app').innerHTML = `
  <main class="home">
    <div class="crest">${glyph('crown')}</div>
    <h1>CROWN</h1>
    <p class="tag">Hidden roles. Sworn alliances. Inevitable betrayal.</p>
    <div class="home-actions">
      <button class="btn primary" id="create" type="button">Create a room</button>
      <form class="field" id="joinform">
        <input class="input" id="joincode" placeholder="Room code" maxlength="6" aria-label="Room code" autocomplete="off">
        <button class="btn" type="submit">Join room</button>
      </form>
      <button class="btn ghost" id="openrules" type="button">Read the rules</button>
    </div>
    <div class="rules-teaser">
      <div class="teaser"><h3>EVERY ATTACK IS A GUESS</h3><p>Name a player's secret role. Guess right and they fall.</p></div>
      <div class="teaser"><h3>KILL THE KING</h3><p>Take the Crown from the King's killer, then play it once the role deck is empty.</p></div>
      <div class="teaser"><h3>BEWARE OF GIFTS</h3><p>Anyone can offer you cards, but you only see them once you accept.</p></div>
    </div>
  </main>`;
  $('#create').onclick = async () => {
    const r = await fetch('/api/rooms', { method: 'POST' }).then((x) => x.json());
    if (!r.code) return toast(r.error || 'Could not create a room.');
    try { localStorage.setItem(hostKeyKey(r.code), r.hostKey); } catch { /* */ }
    location.href = `/r/${r.code}`;
  };
  $('#joinform').onsubmit = (e) => { e.preventDefault(); const c = $('#joincode').value.trim().toUpperCase(); if (c) location.href = `/r/${c}`; };
  $('#openrules').onclick = async () => {
    const r = await fetch('/api/meta').then((x) => x.json());
    ui.rulebook = r.rulebook; ui.notes = r.notes; openModal('rules');
  };
}

// ---------------------------------------------------------------- top bar
function renderTop() {
  const el = $('#top');
  if (!el) return;
  const seatName = ui.seat != null && ui.room ? ui.room.seats[ui.seat]?.name : null;
  let stored = null;
  try { stored = localStorage.getItem(tokenKey(ui.code)); } catch { /* */ }
  const rejoin = ui.seat == null && stored && ui.connected ? '<button class="btn sm primary" id="rejoin" type="button">Rejoin my seat</button>' : '';
  el.innerHTML = `
    <a class="wordmark" href="/">${glyph('crown')}CROWN</a>
    <span class="roomcode">ROOM <b>${esc(ui.code)}</b></span>
    <button class="btn sm ghost" id="copylink" type="button" aria-label="Copy invite link"><span class="wide">Copy invite link</span>${icon('link')}</button>
    <span class="spacer"></span>
    ${rejoin}
    ${ui.isHost && ui.room && ui.room.phase === 'playing' && ui.view && !ui.view.over ? `<button class="btn sm ${pausedAt() ? 'primary' : ''}" id="btn-pause" type="button">${pausedAt() ? 'Resume' : 'Pause'}</button>` : ''}
    ${seatName ? `<span class="conn who"><span class="wide">Playing as </span><b style="color:${pc(ui.seat)}">${esc(seatName)}</b></span>` : `<span class="conn">${ui.room && ui.room.phase !== 'lobby' ? 'Spectating' : ''}</span>`}
    <span class="conn"><span class="dot ${ui.connected ? 'on' : ''}"></span><span class="${ui.connected ? 'wide' : ''}">${ui.connected ? 'Connected' : 'Reconnecting'}</span></span>
    <button class="btn sm" id="btn-rules" type="button"><span class="wide">Rulebook</span><span class="narrow">Rules</span></button>
    <button class="btn sm" id="btn-notes" type="button"><span class="wide">Notepad${ui.notes.length ? ` (${ui.notes.length})` : ''}</span><span class="narrow">Notes</span></button>`;
  $('#copylink').onclick = () => { navigator.clipboard?.writeText(`${location.origin}/r/${ui.code}`); toast('Invite link copied.', 'info'); };
  $('#btn-rules').onclick = () => openModal('rules');
  $('#btn-notes').onclick = () => openModal('notes');
  const pb = $('#btn-pause');
  if (pb) pb.onclick = () => send({ t: 'pause', on: !pausedAt() });
  const rj = $('#rejoin');
  if (rj) rj.onclick = () => { ui.token = stored; history.replaceState(null, '', `${location.pathname}#seat=${stored}`); send({ t: 'hello', token: stored, hostKey: myHostKey() }); };
}

// ---------------------------------------------------------------- main render
function render(newLog = [], newChat = []) {
  renderTop();
  if (!ui.room) return;
  if (ui.room.phase === 'lobby') { renderLobby(); return; }
  const fresh = !ui.shellBuilt;
  if (fresh) buildGameShell(); // the shell already draws the whole log and chat
  renderPause();
  renderTable();
  renderMine();
  renderPanel();
  if (!fresh) { appendLog(newLog); appendChat(newChat); }
  renderTabs();
}

function renderPause() {
  $('#pausebox').innerHTML = pausedAt() ? `<div class="paused" role="status"><b>GAME PAUSED</b><span>All timers are stopped. ${ui.isHost ? 'Press Resume when everyone is back.' : 'The host will resume the game.'}</span></div>` : '';
}

// ---------------------------------------------------------------- lobby
function renderLobby() {
  ui.shellBuilt = false;
  ui.mtab = null; delete document.body.dataset.mtab;
  const r = ui.room;
  const mine = ui.seat != null;
  const host = !!ui.isHost;
  const N = tableSize();
  const roleNote = N > 4 ? ` With ${N} players, ${N === 8 ? "every role but the King has two copies" : "some roles (never the King) have a second copy"}.` : '';
  const seats = Array.from({ length: N }, (_, i) => i).map((i) => {
    const s = r.seats[i];
    if (!s) return `<div class="seatrow empty" style="--pc:var(--line)">Seat ${i + 1}: open</div>`;
    return `<div class="seatrow" style="--pc:${pc(i)}"><span class="dot ${s.connected ? 'on' : ''}" title="${s.connected ? 'Connected' : 'Not connected'}"></span><span class="nm" style="color:${pc(i)}">${esc(s.name)}</span>${s.host ? '<span class="pill">Host</span>' : ''}${i === ui.seat ? '<span class="pill">You</span>' : ''}${host && !s.host ? `<button class="btn sm ghost" data-kick="${i}" type="button">Remove</button>` : ''}</div>`;
  }).join('');
  const chat = (ui.chat || []).slice(-30).map((c) => `<div class="msg"><span class="from" style="--pc:${pc(c.from)}">${esc(nameOf(c.from))}</span>${esc(c.text)}</div>`).join('');
  $('#main').innerHTML = `
  <div class="lobby">
    <section class="box">
      <h2>THE TABLE</h2>
      <div class="help">Room code</div>
      <div class="bigcode">${esc(r.code)}</div>
      ${r.spectators ? `<div class="help" style="font-size:14px">${r.spectators} watching</div>` : ''}
      <div class="seatlist">${seats}</div>
      ${mine ? `<div class="row"><button class="btn" id="leave" type="button">Leave seat</button></div>` : `
        <form class="field" id="seatform">
          <input class="input" id="seatname" placeholder="Your name" maxlength="20" aria-label="Your name" autocomplete="off" style="flex:1">
          <button class="btn primary" type="submit" ${r.seats.length >= N ? 'disabled' : ''}>Take a seat</button>
        </form>`}
      ${host ? `
        <div class="divider" style="margin:16px 0"></div>
        <h2>HOST SETTINGS</h2>
        <div class="row"><span class="lbl">Game mode</span>${Object.entries(MODES).map(([k, m]) => `<button type="button" class="btn sm ${(r.settings.mode || DEFAULT_MODE) === k ? 'sel' : ''}" data-mode="${k}">${esc(m.name)}</button>`).join('')}</div>
        <p class="help" style="margin:4px 0 10px">${esc(MODES[r.settings.mode || DEFAULT_MODE].text)}</p>
        <div class="row"><span class="lbl">Seats</span>${[4, 5, 6, 7, 8].map((n) => `<button type="button" class="btn sm ${N === n ? 'sel' : ''}" data-seats="${n}" ${n < r.seats.length ? 'disabled' : ''} aria-label="${n} seats">${n}</button>`).join('')}</div>
        <p class="help" style="margin:4px 0 10px">${N} players.${esc(roleNote)}</p>
        <div class="settings">
          <label>Response window (seconds)<input class="input" id="set-resp" type="number" min="15" max="600" value="${r.settings.responseSec}"></label>
          <label>Turn timer (seconds)<input class="input" id="set-turn" type="number" min="30" max="1800" value="${r.settings.turnSec}"></label>
        </div>
        <div class="row"><button class="btn sm" id="saveset" type="button">Save settings</button>
        <button class="btn primary" id="start" type="button" ${r.seats.length === N ? '' : 'disabled'}>Start the game (${r.seats.length}/${N})</button></div>` : `<p class="help">Game mode: <b>${esc(MODES[r.settings.mode || DEFAULT_MODE].name)}</b>. ${esc(MODES[r.settings.mode || DEFAULT_MODE].text)}</p><p class="help"><b>${N} seats.</b>${esc(roleNote)}</p><p class="help">Response window ${r.settings.responseSec}s, turn timer ${r.settings.turnSec}s. ${r.seats.length === N ? 'Waiting for the host to start.' : `Waiting for ${N - r.seats.length} more player${N - r.seats.length === 1 ? '' : 's'}.`}</p>`}
    </section>
    <section class="box" style="display:grid;gap:14px;align-content:start">
      <div>
        <h2>HOW TO JOIN</h2>
        <p class="help">CROWN is for <b>4 to 8 players</b>; the host sets the number of seats. Each player (or each Grok bot on its own computer) opens the invite link, types a name and presses <b>Take a seat</b>. Your seat is saved in this tab's link, so refreshing keeps it. If you open the room in a new tab, use <b>Rejoin my seat</b> at the top.</p>
        <p class="help">Everything you can do appears as a labeled button in the panel under your hand. Decisions aimed at you (blocks, alliance offers, Forged Will) close after the response window and count as a pass.</p>
      </div>
      <div class="row"><button class="btn" id="lob-rules" type="button">Open the rulebook</button><button class="btn" id="lob-notes" type="button">Open the notepad</button></div>
      <div>
        <h2>TABLE TALK</h2>
        <div class="chatlist" style="max-height:220px;padding:0">${chat || '<span class="help" style="font-size:14px">No messages yet.</span>'}</div>
        ${mine ? `<form class="field" id="lobbychat" style="margin-top:8px"><input class="input" id="lobbymsg" placeholder="Say something" maxlength="400" style="flex:1" aria-label="Lobby message"><button class="btn" type="submit">Send</button></form>` : ''}
      </div>
    </section>
  </div>`;
  $('#lob-rules').onclick = () => openModal('rules');
  $('#lob-notes').onclick = () => openModal('notes');
  const sf = $('#seatform');
  if (sf) sf.onsubmit = (e) => { e.preventDefault(); send({ t: 'join', name: $('#seatname').value }); };
  const lv = $('#leave');
  if (lv) lv.onclick = () => send({ t: 'leave' });
  document.querySelectorAll('[data-kick]').forEach((b) => { b.onclick = () => send({ t: 'kick', seat: +b.dataset.kick }); });
  const ss = $('#saveset');
  if (ss) ss.onclick = () => { send({ t: 'settings', responseSec: +$('#set-resp').value, turnSec: +$('#set-turn').value }); toast('Settings saved.', 'info'); };
  document.querySelectorAll('[data-mode]').forEach((b) => { b.onclick = () => send({ t: 'settings', mode: b.dataset.mode }); });
  document.querySelectorAll('[data-seats]').forEach((b) => { b.onclick = () => send({ t: 'settings', seats: +b.dataset.seats }); });
  const st = $('#start');
  if (st) st.onclick = () => send({ t: 'start' });
  const lc = $('#lobbychat');
  if (lc) lc.onsubmit = (e) => { e.preventDefault(); const v = $('#lobbymsg').value.trim(); if (v) { send({ t: 'chat', text: v, channel: 'all' }); $('#lobbymsg').value = ''; } };
}

// ---------------------------------------------------------------- game shell
function buildGameShell() {
  ui.shellBuilt = true;
  $('#main').innerHTML = `
  <div id="pausebox"></div>
  <div class="game">
    <div class="table-wrap">
      <div id="overbox"></div>
      <section class="felt" id="felt" aria-label="The table"></section>
      <section class="mine" id="mine" aria-label="Your area"></section>
    </div>
    <aside class="side" aria-label="Log and chat">
      <div class="tabs" id="tabs"></div>
      <div id="tab-log" class="logwrap">
        <div class="filters" id="filters"></div>
        <div class="log" id="log" aria-live="polite"></div>
      </div>
      <div id="tab-chat" class="chatbox" hidden>
        <div class="threads" id="threads" aria-label="Conversations"></div>
        <div class="chatlist" id="chatlist"></div>
        <form class="chatform" id="chatform">
          <div class="row" id="chanrow"></div>
          <div class="row"><input class="input" id="chatmsg" placeholder="Message the table" maxlength="400" aria-label="Chat message" autocomplete="off"><button class="btn" type="submit">Send</button></div>
        </form>
      </div>
      <div class="sidefoot"><button class="btn sm" id="side-rules" type="button">Rulebook</button><button class="btn sm" id="side-notes" type="button">Notepad</button></div>
    </aside>
  </div>
  <nav class="mtabs" id="mtabs" aria-label="Game sections">${MTABS.map(([k, l]) => `<button type="button" data-mtab="${k}">${icon(k)}<span>${l}</span><span class="badge" hidden></span></button>`).join('')}</nav>`;
  $('#mtabs').querySelectorAll('button').forEach((b) => { b.onclick = () => setMtab(b.dataset.mtab); });
  ui.mtab = myPrompt() ? 'hand' : 'table';
  document.body.dataset.mtab = ui.mtab;
  $('#side-rules').onclick = () => openModal('rules');
  $('#side-notes').onclick = () => openModal('notes');
  $('#chatform').onsubmit = (e) => {
    e.preventDefault();
    const v = $('#chatmsg').value.trim();
    if (!v) return;
    send({ t: 'chat', text: v, channel: 'all', to: ui.chatTo.length ? ui.chatTo : undefined });
    $('#chatmsg').value = '';
  };
  clearLogDom();
  appendLog(ui.log, true);
  redrawChat();
}

// Phones show one pane at a time, picked from the bar at the bottom. Wider screens ignore all of this.
const MTABS = [['table', 'Table'], ['hand', 'Hand'], ['chat', 'Chat'], ['log', 'Log']];
const phone = window.matchMedia('(max-width: 760px)');
const myPrompt = () => (ui.view && ui.seat != null && !ui.view.over && ui.view.prompts[0]) || null;
const chatOpen = () => ui.tab === 'chat' && (!phone.matches || ui.mtab === 'chat');
function setMtab(tab) {
  ui.mtab = tab;
  document.body.dataset.mtab = tab;
  if (tab === 'chat' || tab === 'log') selectTab(tab); else renderMtabs();
  window.scrollTo(0, 0);
}
// A new decision never switches panes, so it can't interrupt typing. It marks the Hand button instead.
function renderMtabs() {
  const pr = myPrompt();
  if (pr && ui.mtab === 'hand' && phone.matches) ui.seenPrompt = pr.id;
  $('#mtabs').querySelectorAll('button').forEach((b) => {
    const t = b.dataset.mtab; const on = t === ui.mtab;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    const n = t === 'chat' ? unreadTotal() : 0; const move = t === 'hand' && !on && !!pr;
    const badge = b.querySelector('.badge');
    badge.hidden = !n && !move;
    badge.textContent = move ? 'Your move' : n > 99 ? '99+' : n || '';
    badge.classList.toggle('new', move && pr.id !== ui.seenPrompt);
  });
}
function selectTab(tab) {
  ui.tab = tab;
  if (ui.mtab === 'chat' || ui.mtab === 'log') { ui.mtab = tab; document.body.dataset.mtab = tab; } // still right after a rotation
  if (tab === 'chat') markRead();
  renderTabs();
  const box = $(tab === 'chat' ? '#chatlist' : '#log');
  box.scrollTop = box.scrollHeight;
}

function renderTabs() {
  $('#tabs').innerHTML = `<button type="button" class="${ui.tab === 'log' ? 'on' : ''}" data-tab="log">Log</button><button type="button" class="${ui.tab === 'chat' ? 'on' : ''}" data-tab="chat">Chat${unreadTotal() ? `<span class="badge">${unreadTotal()}</span>` : ''}</button>`;
  $('#tabs').querySelectorAll('button').forEach((b) => { b.onclick = () => selectTab(b.dataset.tab); });
  $('#tab-log').hidden = ui.tab !== 'log';
  $('#tab-chat').hidden = ui.tab !== 'chat';
  const F = [['all', 'All'], ['private', 'Only me'], ['combat', 'Combat'], ['alliance', isMarket() ? 'Gifts' : 'Alliances'], ['crown', 'Crown & roles']];
  $('#filters').innerHTML = F.map(([k, l]) => `<button type="button" class="${ui.logFilter === k ? 'on' : ''}" data-f="${k}">${l}</button>`).join('');
  $('#filters').querySelectorAll('button').forEach((b) => { b.onclick = () => { ui.logFilter = b.dataset.f; clearLogDom(); appendLog(ui.log, true); renderTabs(); }; });
  renderChatControls();
  renderMtabs();
}

// ---------------------------------------------------------------- log + chat
function clearLogDom() { const l = $('#log'); if (l) l.innerHTML = ''; }
function logPass(e) {
  const f = ui.logFilter;
  if (f === 'all') return true;
  if (e.kind === 'turn') return true;
  if (f === 'private') return e.vis != null;
  if (f === 'combat') return ['attack', 'miss', 'death', 'block'].includes(e.kind);
  if (f === 'alliance') return e.kind === 'alliance' || e.kind === 'gift';
  if (f === 'crown') return ['crown', 'reveal', 'death', 'win'].includes(e.kind);
  return true;
}
function appendLog(entries, full = false) {
  const el = $('#log');
  if (!el) return;
  const atBottom = full || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  const frag = document.createDocumentFragment();
  for (const e of entries) {
    if (!logPass(e)) continue;
    const d = document.createElement('div');
    if (e.kind === 'turn') {
      d.className = 'turnhead';
      d.style.setProperty('--pc', pc(e.tp));
      d.innerHTML = fmt(e.text);
    } else {
      const priv = e.vis != null;
      d.className = `e k-${e.kind}${priv ? ' priv' : ''}`;
      const t = new Date(e.at);
      const tag = priv ? 'Only you' : { attack: 'Attack', miss: 'Miss', death: 'Death', block: 'Block', alliance: 'Alliance', gift: 'Gift', skill: 'Skill', ability: 'Ability', harm: 'Harm', crown: 'Crown', reveal: 'Reveal', win: 'Game over' }[e.kind] || '';
      d.innerHTML = `<span class="when">${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}</span>${tag ? `<span class="tag">${tag}</span>` : ''}${fmt(e.text)}`;
    }
    frag.appendChild(d);
  }
  el.appendChild(frag);
  if (atBottom) {
    el.scrollTop = el.scrollHeight;
    // layout may not be final on a fresh build; pin to the newest entry again once it is
    requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
    setTimeout(() => { el.scrollTop = el.scrollHeight; }, 150);
  }
}
// Chat threads: the whole table, or a private set of seats (rec always includes the sender).
const chatKey = (rec) => (rec ? rec.join(',') : 'table');
const seatCount = () => (ui.view ? ui.view.players.length : 4);
function toKey() {
  if (!ui.chatTo.length || ui.chatTo.length >= seatCount() - 1) return 'table';
  return [ui.seat, ...ui.chatTo].sort((a, b) => a - b).join(',');
}
const chatLabel = (rec) => (rec ? rec.filter((x) => x !== ui.seat).map(nameOf).join(' + ') : 'Table');
const chatVisible = (c) => ui.chatView === 'all' || chatKey(c.rec) === ui.chatView;
const unreadTotal = () => Object.values(ui.unread).reduce((a, b) => a + b, 0);
function markRead() {
  if (ui.chatView === 'all') ui.unread = {};
  else delete ui.unread[ui.chatView];
}
function chatThreads() {
  const m = new Map([['table', null]]);
  for (const c of ui.chat) if (c.rec) m.set(chatKey(c.rec), c.rec);
  const k = toKey();
  if (k !== 'table' && !m.has(k)) m.set(k, k.split(',').map(Number));
  return m;
}
function openThread(key, rec) {
  ui.chatView = key;
  if (key !== 'all') ui.chatTo = rec ? rec.filter((x) => x !== ui.seat) : [];
  markRead();
  redrawChat();
  renderTabs();
}
function renderChatControls() {
  if (!$('#threads')) return;
  const th = chatThreads();
  const badge = (k) => (k === 'all' ? unreadTotal() : ui.unread[k] || 0);
  const tb = (k, label) => `<button type="button" class="btn sm ${ui.chatView === k ? 'sel' : ''}" data-th="${k}">${esc(label)}${badge(k) ? `<span class="badge">${badge(k)}</span>` : ''}</button>`;
  $('#threads').innerHTML = `<span class="lbl">Show</span>${tb('all', 'Everything')}${[...th].map(([k, rec]) => tb(k, chatLabel(rec))).join('')}`;
  $('#threads').querySelectorAll('button').forEach((b) => { b.onclick = () => openThread(b.dataset.th, th.get(b.dataset.th)); });
  if (ui.seat == null) { $('#chanrow').innerHTML = ''; return; }
  const others = (ui.view ? ui.view.players.map((_, i) => i) : []).filter((i) => i !== ui.seat);
  const allies = !isMarket() && me() ? me().allies : [];
  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  $('#chanrow').innerHTML = `<span class="lbl">To</span><button type="button" class="btn sm ${toKey() === 'table' ? 'sel' : ''}" data-to="table">Whole table</button>`
    + others.map((i) => `<button type="button" class="btn sm ${ui.chatTo.includes(i) && toKey() !== 'table' ? 'sel' : ''}" data-to="${i}" aria-pressed="${ui.chatTo.includes(i)}" style="--pc:${pc(i)}"><span class="dot"></span>${esc(nameOf(i))}</button>`).join('')
    + (allies.length ? `<button type="button" class="btn sm ${allies.length && sameSet(ui.chatTo, allies) ? 'sel' : ''}" data-to="allies">My allies</button>` : '');
  $('#chanrow').querySelectorAll('button').forEach((b) => {
    b.onclick = () => {
      const t = b.dataset.to;
      if (t === 'table') ui.chatTo = [];
      else if (t === 'allies') ui.chatTo = [...allies];
      else {
        const i = Number(t);
        if (toKey() === 'table') ui.chatTo = [];
        ui.chatTo = ui.chatTo.includes(i) ? ui.chatTo.filter((x) => x !== i) : [...ui.chatTo, i];
      }
      if (ui.chatView !== 'all') { ui.chatView = toKey(); markRead(); redrawChat(); }
      renderTabs();
    };
  });
  const k = toKey();
  $('#chatmsg').placeholder = k === 'table' ? 'Message the whole table' : `Private to ${chatLabel(k.split(',').map(Number))}`;
  $('#chatform').classList.toggle('private', k !== 'table');
}
function redrawChat() {
  const el = $('#chatlist');
  if (!el) return;
  el.innerHTML = '';
  appendChat(ui.chat);
  if (!el.children.length) el.innerHTML = `<span class="help" style="font-size:13px">${ui.chatView === 'all' || ui.chatView === 'table' ? 'No messages yet.' : `Nothing here yet. Only you and ${esc(chatLabel(ui.chatView.split(',').map(Number)))} can see this conversation.`}</span>`;
}
function appendChat(entries) {
  const el = $('#chatlist');
  if (!el) return;
  const shown = entries.filter(chatVisible);
  if (shown.length && el.querySelector('.help')) el.innerHTML = '';
  for (const c of shown) {
    const d = document.createElement('div');
    d.className = 'msg' + (c.rec ? ' ally' : '');
    const tag = c.rec && ui.chatView === 'all' ? `<button type="button" class="pill" data-open="${chatKey(c.rec)}" style="margin-right:6px">With ${esc(chatLabel(c.rec))}</button>` : '';
    d.innerHTML = `${tag}<span class="from" style="--pc:${pc(c.from)}">${esc(nameOf(c.from))}</span>${esc(c.text)}`;
    const op = d.querySelector('[data-open]');
    if (op) op.onclick = () => openThread(chatKey(c.rec), c.rec);
    el.appendChild(d);
  }
  el.scrollTop = el.scrollHeight;
}

// ---------------------------------------------------------------- table
const WAIT_LABEL = { giftOffer: 'is deciding whether to accept a gift', tax: 'is choosing a card to give (Tax)', turn: 'is taking their turn', block: 'is deciding whether to block', guess: 'is naming a role', offer: 'is considering an alliance', forgedWill: 'Forged Will window', discard: 'is discarding down to their limit', reverse: 'is choosing whether to enter Reverse Form', foresight: 'is taking a card with Foresight', warHorn: 'is deciding whether to join the War Horn', assassin: 'is choosing an Assassin target' };

function seatHTML(i, pos) {
  const v = ui.view;
  const p = v.players[i];
  const active = v.turn && v.turn.player === i && !v.over;
  const chips = [];
  if (p.out) chips.push('<span class="chip bad">Out of the game</span>');
  if (p.crown) chips.push('<span class="chip gold">Holds the Crown</span>');
  if (ui.seat != null && p.allies.includes(ui.seat)) chips.push('<span class="chip ally">Your ally</span>');
  for (const a of p.forcedBy) if (a.with !== ui.seat) chips.push(`<span class="chip ally">Allied with ${esc(nameOf(a.with))}</span>`);
  for (const a of p.forcedBy) if (a.forcedBy != null && a.forcedBy !== i) chips.push(`<span class="chip">Forced by ${esc(nameOf(a.forcedBy))}</span>`);
  if (p.banished) chips.push('<span class="chip bad">Banished next turn</span>');
  if (active && v.turn.reverse) chips.push('<span class="chip know">Reverse Form</span>');
  if (p.fraudCopy) chips.push(`<span class="chip know">Copying ${esc(p.fraudCopy)}</span>`);
  for (const d of p.dodging) chips.push(`<span class="chip ok">Dodging ${esc(nameOf(d))}</span>`);
  if (p.deaths) chips.push(`<span class="chip">Died ${p.deaths}x</span>`);
  if (p.known) chips.push(`<span class="chip know" title="Only you know this">You know: ${esc(p.known)}</span>`);
  const waits = v.waiting.filter((w) => w.player === i);
  const status = waits.length ? waits.map((w) => `${w.type === 'forgedWill' ? 'Forged Will window' : WAIT_LABEL[w.type] || 'deciding'} <span data-deadline="${w.deadline}"></span>`).join(' / ') : '';
  const role = p.role;
  const mini = role
    ? `<div class="minirole shown" title="${esc(roleInfo(role, gameMode()).text)}">${glyph(role)}${esc(role)}</div>`
    : `<div class="minirole hidden ${p.known ? 'known' : ''}" title="Hidden role">${glyph('crown')}HIDDEN</div>`;
  const backs = Array.from({ length: Math.min(p.handCount, 7) }, () => '<span class="cardback"></span>').join('');
  const overHand = v.over && p.hand ? `<div class="chips">${p.hand.map((k) => `<span class="tok-c t-${cardType(k)}">${esc(cardName(k))}</span>`).join(' ')}</div>` : '';
  return `<div class="seat ${pos}${active ? ' active' : ''}${p.out ? ' out' : ''}" style="--pc:${pc(i)}" aria-label="${esc(p.name)}">
    <div class="seat-head"><span class="pname">${esc(p.name)}</span><span class="dot ${ui.room.seats[i]?.connected ? 'on' : ''}" title="${ui.room.seats[i]?.connected ? 'Connected' : 'Not connected'}"></span>${active ? '<span class="turnflag">Their turn</span>' : ''}</div>
    <div class="seat-body">${mini}<div><div class="backs">${backs}</div><div class="handcount">${p.handCount} card${p.handCount === 1 ? '' : 's'} in hand</div></div></div>
    <div class="chips">${chips.join('')}</div>
    ${overHand}
    <div class="seat-status">${status}</div>
  </div>`;
}

function renderTable() {
  const v = ui.view;
  const n = v.players.length;
  const base = ui.seat != null ? ui.seat : 0;
  const order = Array.from({ length: n - 1 }, (_, k) => (base + k + 1) % n);
  const big = n > 4;
  // 4 players sit around the table; bigger tables show everyone in a strip, in turn order from you.
  const seatsHtml = big
    ? `<div class="ring" aria-label="Players in turn order"><div class="ring-h">Turn order from ${ui.seat != null ? 'you' : esc(nameOf(base))}, left to right</div>${order.map((i) => seatHTML(i, '')).join('')}</div>`
    : order.map((i, k) => seatHTML(i, ['s-left', 's-top', 's-right'][k])).join('');
  $('#felt').classList.toggle('big', big);
  const tp = v.turn ? v.turn.player : null;
  const crownOut = !v.crown.center;
  const p0 = me();
  const fallen = v.decks.deadRoles.length ? `<span>Fallen:</span>${v.decks.deadRoles.map((d) => `<span class="chip" title="Turn ${d.turn}">${esc(d.role)} (${esc(nameOf(d.player))})</span>`).join('')}` : '<span>No one has fallen yet.</span>';
  const topDiscard = v.decks.discard.length ? v.decks.discard[v.decks.discard.length - 1] : null;
  const waits = v.waiting.filter((w) => w.type !== 'turn');
  $('#felt').innerHTML = `
    <div class="banner">
      <div class="t">TURN ${v.turn ? v.turn.n : ''}</div>
      <div class="who" style="color:${pc(tp)}">${v.over ? 'Game over' : tp === ui.seat ? 'Your turn' : `${esc(nameOf(tp))}'s turn`}</div>
      <div class="help" style="font-size:13px;margin-top:4px">${v.crown.kingDead ? 'The King is dead.' : 'The King lives, hidden.'} Role deck: ${v.decks.role}.${isMarket() ? ' Black Market.' : ''}</div>
    </div>
    ${seatsHtml}
    <div class="wait">
      <div class="t">WAITING ON</div>
      ${v.over ? '<div>Nobody. The game is over.</div>' : waits.length ? waits.map((w) => `<div><b style="color:${pc(w.player)}">${esc(nameOf(w.player))}</b> ${WAIT_LABEL[w.type] || 'deciding'} <span data-deadline="${w.deadline}"></span></div>`).join('') : `<div><b style="color:${pc(tp)}">${esc(nameOf(tp))}</b> is taking their turn <span data-deadline="${(v.waiting.find((w) => w.type === 'turn') || {}).deadline || ''}"></span></div>`}
    </div>
    <div class="center">
      <div class="pile"><span class="lbl">THE CROWN</span><div class="crowncard ${crownOut ? 'taken' : ''}" title="${esc(CARDS.crown.text)}">${glyph('crown')}</div><span>${crownOut ? (p0 && p0.crown ? 'In <b>your</b> hand' : 'Taken. Hidden in a hand.') : 'In the center'}</span></div>
      <div class="pile"><span class="lbl">ACTION DECK</span><div class="stack ${v.decks.action ? 'back' : 'empty'}">${v.decks.action || 'Empty'}</div><span>${v.decks.action} cards</span></div>
      <div class="pile"><span class="lbl">DISCARD</span>${topDiscard ? `<button class="btn ghost" id="viewdiscard" type="button" style="padding:0;border:0" aria-label="View the discard pile">${cardHTML(topDiscard, { button: false })}</button>` : '<div class="stack empty">Empty</div>'}<span>${v.decks.discard.length} cards${v.decks.discard.length ? ' (click to view)' : ''}</span></div>
      <div class="pile"><span class="lbl">ROLE DECK</span><div class="stack ${v.decks.role ? 'roleback' : 'empty'}">${v.decks.role || 'Empty'}</div><span>${v.decks.role ? 'Roles, face down' : 'Crown can be played'}</span></div>
      <div class="fallen">${fallen}</div>
    </div>`;
  const vd = $('#viewdiscard');
  if (vd) { vd.onclick = () => openModal('discard'); vd.querySelector('.card').style.transform = 'scale(.62)'; vd.querySelector('.card').style.margin = '-35px -24px'; }
  // game over box
  if (v.over) {
    const w = v.winner;
    $('#overbox').innerHTML = `<div class="over"><h2>${w.players.length ? w.players.map((i) => esc(nameOf(i))).join(', ') + ' wins' : 'No winner'}</h2><p>${fmt(w.reason)}</p>${ui.isHost ? '<button class="btn primary" id="newgame" type="button">Back to the lobby for a new game</button>' : '<p class="help">The host can start a new game.</p>'}</div>`;
    const ng = $('#newgame');
    if (ng) ng.onclick = () => send({ t: 'newGame' });
  } else $('#overbox').innerHTML = '';
  tickTimers();
}

// ---------------------------------------------------------------- my area
function renderMine() {
  const v = ui.view;
  const el = $('#mine');
  if (ui.seat == null) {
    el.innerHTML = `<div style="grid-column:1/-1;display:grid;gap:10px">${seatHTML(0, '')}<div class="help">You are watching as a spectator. Hands and hidden roles are not shown to you.</div></div>`;
    el.style.setProperty('--pc', 'var(--line)');
    tickTimers();
    return;
  }
  const p = me();
  const active = v.turn && v.turn.player === ui.seat && !v.over;
  el.style.setProperty('--pc', pc(ui.seat));
  el.classList.toggle('active', !!active);
  const pr = myOtherPrompt();
  const picking = pr && pr.type === 'discard';
  const giving = ui.sel && (ui.sel.give || ui.sel.allyGive);
  const forcing = ui.sel && ui.sel.card && v.hand.find((c) => c.id === ui.sel.card)?.key === 'forcedFavor' && ui.form.mode === 'force';
  const hand = v.hand.map((c) => {
    const hint = v.legal ? v.legal.hints[c.id] : '';
    let sel = ui.sel && ui.sel.card === c.id;
    let mark = false; let dim = false;
    if (picking) { mark = ui.pick.has(c.id); dim = !pr.options.includes(c.id); sel = false; }
    if (giving) { mark = ui.pick.has(c.id); dim = CARDS[c.key].type === 'harm'; }
    if (forcing && c.id !== ui.sel.card) { mark = (ui.form.give || []).includes(c.id); }
    if (v.legal && v.legal.frenzy.length && !v.legal.frenzy.includes(c.id) && active) dim = true;
    return cardHTML(c.key, { id: c.id, sel, mark, dim, hint: v.legal && v.legal.frenzy.includes(c.id) ? 'Frenzy: must be played' : hint });
  }).join('');
  const oldHand = $('#hand');
  if (oldHand) { ui.handScroll = oldHand.scrollLeft; savePanelScroll(); }
  const roleState = p.out ? 'Out' : p.revealed ? 'Revealed' : 'Hidden';
  el.innerHTML = `
    <div class="myrole">
      ${roleCardHTML(p.role, { state: roleState })}
      <div class="state">${p.out ? 'You are out of the game.' : p.revealed ? 'Everyone can see your role.' : 'Only you can see your role.'}</div>
      ${p.crown ? '<span class="chip gold">You hold the Crown</span>' : ''}
    </div>
    <div class="handzone">
      <div class="handhead">
        <span class="ttl">YOUR HAND</span>${p.role ? `
        <span class="narrow">${esc(p.role)}${p.revealed ? ' (revealed)' : ''}</span>` : ''}
        <span class="meta">${v.hand.length} card${v.hand.length === 1 ? '' : 's'}, hand limit ${v.myLimit}${p.allies.length ? `, allied with ${p.allies.map((a) => `<b style="color:${pc(a)}">${esc(nameOf(a))}</b>`).join(', ')}` : ''}</span>
      </div>
      <div class="hand" id="hand">${hand || '<span class="emptyhand">Your hand is empty.</span>'}</div>
      <div id="panel"></div>
    </div>`;
  if (phone.matches) $('#hand').scrollLeft = ui.handScroll; // redrawing must not lose the player's place
  $('#hand').querySelectorAll('[data-card]').forEach((b) => { b.onclick = () => onCardClick(b.dataset.card); });
}

function onCardClick(id) {
  const v = ui.view;
  const pr = myOtherPrompt();
  if (pr && pr.type === 'discard') {
    if (!pr.options.includes(id)) return toast('That card cannot be discarded here.');
    if (ui.pick.has(id)) ui.pick.delete(id); else if (ui.pick.size < pr.count) ui.pick.add(id); else toast(`Pick exactly ${pr.count}.`, 'info');
    renderMine(); renderPanel(); return;
  }
  if (ui.sel && (ui.sel.give || ui.sel.allyGive)) {
    const key = v.hand.find((c) => c.id === id).key;
    if (CARDS[key].type === 'harm') return toast('Harm cards cannot be traded.');
    if (ui.pick.has(id)) ui.pick.delete(id); else ui.pick.add(id);
    renderMine(); renderPanel(); return;
  }
  if (ui.sel && ui.sel.card && ui.form.mode === 'force' && v.hand.find((c) => c.id === ui.sel.card)?.key === 'forcedFavor' && id !== ui.sel.card) {
    const g = ui.form.give || [];
    const need = Math.min(2, v.hand.length - 1);
    ui.form.give = g.includes(id) ? g.filter((x) => x !== id) : g.length < need ? [...g, id] : g;
    renderMine(); renderPanel(); return;
  }
  if (!myTurnPrompt()) { ui.sel = ui.sel && ui.sel.card === id ? null : { card: id, view: true }; ui.form = {}; renderMine(); renderPanel(); return; }
  if (ui.sel && ui.sel.card === id) { ui.sel = null; ui.form = {}; } else { ui.sel = { card: id }; ui.form = {}; }
  ui.err = null;
  renderMine(); renderPanel();
}

// ---------------------------------------------------------------- panel
function timerHTML(deadline) { return deadline ? `<span class="timer" data-deadline="${deadline}"></span>` : ''; }
function tickTimers() {
  document.querySelectorAll('[data-deadline]').forEach((el) => {
    const d = +el.dataset.deadline;
    if (!d) { el.textContent = ''; return; }
    const left = d - (pausedAt() ?? now()); // the clock stands still during a pause
    el.textContent = fmtTime(left);
    el.classList.toggle('low', left < 20000);
  });
}

function playerButtons(name, filter, { multi = false } = {}) {
  const v = ui.view;
  return v.players.filter((p) => filter(p.i)).map((p) => {
    const on = multi ? (ui.form[name] || []).includes(p.i) : ui.form[name] === p.i;
    return `<button type="button" class="btn sm pbtn ${on ? 'sel' : ''}" style="--pc:${pc(p.i)}" data-set="${name}" data-val="${p.i}">${esc(p.name)}${p.i === ui.seat ? ' (you)' : ''}${p.role && p.i !== ui.seat ? ` (${esc(p.role)})` : p.known ? ` (you know: ${esc(p.known)})` : ''}</button>`;
  }).join('') || '<span class="sub">No valid players.</span>';
}
const reversed = () => !!(ui.view.turn && ui.view.turn.reverse && ui.view.turn.player === ui.seat);
const isAlly = (i) => me() && me().allies.includes(i);
const alive = (i) => !ui.view.players[i].out;
const enemy = (i) => i !== ui.seat && alive(i) && !isAlly(i);

function bindPanel(el) {
  el.querySelectorAll('[data-set]').forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.set; const val = b.dataset.val;
      ui.form[k] = /^-?\d+$/.test(val) ? +val : val;
      ui.err = null; if (k === 'mode') renderMine(); renderPanel();
    };
  });
}

// On phones a long panel (naming a card, Ravage) scrolls by itself; keep its place while choices are made.
function savePanelScroll() { const box = $('#panel .panel'); if (box) ui.panelScroll = box.scrollTop; }
function renderPanel() {
  const key = ui.lastPanelKey;
  savePanelScroll();
  drawPanel();
  if (ui.lastPanelKey !== key) ui.panelScroll = 0;
  const box = $('#panel .panel');
  if (box) box.scrollTop = ui.panelScroll;
}
function drawPanel() {
  const el = $('#panel');
  if (!el || !ui.view) return;
  const v = ui.view;
  const p = me();
  if (!p || v.over) { el.innerHTML = ''; return; }
  if (pausedAt()) {
    ui.lastPanelKey = null;
    el.innerHTML = `<div class="panel"><h3>The game is paused</h3><p class="sub">${v.prompts.length ? 'Your decision is waiting for you, with the time you had left.' : 'You can still chat and read the log.'}</p></div>`;
    return;
  }
  const pr = myOtherPrompt();
  const errHtml = ui.err ? `<div class="err">${esc(ui.err)}</div>` : '';
  const tpr = myTurnPrompt();
  // Bring the panel on screen whenever a new decision or selection appears.
  const key = `${pr ? pr.id : ''}|${tpr ? 'turn' : ''}|${JSON.stringify(ui.sel)}`;
  if (key !== ui.lastPanelKey) {
    ui.lastPanelKey = key;
    if (pr || tpr) requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }
  if (pr) { el.innerHTML = promptPanel(pr, errHtml); el.firstElementChild.classList.add('prompt'); wirePrompt(el, pr); tickTimers(); return; }
  if (tpr) { el.innerHTML = turnPanel(tpr, errHtml); wireTurn(el); bindPanel(el); tickTimers(); return; }
  // not my move
  if (v.legal && v.legal.canAllyGive) {
    if (ui.sel && ui.sel.allyGive) {
      el.innerHTML = `<div class="panel"><h3>Give cards to your ally ${esc(nameOf(v.turn.player))}</h3><p class="sub">Click cards in your hand to select them (harm cards cannot be traded). Selected: ${ui.pick.size}.</p>${errHtml}<div class="row"><button class="btn primary" id="doallygive" type="button" ${ui.pick.size ? '' : 'disabled'}>Give ${ui.pick.size} card${ui.pick.size === 1 ? '' : 's'}</button><button class="btn" id="cancel" type="button">Cancel</button></div></div>`;
      $('#doallygive').onclick = () => { send({ t: 'allyGive', cards: [...ui.pick] }); ui.sel = null; ui.pick = new Set(); };
      $('#cancel').onclick = () => { ui.sel = null; ui.pick = new Set(); renderMine(); renderPanel(); };
      return;
    }
    el.innerHTML = `<div class="panel"><h3>Your ally ${esc(nameOf(v.turn.player))} is taking their turn</h3><p class="sub">You can hand them cards while they decide their next move.</p><div class="row"><button class="btn" id="allygive" type="button">Give cards to ${esc(nameOf(v.turn.player))}</button></div></div>`;
    $('#allygive').onclick = () => { ui.sel = { allyGive: true }; ui.pick = new Set(); renderMine(); renderPanel(); };
    return;
  }
  const sel = ui.sel && ui.sel.card && v.hand.find((c) => c.id === ui.sel.card);
  const tp = v.turn ? v.turn.player : null;
  el.innerHTML = `<div class="panel"><h3>${p.out ? 'You are out of the game' : `Waiting for ${esc(nameOf(tp))}`}</h3><p class="sub">${sel ? `${esc(CARDS[sel.key].name)}: ${esc(CARDS[sel.key].text)}` : 'Decisions aimed at you will appear here with a timer. Click any card to read it.'}</p></div>`;
}

// ---- prompts aimed at me
function promptPanel(pr, errHtml) {
  const v = ui.view;
  const from = pr.from != null ? `<b style="color:${pc(pr.from)}">${esc(nameOf(pr.from))}</b>` : '';
  switch (pr.type) {
    case 'block': {
      const opts = pr.options.map((id) => { const k = v.hand.find((c) => c.id === id)?.key; return `<button type="button" class="btn" data-block="${id}">Block with ${esc(cardName(k))}<small style="font-weight:500;color:var(--muted)">&nbsp;${esc(cardText(k))}</small></button>`; }).join('');
      return `<div class="panel"><h3>${from} aims ${fmt(pr.what)} at you ${timerHTML(pr.deadline)}</h3>
        <p class="lead">Block it before it takes effect?</p>
        ${pr.stagger ? '<div class="warn">You hold Stagger: blocking will reveal your role.</div>' : ''}
        ${pr.options.length ? '' : '<p class="sub">You have no defense cards. Everyone gets this pause so nobody can read your hand from it.</p>'}
        ${errHtml}<div class="row">${opts}<button type="button" class="btn ${pr.options.length ? '' : 'primary'}" data-block="">Do not block</button></div></div>`;
    }
    case 'guess': {
      const t = v.players[pr.target];
      const dead = new Set(v.decks.deadRoles.map((d) => d.role));
      const shownBy = {};
      v.players.forEach((q) => { if (q.role && q.i !== pr.target && !q.out) shownBy[q.role] = q.i; });
      // Every role but the King can be in play more than once, so these are hints and only the King can be ruled out.
      const btns = ROLES.map((r) => {
        let why = '';
        if (r === v.myRole) why = 'your role';
        else if (shownBy[r] != null) why = `revealed by ${nameOf(shownBy[r])}`;
        else if (dead.has(r)) why = 'already fallen';
        const known = t.known === r;
        return `<button type="button" class="btn ${known ? 'sel' : ''}" data-guess="${r}" ${why && r === 'King' ? 'disabled' : ''}>${esc(r)}<small>${why ? esc(why) : known ? 'you know this' : '&nbsp;'}</small></button>`;
      }).join('');
      return `<div class="panel"><h3>Name ${esc(t.name)}'s role ${timerHTML(pr.deadline)}</h3><p class="lead">Your ${fmt(pr.what)} got through. Guess right and ${esc(t.name)} dies.</p>${errHtml}<div class="rolegrid">${btns}</div></div>`;
    }
    case 'offer':
      return `<div class="panel"><h3>${from} offers you ${pr.trust ? 'a Trust Alliance' : 'an alliance'} ${timerHTML(pr.deadline)}</h3>
        <p class="lead">Allies draw an extra card for each alliance and cannot harm each other.${pr.trust ? ' Accepting shows each of you the other\'s role.' : ''}</p>
        ${errHtml}<div class="row"><button type="button" class="btn primary" data-offer="1">Accept</button><button type="button" class="btn" data-offer="0">Decline</button></div></div>`;
    case 'forgedWill': {
      const hasFW = v.hand.some((c) => c.key === 'forgedWill');
      return `<div class="panel"><h3>${esc(nameOf(pr.dead))} has died ${timerHTML(pr.deadline)}</h3>
        <p class="lead">Their hand of ${pr.count} card${pr.count === 1 ? '' : 's'} is about to be discarded. Anyone holding Forged Will can take it.</p>
        <p class="sub">Every player sees this window, so passing reveals nothing. Careful: taking a Poison Cup this way kills you.</p>
        ${errHtml}<div class="row"><button type="button" class="btn primary" data-fw="1" ${hasFW ? '' : 'disabled'}>Play Forged Will</button><button type="button" class="btn ${hasFW ? '' : 'primary'}" data-fw="0">Pass</button></div></div>`;
    }
    case 'giftOffer':
      return `<div class="panel"><h3>${from} offers you a gift ${timerHTML(pr.deadline)}</h3>
        <p class="lead">${pr.count} face-down card${pr.count === 1 ? '' : 's'}. You only see what ${pr.count === 1 ? 'it is' : 'they are'} if you accept.</p>
        <p class="sub">Accepting can push you over your hand limit (you would discard down right away, unless you are the revealed Diplomat). Rejecting sends the cards back.</p>
        ${errHtml}<div class="row"><button type="button" class="btn primary" data-gift="1">Accept the gift</button><button type="button" class="btn" data-gift="0">Reject it</button></div></div>`;
    case 'tax': {
      const cards = v.hand.filter((c) => pr.options.includes(c.id));
      const btns = cards.map((c) => `<button type="button" class="btn" data-tax="${c.id}">Give <span class="tok-c t-${cardType(c.key)}">${esc(cardName(c.key))}</span></button>`).join('');
      return `<div class="panel"><h3>${from} plays ${fmt('[[c:tax]]')} ${timerHTML(pr.deadline)}</h3>
        <p class="lead">You must give them one card. Which one?</p>
        <p class="sub">Any card counts, harm cards and the Crown included. If time runs out, a random card is given.</p>
        ${errHtml}<div class="row">${btns}</div></div>`;
    }
    case 'discard':
      return `<div class="panel"><h3>${pr.why === 'gift' ? `The gift put you over your hand limit (${pr.limit})` : pr.why === 'grandPlan' ? `Grand Plan: discard down to ${pr.limit} cards before you draw` : `Discard down to your hand limit (${pr.limit})`} ${timerHTML(pr.deadline)}</h3>
        <p class="lead">Click ${pr.count} card${pr.count === 1 ? '' : 's'} in your hand to discard. Selected ${ui.pick.size} of ${pr.count}.</p>
        <p class="sub">Harm cards cannot be discarded here, so they are greyed out.</p>
        ${reversed() ? '<p class="sub">Reverse Form: these go face down on top of the action deck.</p>' : ''}
        ${errHtml}<div class="row"><button type="button" class="btn primary" id="dodiscard" ${ui.pick.size === pr.count ? '' : 'disabled'}>Discard selected</button></div></div>`;
    case 'reverse':
      return `<div class="panel"><h3>Jester: enter Reverse Form? ${timerHTML(pr.deadline)}</h3>
        <p class="lead">It lasts this whole turn. You draw from the discard pile (${pr.discard} card${pr.discard === 1 ? '' : 's'}), and the cards you play or discard go face down on top of the action deck.</p>
        <p class="sub">${v.decks.discard.length ? `Top of the discard pile: ${v.decks.discard.slice(-5).reverse().map((k) => esc(cardName(k))).join(', ')}.` : 'The discard pile is empty, so you would draw nothing.'} Taking a Poison Cup from it kills you.</p>
        ${errHtml}<div class="row"><button type="button" class="btn ${pr.discard ? 'primary' : ''}" data-reverse="1">Enter Reverse Form</button><button type="button" class="btn ${pr.discard ? '' : 'primary'}" data-reverse="0">Play a normal turn</button></div></div>`;
    case 'foresight':
      return `<div class="panel"><h3>${fmt('[[c:foresight]]')}: take one card ${timerHTML(pr.deadline)}</h3>
        <p class="lead">Top of the pile first. The rest go back on top in this order.</p>
        ${errHtml}<div class="row">${pr.cards.map((c, i) => `<button type="button" class="btn" data-take="${c.id}">${i + 1}. Take <span class="tok-c t-${cardType(c.key)}">${esc(cardName(c.key))}</span></button>`).join('')}</div></div>`;
    case 'warHorn': {
      const t = `<b style="color:${pc(pr.target)}">${esc(nameOf(pr.target))}</b>`;
      const opts = v.hand.filter((c) => pr.options.includes(c.id)).map((c) => `<button type="button" class="btn" data-join="${c.id}">Play ${esc(cardName(c.key))}${c.key === 'ravage' ? '<small style="font-weight:500;color:var(--muted)">&nbsp;Reveals your role. All 3 attacks hit this player.</small>' : ''}</button>`).join('');
      return `<div class="panel"><h3>${from} sounds the ${fmt('[[c:warHorn]]')} against ${t} ${timerHTML(pr.deadline)}</h3>
        <p class="lead">Play one attack card against ${t} too?</p>
        ${pr.stagger && pr.options.length ? '<div class="warn">You hold Stagger: attacking will reveal your role.</div>' : ''}
        ${pr.options.length ? '' : '<p class="sub">You have no attack card to join with. Everyone gets this pause so nobody can read your hand from it.</p>'}
        ${errHtml}<div class="row">${opts}<button type="button" class="btn ${pr.options.length ? '' : 'primary'}" data-join="">Do not join</button></div></div>`;
    }
    case 'assassin':
      return `<div class="panel"><h3>The Assassin strikes after your turn ${timerHTML(pr.deadline)}</h3><p class="lead">Pick a player to attack, or let the night pass.</p>
        ${errHtml}<div class="row">${pr.options.map((i) => `<button type="button" class="btn pbtn" style="--pc:${pc(i)}" data-assassin="${i}">Attack ${esc(nameOf(i))}</button>`).join('')}<button type="button" class="btn" data-assassin="">Skip</button></div></div>`;
  }
  return `<div class="panel"><h3>Decision</h3></div>`;
}

function wirePrompt(el, pr) {
  el.querySelectorAll('[data-block]').forEach((b) => { b.onclick = () => answer({ card: b.dataset.block || null }); });
  el.querySelectorAll('[data-guess]').forEach((b) => { b.onclick = () => answer({ role: b.dataset.guess }); });
  el.querySelectorAll('[data-offer]').forEach((b) => { b.onclick = () => answer({ accept: b.dataset.offer === '1' }); });
  el.querySelectorAll('[data-fw]').forEach((b) => { b.onclick = () => answer({ use: b.dataset.fw === '1' }); });
  el.querySelectorAll('[data-gift]').forEach((b) => { b.onclick = () => answer({ accept: b.dataset.gift === '1' }); });
  el.querySelectorAll('[data-tax]').forEach((b) => { b.onclick = () => answer({ card: b.dataset.tax }); });
  el.querySelectorAll('[data-reverse]').forEach((b) => { b.onclick = () => answer({ reverse: b.dataset.reverse === '1' }); });
  el.querySelectorAll('[data-take]').forEach((b) => { b.onclick = () => answer({ card: b.dataset.take }); });
  el.querySelectorAll('[data-join]').forEach((b) => { b.onclick = () => answer({ card: b.dataset.join || null }); });
  el.querySelectorAll('[data-assassin]').forEach((b) => { b.onclick = () => answer({ target: b.dataset.assassin === '' ? null : +b.dataset.assassin }); });
  const d = el.querySelector('#dodiscard');
  if (d) d.onclick = () => answer({ cards: [...ui.pick] });
}

// ---- my turn
function turnPanel(tpr, errHtml) {
  const v = ui.view;
  const L = v.legal;
  const p = me();
  const ob = L.obligations.length ? `<div class="warn">${L.obligations.map(esc).join('<br>')}</div>` : '';
  const head = `<h3>Your turn ${timerHTML(tpr.deadline)}</h3>`;
  if (ui.sel && ui.sel.ability) return `<div class="panel">${head}${abilityForm(ui.sel.ability)}${errHtml}</div>`;
  if (ui.sel && ui.sel.give) {
    const allies = isMarket() ? v.players.filter((q) => q.i !== ui.seat && !q.out).map((q) => q.i) : p.allies;
    return `<div class="panel">${head}<p class="lead">${isMarket() ? 'Give cards to a player' : 'Give cards to an ally'}</p><p class="sub">Click cards in your hand to select them (harm cards cannot be ${isMarket() ? 'given' : 'traded'}). Selected: ${ui.pick.size}.${isMarket() ? ' They only see how many cards until they accept, and they can reject it.' : ''}</p>
      <div class="row"><span class="lbl">${isMarket() ? 'To' : 'Ally'}</span>${allies.map((a) => `<button type="button" class="btn sm pbtn ${ui.form.to === a ? 'sel' : ''}" style="--pc:${pc(a)}" data-set="to" data-val="${a}">${esc(nameOf(a))}</button>`).join('')}</div>
      ${errHtml}<div class="row"><button type="button" class="btn primary" id="dogive" ${ui.pick.size && ui.form.to != null ? '' : 'disabled'}>Give ${ui.pick.size} card${ui.pick.size === 1 ? '' : 's'}</button><button type="button" class="btn" id="cancel">Cancel</button></div></div>`;
  }
  const sel = ui.sel && ui.sel.card && v.hand.find((c) => c.id === ui.sel.card);
  if (sel) return `<div class="panel">${head}${ob}${cardForm(sel)}${errHtml}</div>`;
  const abil = L.abilities.map((a) => `<button type="button" class="btn" data-ability="${a.role}" ${a.used ? 'disabled' : ''}>Use ${esc(a.role)} ability${a.used ? ' (used)' : ''}</button>`).join('');
  const passive = [];
  if (p.revealed && p.role === 'Assassin') passive.push('Assassin: you will be offered an attack after your turn ends.');
  if (reversed()) passive.push('Reverse Form: you draw from the discard pile, and your cards go on top of the action deck.');
  else if (p.revealed && p.role === 'Jester') passive.push('Jester: you choose whether to enter Reverse Form at the start of each turn.');
  if (v.rebelDraw) passive.push('Rebel: you will draw up to a full hand at the end of this turn.');
  return `<div class="panel">${head}
    <p class="sub">Click a card in your hand to play it. You can also reveal your role, use abilities${p.allies.length ? ', trade with allies' : ''} and then end your turn.</p>
    ${ob}${passive.length ? `<p class="sub">${passive.map(esc).join('<br>')}</p>` : ''}
    ${errHtml}
    <div class="turnbar">
      ${L.canReveal ? '<button type="button" class="btn" id="reveal">Reveal my role</button>' : ''}
      ${abil}
      ${(isMarket() || p.allies.length) && !L.frenzy.length ? `<button type="button" class="btn" id="give">${isMarket() ? 'Give cards to a player' : 'Give cards to an ally'}</button>` : ''}
      ${L.canCrown ? '<button type="button" class="btn primary" id="crown">Play the Crown and win</button>' : ''}
      <span class="grow"></span>
      <button type="button" class="btn ${L.obligations.length ? '' : 'primary'}" id="endturn">End turn</button>
    </div></div>`;
}

function abilityForm(role) {
  const v = ui.view;
  const back = '<button type="button" class="btn" id="cancel">Back</button>';
  switch (role) {
    case 'Spymaster':
      return `<p class="lead">Spymaster: look at a player's hand or role</p>
        <div class="row"><span class="lbl">Player</span>${playerButtons('target', enemy)}</div>
        <div class="row"><span class="lbl">Look at</span><button type="button" class="btn sm ${ui.form.mode === 'hand' ? 'sel' : ''}" data-set="mode" data-val="hand">Their hand</button><button type="button" class="btn sm ${ui.form.mode === 'role' ? 'sel' : ''}" data-set="mode" data-val="role">Their role</button></div>
        <div class="row"><button type="button" class="btn primary" id="doability">Use Spymaster</button>${back}</div>`;
    case 'Rebel':
      return `<p class="lead">Rebel: draw up to a full hand at the end of this turn.</p><div class="row"><button type="button" class="btn primary" id="doability">Use Rebel</button>${back}</div>`;
    case 'Fraud':
      return `<p class="lead">Fraud: copy a revealed role's ability until the start of your next turn</p>${ui.form.copy === 'Jester' ? '<p class="sub">Copying the Jester puts you in Reverse Form for the rest of this turn.</p>' : ''}
        <div class="row"><span class="lbl">Copy</span>${v.legal.fraudOptions.length ? v.legal.fraudOptions.map((r) => `<button type="button" class="btn sm ${ui.form.copy === r ? 'sel' : ''}" data-set="copy" data-val="${r}">${esc(r)}</button>`).join('') : '<span class="sub">No other living player has revealed a role you can copy.</span>'}</div>
        <div class="row"><button type="button" class="btn primary" id="doability">Copy</button>${back}</div>`;
    case 'Diplomat':
    {
      const mode = ui.form.mode === 'end' ? 'end' : 'offer';
      ui.form.mode = mode;
      const endable = me().forcedBy.filter((x) => x.forcedBy == null || x.forcedBy === ui.seat).map((x) => x.with);
      const can = mode === 'end' ? (i) => endable.includes(i) : enemy;
      if (ui.form.target != null && !can(ui.form.target)) delete ui.form.target;
      return `<p class="lead">Diplomat: offer or end an alliance (no card needed)</p>
        <div class="row"><span class="lbl">Use it to</span><button type="button" class="btn sm ${mode === 'offer' ? 'sel' : ''}" data-set="mode" data-val="offer">Offer an alliance</button><button type="button" class="btn sm ${mode === 'end' ? 'sel' : ''}" data-set="mode" data-val="end">End one of my alliances</button></div>
        <div class="row"><span class="lbl">${mode === 'end' ? 'Alliance with' : 'Player'}</span>${playerButtons('target', can)}</div>
        <div class="row"><button type="button" class="btn primary" id="doability" ${ui.form.target == null ? 'disabled' : ''}>${mode === 'end' ? 'End alliance' : 'Offer alliance'}</button>${back}</div>`;
    }
  }
  return back;
}

function cardForm(c) {
  const v = ui.view;
  const key = c.key;
  const def = CARDS[key];
  const L = v.legal;
  const p = me();
  const hint = L.hints[c.id];
  const back = '<button type="button" class="btn" id="cancel">Back</button>';
  const playBtn = (label = `Play ${def.name}`, off = false) => `<button type="button" class="btn primary" id="doplay" ${off ? 'disabled' : ''}>${esc(label)}</button>`;
  const intro = `<p class="lead"><b>${esc(def.name)}</b>: ${esc(cardText(key))}</p>`;
  if (key === 'crown') return `${intro}<div class="row">${L.canCrown ? '<button type="button" class="btn primary" id="crown">Play the Crown and win</button>' : `<span class="sub">${esc(hint || 'Hold it until the role deck is empty.')}</span>`}${back}</div>`;
  const blades = v.hand.filter((x) => x.key === 'poisonBlade' && x.id !== c.id);
  const bladeRow = (extra = '') => (blades.length ? `<div class="row"><span class="lbl">Poison Blade</span><button type="button" class="btn sm ${ui.form.blade ? '' : 'sel'}" data-set="blade" data-val="">No blade</button><button type="button" class="btn sm ${ui.form.blade ? 'sel' : ''}" data-set="blade" data-val="${blades[0].id}">Add Poison Blade (kills without a guess)</button>${extra}</div>` : '');
  const frenzyDiscard = L.frenzy.includes(c.id) && hint === 'No legal play right now.' ? '<button type="button" class="btn danger" id="frenzydiscard">Discard it (no legal play)</button>' : '';
  if (def.type === 'defense' || key === 'forgedWill') return `${intro}<p class="sub">${key === 'forgedWill' ? 'Forged Will is played automatically from a prompt when someone dies.' : 'Defense cards are offered to you automatically when something is aimed at you.'}</p><div class="row">${frenzyDiscard}${back}</div>`;
  if (key === 'poisonBlade') return `${intro}<p class="sub">Select an attack card (${isMarket() ? 'Strike, War Horn or Ravage' : 'Strike, War Horn, Alliance Attack or Ravage'}) and add the blade there.</p><div class="row">${frenzyDiscard}${back}</div>`;
  if (def.type === 'harm') {
    if (key === 'plague') {
      if (p.revealed) return `${intro}<div class="row"><button type="button" class="btn primary" id="plague-discard">Discard Plague</button>${back}</div>`;
      return `${intro}
        <div class="row"><button type="button" class="btn danger" id="plague-hand">Discard my entire hand</button></div>
        <div class="divider"></div>
        <div class="row"><span class="lbl">Or give to</span>${playerButtons('target', enemy)}</div>
        <div class="row"><button type="button" class="btn primary" id="plague-give">Reveal my role and give Plague away</button>${v.legal.hints[c.id].startsWith('Purity') ? '<button type="button" class="btn" id="discardharm">Discard it (Purity)</button>' : ''}${back}</div>`;
    }
    if (key === 'frenzy') return `${intro}<div class="row">${playBtn('Play Frenzy')}${hint.startsWith('Purity') ? '<button type="button" class="btn" id="discardharm">Discard it (Purity)</button>' : ''}${back}</div>`;
    const canDiscard = hint.startsWith('Purity') || hint.startsWith('Role revealed');
    return `${intro}<p class="sub">${esc(hint)}</p><div class="row">${canDiscard ? '<button type="button" class="btn primary" id="discardharm">Discard it</button>' : ''}${back}</div>`;
  }
  const notarget = hint === 'No legal play right now.' ? `<div class="warn">No legal play right now.</div>` : '';
  let body = '';
  switch (key) {
    case 'strike': case 'allianceAttack': case 'warHorn':
      body = `<div class="row"><span class="lbl">Target</span>${playerButtons('target', enemy)}</div>${bladeRow()}`;
      break;
    case 'ravage':
      body = `<p class="sub">Ravage reveals your role. Pick a target for each of the three attacks (repeats allowed).</p>
        ${[0, 1, 2].map((k) => `<div class="row"><span class="lbl">Attack ${k + 1}</span>${playerButtons('t' + k, enemy)}</div>`).join('')}
        ${bladeRow(ui.form.blade ? `<span class="lbl" style="min-width:0;margin-left:8px">on attack</span>${[0, 1, 2].map((k) => `<button type="button" class="btn sm ${(ui.form.bladeIndex ?? 0) === k ? 'sel' : ''}" data-set="bladeIndex" data-val="${k}">${k + 1}</button>`).join('')}` : '')}`;
      break;
    case 'banish': case 'shatter':
      body = `<div class="row"><span class="lbl">Target</span>${playerButtons('target', enemy)}</div>`;
      break;
    case 'spy': case 'expose': {
      const mode = ui.form.mode || SHOW_DEFAULT[key];
      const showBtn = (m, label) => `<button type="button" class="btn sm ${mode === m ? 'sel' : ''}" data-set="mode" data-val="${m}">${label}</button>`;
      body = `<div class="row"><span class="lbl">Target</span>${playerButtons('target', (i) => enemy(i) && (key === 'spy' || !v.players[i].revealed))}</div>
        <div class="row"><span class="lbl">Show their ${key === 'spy' ? 'hand' : 'role'} to</span>${showBtn('private', 'Only me')}${showBtn('public', 'Every player')}</div>`;
      break;
    }
      break;
    case 'steal':
      body = `<div class="row"><span class="lbl">Target</span>${playerButtons('target', (i) => enemy(i) && v.players[i].handCount > 0)}</div>
        <div><span class="lbl" style="display:block;margin-bottom:6px">Name a card</span><div class="namegrid">${CARD_KEYS.filter((k) => inMode(k, gameMode())).map((k) => `<button type="button" class="btn sm ${ui.form.name === k ? 'sel' : ''}" data-set="name" data-val="${k}"><span class="tok-c t-${cardType(k)}">${esc(CARDS[k].name)}</span></button>`).join('')}</div></div>`;
      break;
    case 'misdirect':
      body = `<p class="sub">Pick two players to swap hands. Pick yourself as one of them to swap with someone.</p>
        <div class="row"><span class="lbl">First</span>${playerButtons('a', (i) => i === ui.seat || enemy(i))}</div>
        <div class="row"><span class="lbl">Second</span>${playerButtons('b', (i) => i === ui.seat || enemy(i))}</div>`;
      break;
    case 'pact': case 'trustAlliance': case 'forcedFavor': {
      const offerMode = key === 'forcedFavor' ? 'force' : 'offer';
      const mode = ui.form.mode || offerMode;
      ui.form.mode = mode;
      const endable = p.forcedBy.filter((x) => x.forcedBy == null || x.forcedBy === ui.seat).map((x) => x.with);
      body = `<div class="row"><span class="lbl">Use it to</span><button type="button" class="btn sm ${mode === offerMode ? 'sel' : ''}" data-set="mode" data-val="${offerMode}">${key === 'forcedFavor' ? 'Force an alliance' : 'Offer an alliance'}</button><button type="button" class="btn sm ${mode === 'end' ? 'sel' : ''}" data-set="mode" data-val="end">End one of my alliances</button></div>`;
      if (mode === 'end') body += `<div class="row"><span class="lbl">Alliance with</span>${playerButtons('target', (i) => endable.includes(i))}</div>`;
      else {
        body += `<div class="row"><span class="lbl">Player</span>${playerButtons('target', enemy)}</div>`;
        if (key === 'forcedFavor') {
          const need = Math.min(2, v.hand.length - 1);
          body += `<p class="sub">Click ${need} other card${need === 1 ? '' : 's'} in your hand to give (highlighted). Selected ${(ui.form.give || []).length} of ${need}.</p>`;
        }
      }
      break;
    }
    case 'usurp': {
      const seizeBlock = !v.crown.kingDead ? ' (King still alive)' : p.crown ? ' (you hold it)' : '';
      if (seizeBlock && !ui.form.mode) ui.form.mode = 'draw';
      body = `<div class="row"><span class="lbl">Use it to</span><button type="button" class="btn sm ${ui.form.mode === 'crown' ? 'sel' : ''}" data-set="mode" data-val="crown" ${seizeBlock ? 'disabled' : ''}>Seize the Crown${seizeBlock}</button><button type="button" class="btn sm ${ui.form.mode === 'draw' ? 'sel' : ''}" data-set="mode" data-val="draw">Draw two cards</button></div>`;
      break;
    }
    default:
      body = '';
  }
  return `${intro}${notarget}${body}<div class="row">${playBtn(undefined, key === 'usurp' && !ui.form.mode)}${frenzyDiscard}${back}</div>`;
}

// What Spy and Expose do until you choose.
const SHOW_DEFAULT = { spy: 'private', expose: 'public' };
function buildPlay(c) {
  const f = ui.form;
  const a = { type: 'play', card: c.id };
  if (f.blade) a.blade = f.blade;
  switch (c.key) {
    case 'ravage': a.targets = [f.t0, f.t1, f.t2]; if (f.blade) a.bladeIndex = f.bladeIndex ?? 0; break;
    case 'misdirect': a.a = f.a; a.b = f.b; break;
    case 'pact': case 'trustAlliance': a.mode = f.mode || 'offer'; a.target = f.target; break;
    case 'forcedFavor': a.mode = f.mode || 'force'; a.target = f.target; a.give = f.give || []; break;
    case 'usurp': a.mode = f.mode; break;
    case 'spy': case 'expose': a.mode = f.mode || SHOW_DEFAULT[c.key]; a.target = f.target; break;
    case 'steal': a.target = f.target; a.name = f.name; break;
    default: a.target = f.target;
  }
  return a;
}

function wireTurn(el) {
  const v = ui.view;
  const on = (id, fn) => { const b = el.querySelector('#' + id); if (b) b.onclick = fn; };
  on('cancel', () => { ui.sel = null; ui.form = {}; ui.pick = new Set(); renderMine(); renderPanel(); });
  on('reveal', () => act({ type: 'reveal' }));
  on('endturn', () => act({ type: 'endTurn' }));
  on('crown', () => act({ type: 'crown' }));
  on('give', () => { ui.sel = { give: true }; ui.form = {}; ui.pick = new Set(); renderMine(); renderPanel(); });
  on('dogive', () => act({ type: 'give', to: ui.form.to, cards: [...ui.pick] }));
  el.querySelectorAll('[data-ability]').forEach((b) => { b.onclick = () => { ui.sel = { ability: b.dataset.ability }; ui.form = {}; renderPanel(); }; });
  on('doability', () => act({ type: 'ability', ability: ui.sel.ability, target: ui.form.target, mode: ui.form.mode, copy: ui.form.copy }));
  const sel = ui.sel && ui.sel.card && v.hand.find((c) => c.id === ui.sel.card);
  if (!sel) return;
  on('doplay', () => act(buildPlay(sel)));
  on('frenzydiscard', () => act({ type: 'frenzyDiscard', card: sel.id }));
  on('discardharm', () => act({ type: 'discardHarm', card: sel.id }));
  on('plague-discard', () => act({ type: 'plague', mode: 'discard' }));
  on('plague-hand', () => act({ type: 'plague', mode: 'discardHand' }));
  on('plague-give', () => act({ type: 'plague', mode: 'give', target: ui.form.target }));
}

// ---------------------------------------------------------------- modals
function openModal(kind) { ui.modal = kind; ui.editingRules = false; renderModal(); }
function closeModal() { ui.modal = null; ui.editingRules = false; $('#modal-root').innerHTML = ''; }
function renderModal() {
  const root = $('#modal-root');
  if (!ui.modal) { root.innerHTML = ''; return; }
  let title = ''; let body = ''; let foot = '';
  if (ui.modal === 'rules') {
    const rb = ui.rulebook || { text: 'Loading...' };
    title = 'RULEBOOK';
    if (ui.editingRules) {
      body = `<textarea class="rbedit" id="rbtext" aria-label="Rulebook text">${esc(rb.text)}</textarea><p class="sub" style="color:var(--muted);font-size:12.5px">Formatting: # Heading, ## Subheading, - bullet, 1. numbered, **bold**. Edits are saved for every room. Note: editing the text does not change how the game engine plays.</p>`;
      foot = `<span class="meta"></span><button class="btn" id="rbreset" type="button">Reset to V3 default</button><button class="btn" id="rbcancel" type="button">Cancel</button><button class="btn primary" id="rbsave" type="button">Save rulebook</button>`;
    } else {
      body = `<div class="rules">${md(rb.text)}</div>`;
      foot = `<span class="meta">${rb.by ? `Last edited by ${esc(rb.by)}, ${new Date(rb.at).toLocaleString()}` : 'Version 3 (default)'}</span>${ui.code ? '<button class="btn" id="rbedit" type="button">Edit rulebook</button>' : ''}<button class="btn" id="mclose2" type="button">Close</button>`;
    }
  } else if (ui.modal === 'notes') {
    title = 'NOTEPAD';
    const notes = [...ui.notes].reverse();
    body = `<p class="help" style="margin-top:0">Drop recommendations for the game here: rule changes, card ideas, balance notes. Notes are shared across every room and kept between games.</p>
      ${ui.code ? `<textarea class="notearea" id="notetext" placeholder="Your recommendation..." maxlength="1200" aria-label="New note"></textarea><div class="row" style="margin:8px 0 18px"><button class="btn primary" id="addnote" type="button">Add to notepad</button></div>` : ''}
      ${notes.length ? notes.map((n) => `<div class="note"><div class="who"><b>${esc(n.name)}</b><span>${new Date(n.at).toLocaleString()}</span>${n.room ? `<span>Room ${esc(n.room)}</span>` : ''}${ui.code ? `<button class="btn sm ghost x" data-delnote="${esc(n.id)}" type="button">Delete</button>` : ''}</div><p>${esc(n.text)}</p></div>`).join('') : '<p class="help">No notes yet.</p>'}`;
    foot = `<span class="meta">${ui.notes.length} note${ui.notes.length === 1 ? '' : 's'}</span><button class="btn" id="mclose2" type="button">Close</button>`;
  } else if (ui.modal === 'discard') {
    title = 'DISCARD PILE';
    const d = ui.view ? [...ui.view.decks.discard].reverse() : [];
    body = `<p class="help" style="margin-top:0">Face up, newest first. Everyone can see these.</p><div class="discardview">${d.map((k) => cardHTML(k, { button: false })).join('') || '<p class="help">Empty.</p>'}</div>`;
    foot = `<span class="meta">${d.length} cards</span><button class="btn" id="mclose2" type="button">Close</button>`;
  }
  root.innerHTML = `<div class="overlay" id="overlay"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}"><header><h2>${title}</h2><button class="btn sm" id="mclose" type="button">Close</button></header><div class="body">${body}</div><footer>${foot}</footer></div></div>`;
  $('#mclose').onclick = closeModal;
  const c2 = $('#mclose2'); if (c2) c2.onclick = closeModal;
  $('#overlay').onclick = (e) => { if (e.target.id === 'overlay') closeModal(); };
  const on = (id, fn) => { const b = $('#' + id); if (b) b.onclick = fn; };
  on('rbedit', () => { ui.editingRules = true; renderModal(); });
  on('rbcancel', () => { ui.editingRules = false; renderModal(); });
  on('rbsave', () => { send({ t: 'rulebook', text: $('#rbtext').value }); ui.editingRules = false; toast('Rulebook saved.', 'info'); });
  on('rbreset', () => { if (confirm('Replace the rulebook with the V3 default text?')) { send({ t: 'rulebook', reset: true }); ui.editingRules = false; } });
  on('addnote', () => { const t = $('#notetext').value.trim(); if (!t) return; send({ t: 'note', text: t }); $('#notetext').value = ''; });
  root.querySelectorAll('[data-delnote]').forEach((b) => { b.onclick = () => { if (confirm('Delete this note for everyone?')) send({ t: 'noteDelete', id: b.dataset.delnote }); }; });
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && ui.modal) closeModal(); });

boot();
