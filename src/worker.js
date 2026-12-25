// CROWN server: a Worker that serves the client and routes to Durable Objects.
//   Room (one per room code): lobby, seats, the live Game engine, WebSockets.
//   Meta (single global):     the shared notepad, the editable rulebook and the private bot profiles.
import { DurableObject } from 'cloudflare:workers';
import { Game } from './engine.js';
import { DEFAULT_MODE, MODES } from './cards.js';
import { DEFAULT_RULEBOOK } from './rulebook.js';
import { checkPolicy, handleMcp, RoomMcp, safeEqual } from './mcp.js';

const MIN_SEATS = 4;
const MAX_SEATS = 8;
const seatCount = (room) => Math.min(MAX_SEATS, Math.max(MIN_SEATS, Number(room.settings.seats) || MIN_SEATS));
// A room with nobody connected is wiped after this long. Long enough to survive a refresh or a dropped connection.
const EMPTY_GRACE_SEC = 300;
// A paused game waits this long instead, so that everyone can close the page during a break.
const PAUSED_GRACE_SEC = 12 * 3600;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

async function createRoom(env) {
  // Whoever creates the room gets a secret host key; the room remembers it.
  const hostKey = crypto.randomUUID().replace(/-/g, '');
  for (let attempt = 0; attempt < 8; attempt++) {
    let code = '';
    for (let i = 0; i < 5; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    const stub = env.ROOM.get(env.ROOM.idFromName(code));
    const r = await (await stub.fetch(new Request('https://room/init', { method: 'POST', body: JSON.stringify({ code, hostKey }) }))).json();
    if (r.ok) return { code, hostKey };
  }
  return null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      const room = await createRoom(env);
      return room ? json(room) : json({ error: 'Could not create a room. Try again.' }, 503);
    }
    if (url.pathname === '/api/mcp') return handleMcp(req, env, { createRoom });
    const m = url.pathname.match(/^\/api\/rooms\/([A-Z]{4,6})\/ws$/);
    if (m) {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected websocket', { status: 426 });
      const stub = env.ROOM.get(env.ROOM.idFromName(m[1]));
      return stub.fetch(new Request(`https://room/ws?code=${m[1]}`, req));
    }
    if (url.pathname === '/api/meta') {
      const stub = env.META.get(env.META.idFromName('global'));
      return stub.fetch(new Request('https://meta/all'));
    }
    return new Response('Not found', { status: 404 });
  },
};

// ---------------------------------------------------------------- Meta
export class Meta extends DurableObject {
  async fetch(req) {
    const url = new URL(req.url);
    const st = this.ctx.storage;
    // Index of created rooms, one key each. It is only a record: whether a room exists is decided by the room itself,
    // because rooms opened straight from a link (or before this index existed) are not listed here.
    if (url.pathname === '/rooms/add' || url.pathname === '/rooms/del') {
      const { code } = await req.json();
      if (url.pathname === '/rooms/add') await st.put('room:' + code, Date.now()); else await st.delete('room:' + code);
      return json({ ok: true });
    }
    if (url.pathname.startsWith('/bots/')) return this.bots(url.pathname.slice(6), await req.json());
    const notes = (await st.get('notes')) || [];
    const rulebook = (await st.get('rulebook')) || { text: DEFAULT_RULEBOOK, by: null, at: null, version: 0 };
    if (url.pathname === '/all') return json({ notes, rulebook });
    const body = await req.json();
    if (url.pathname === '/notes/add') {
      const text = String(body.text || '').trim().slice(0, 1200);
      if (!text) return json({ error: 'Empty note.' }, 400);
      notes.push({ id: crypto.randomUUID().slice(0, 8), name: String(body.name || 'Anonymous').slice(0, 32), text, at: Date.now(), room: body.room || null });
      if (notes.length > 500) notes.splice(0, notes.length - 500);
      await st.put('notes', notes);
      return json({ notes });
    }
    if (url.pathname === '/notes/del') {
      const next = notes.filter((n) => n.id !== body.id);
      await st.put('notes', next);
      return json({ notes: next });
    }
    if (url.pathname === '/rulebook/set') {
      const text = String(body.text || '').slice(0, 60000);
      if (!text.trim()) return json({ error: 'The rulebook cannot be empty.' }, 400);
      const prev = (await st.get('rulebookHistory')) || [];
      prev.push(rulebook);
      if (prev.length > 20) prev.splice(0, prev.length - 20);
      await st.put('rulebookHistory', prev);
      const next = { text, by: String(body.name || 'Someone').slice(0, 32), at: Date.now(), version: (rulebook.version || 0) + 1 };
      await st.put('rulebook', next);
      return json({ rulebook: next });
    }
    if (url.pathname === '/rulebook/reset') {
      const next = { text: DEFAULT_RULEBOOK, by: String(body.name || 'Someone').slice(0, 32), at: Date.now(), version: (rulebook.version || 0) + 1 };
      await st.put('rulebook', next);
      return json({ rulebook: next });
    }
    return json({ error: 'Unknown' }, 404);
  }

  // Bot profiles { name, webhook, autoPolicy }, one key each. id is the SHA-256 of the botKey. They hold webhook
  // secrets: only mcp.js asks for them, and /all never includes them.
  async bots(op, { id, changes, create = false }) {
    const st = this.ctx.storage;
    const key = 'bot:' + id;
    const saved = await st.get(key);
    if (!saved && !create) return json({ error: 'Unknown botKey.' });
    if (op === 'get') return json({ bot: saved });
    if (op === 'del') { await st.delete(key); return json({ ok: true }); }
    if (op !== 'put') return json({ error: 'Unknown' }, 404);
    // Read, merge and write in one go, so that two updates cannot undo each other. JSON has dropped the undefined ones.
    const bot = { name: null, webhook: null, autoPolicy: null, ...saved, ...changes };
    if (changes.autoPolicy) {
      const { error, policy } = checkPolicy(saved && saved.autoPolicy, changes.autoPolicy);
      if (error) return json({ error });
      bot.autoPolicy = policy;
    }
    await st.put(key, bot);
    return json({ bot });
  }
}

// ---------------------------------------------------------------- Room
// Merge chat sent after a snapshot back into it, keeping ids increasing so clients never skip a message.
function withChat(snap, chat) {
  if (!snap || !Array.isArray(chat) || !chat.length) return snap;
  const have = new Set((snap.chat || []).map((c) => c.i));
  snap.chat = [...(snap.chat || []), ...chat.filter((c) => !have.has(c.i))].sort((a, b) => a.i - b.i).slice(-400);
  const top = snap.chat.length ? snap.chat[snap.chat.length - 1].i : 0;
  snap.seq = Math.max(snap.seq || 1, top + 1);
  return snap;
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.conns = new Map(); // ws -> { seat, lastLog, lastChat }
    this.code = null;
    this.room = null;
    this.game = null;
    this.flushTimer = null;
    this.presenceTimer = null; // when the next MCP player's presence lapses
    this.errors = 0;
    this.cleanupAt = null; // when to next check whether the room is empty
    this.alarmAt = null; // what the one alarm is set to, if known
    this.mcp = new RoomMcp(this);
    ctx.blockConcurrencyWhile(async () => {
      this.room = (await ctx.storage.get('room')) || null;
      this.cleanupAt = (await ctx.storage.get('cleanupAt')) ?? null;
      const snap = await this.loadSnap();
      if (this.room && this.room.phase === 'playing' && snap && !snap.winner) {
        // chat is saved on every message, so scheming survives a restart even mid-turn
        withChat(snap, await ctx.storage.get('chat'));
        await this.mcp.load(snap);
        this.startEngine(snap, 'The server restarted. The game resumes from the last safe point; any move in progress was undone.');
      } else if (this.room) {
        await this.mcp.load(snap);
        if (snap) this.game = this.makeGame(snap);
      }
    });
  }

  // ---- persistence (chunked so a long log never hits a value-size limit)
  async saveSnap(snap) {
    if (this.destroyed) return;
    const str = JSON.stringify(snap);
    const size = 100000;
    const parts = Math.ceil(str.length / size);
    const batch = { 'snap:n': parts };
    for (let i = 0; i < parts; i++) batch['snap:' + i] = str.slice(i * size, (i + 1) * size);
    await this.ctx.storage.put(batch);
  }
  async loadSnap() {
    const n = await this.ctx.storage.get('snap:n');
    if (!n) return null;
    const keys = Array.from({ length: n }, (_, i) => 'snap:' + i);
    const got = await this.ctx.storage.get(keys);
    try { return JSON.parse(keys.map((k) => got.get(k)).join('')); } catch { return null; }
  }
  async saveRoom() { if (!this.destroyed) await this.ctx.storage.put('room', this.room); }

  // ---- cleanup: every room keeps an alarm pending, so even a restart that drops
  // its sockets without a close event still ends with the empty room being wiped.
  get graceMs() { return Number(this.env.EMPTY_ROOM_GRACE_SEC || EMPTY_GRACE_SEC) * 1000; }
  get emptyMs() { return this.room && this.room.pausedAt ? Math.max(this.graceMs, PAUSED_GRACE_SEC * 1000) : this.graceMs; }
  // The room has one alarm for four jobs: this cleanup, MCP auto-passes, webhook retries and the MCP keep-alive.
  // Always set it here, so that it goes off for whichever comes first.
  scheduleNextAlarm() {
    if (this.destroyed || !this.room) return;
    if (this.cleanupAt == null) this.setCleanup(Date.now() + this.graceMs);
    const next = Math.min(this.cleanupAt, this.mcp.nextDue());
    if (next === this.alarmAt) return;
    this.alarmAt = next;
    this.ctx.storage.setAlarm(next);
  }
  setCleanup(at) { this.cleanupAt = at; this.ctx.storage.put('cleanupAt', at); }
  async markOccupied() {
    await this.ctx.storage.delete('emptySince');
    this.scheduleNextAlarm();
  }
  async markEmpty() {
    const now = Date.now();
    await this.ctx.storage.put('emptySince', now);
    this.setCleanup(now + this.emptyMs);
    this.scheduleNextAlarm();
  }
  async alarm() {
    this.alarmAt = null;
    if (!this.room) { await this.ctx.storage.deleteAll(); return; }
    const now = Date.now();
    try { await this.mcp.runDue(now); } catch (e) { console.error('mcp alarm error', e && e.stack ? e.stack : e); }
    if (this.cleanupAt == null || now >= this.cleanupAt) await this.cleanup(now);
    this.scheduleNextAlarm();
  }
  async cleanup(now) {
    const st = this.ctx.storage;
    if (this.conns.size || this.mcp.active(now)) { await st.delete('emptySince'); this.setCleanup(now + this.graceMs); return; }
    const since = await st.get('emptySince');
    // A room found empty with no record of when it emptied (a restart) still gets a full grace period.
    if (since == null) { await st.put('emptySince', now); this.setCleanup(now + this.graceMs); return; }
    if (now - since < this.emptyMs) { this.setCleanup(since + this.emptyMs); return; }
    await this.destroyRoom();
  }
  async destroyRoom() {
    const { code } = this.room;
    this.destroyed = true;
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    clearTimeout(this.presenceTimer);
    if (this.game) this.game.cleanupPrompts();
    this.game = null; this.lastStable = null; this.room = null; this.cleanupAt = null; this.alarmAt = null;
    this.mcp.destroyed();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    await this.meta('/rooms/del', { code }).catch((e) => console.error('room index error', e));
  }

  makeGame(state) {
    const st = this.room.settings;
    return new Game(state, {
      responseMs: st.responseSec * 1000,
      turnMs: st.turnSec * 1000,
      pausedAt: this.room.pausedAt,
      onChange: () => this.scheduleFlush(),
      onStable: (snap) => { this.lastStable = snap; this.saveSnap(snap); },
    });
  }

  startEngine(state, note) {
    this.game = this.makeGame(state);
    this.lastStable = this.game.snapshot();
    if (note) this.game.log(note, { kind: 'info' });
    this.game.run().then(async () => {
      if (!this.destroyed && this.game && this.game.s.winner) {
        this.room.phase = 'over';
        await this.saveRoom();
        await this.saveSnap(this.game.snapshot());
        this.scheduleFlush();
      }
    }).catch(async (e) => {
      if (this.destroyed) return;
      console.error('engine error', e && e.stack ? e.stack : e);
      this.errors++;
      if (this.errors > 5 || !this.lastStable) { this.room.phase = 'over'; await this.saveRoom(); this.broadcast({ t: 'error', msg: 'The game hit a rules error and had to stop.' }); return; }
      this.startEngine(withChat(JSON.parse(JSON.stringify(this.lastStable)), this.game && this.game.s.chat), 'A rules error interrupted that move, so it was undone. Please try again.');
      this.scheduleFlush();
    });
  }

  // ---- websocket
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/init') {
      if (this.room) return json({ ok: false });
      const { code, hostKey } = await req.json();
      this.destroyed = false;
      this.room = { code, hostKey, phase: 'lobby', seats: [], settings: { responseSec: 120, turnSec: 300, mode: DEFAULT_MODE, seats: 4 }, created: Date.now(), games: 0 };
      await this.saveRoom();
      await this.markEmpty(); // nobody connected yet: wiped if the creator never shows up
      await this.meta('/rooms/add', { code }).catch((e) => console.error('room index error', e));
      return json({ ok: true });
    }
    if (url.pathname === '/mcp') return this.mcp.fetch(req); // before the line below: MCP calls never create a room
    if (!this.room) {
      this.destroyed = false;
      this.room = { code: url.searchParams.get('code'), phase: 'lobby', seats: [], settings: { responseSec: 120, turnSec: 300, mode: DEFAULT_MODE, seats: 4 }, created: Date.now(), games: 0 };
      await this.saveRoom();
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const conn = { seat: null, token: null, lastLog: 0, lastChat: 0 };
    this.conns.set(server, conn);
    server.addEventListener('message', (ev) => this.onMessage(server, ev.data).catch((e) => this.send(server, { t: 'error', msg: String(e && e.message ? e.message : e) })));
    const close = () => {
      if (!this.conns.delete(server)) return;
      this.scheduleFlush();
      if (!this.conns.size) this.markEmpty().catch((e) => console.error('cleanup error', e));
    };
    server.addEventListener('close', close);
    server.addEventListener('error', close);
    await this.markOccupied();
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch { /* closed */ } }
  broadcast(msg) { for (const ws of this.conns.keys()) this.send(ws, msg); }

  async meta(path, body) {
    const stub = this.env.META.get(this.env.META.idFromName('global'));
    const res = await stub.fetch(new Request('https://meta' + path, body ? { method: 'POST', body: JSON.stringify(body) } : undefined));
    return res.json();
  }

  // Checks every seat in constant time. The index is looked up last, in case seats moved during the check.
  async seatOf(token) {
    if (!token || !this.room) return -1;
    const seats = [...this.room.seats];
    const same = await Promise.all(seats.map((s) => safeEqual(token, s.token)));
    return this.room ? this.room.seats.indexOf(seats[same.indexOf(true)]) : -1;
  }
  // The host is whoever created the room (holds its host key), or whoever sits in the host's seat.
  isHost(conn) {
    const room = this.room;
    if (!room || !conn) return false;
    if (room.hostKey && conn.hostKey === room.hostKey) return true;
    return conn.seat != null && !!(room.seats[conn.seat] && room.seats[conn.seat].host);
  }

  // ---- room actions, shared by the WebSocket and MCP. Each returns an error message or null.
  async joinSeat(rawName, isHost) {
    const room = this.room;
    if (room.phase !== 'lobby') return { error: 'The game has already started. You can watch as a spectator.' };
    const name = String(rawName || '').replace(/\s+/g, ' ').trim().slice(0, 20);
    if (!name) return { error: 'Enter a name.' };
    if (room.seats.some((s) => s.name.toLowerCase() === name.toLowerCase())) return { error: 'That name is taken in this room.' };
    if (room.seats.length >= seatCount(room)) return { error: `The table is full (${seatCount(room)} seats).` };
    const token = crypto.randomUUID().replace(/-/g, '');
    const noHostSeat = !room.seats.some((s) => s.host);
    // Rooms opened straight from a link (no creator) fall back to the first player seated.
    const host = noHostSeat && (isHost || !room.hostKey);
    const seat = room.seats.push({ name, token, joined: Date.now(), host }) - 1;
    await this.saveRoom();
    this.scheduleFlush();
    return { seat, token };
  }
  async removeSeat(seat) {
    const room = this.room;
    const [gone] = room.seats.splice(seat, 1);
    if (gone.host && !room.hostKey && room.seats.length) room.seats[0].host = true;
    this.reseat(seat);
    await Promise.all([this.saveRoom(), this.mcp.seatRemoved(seat)]);
    this.scheduleFlush();
  }
  async applySettings(m) {
    const room = this.room;
    if (room.phase !== 'lobby') return 'Settings can only be changed in the lobby.';
    const r = Math.round(Number(m.responseSec)); const tt = Math.round(Number(m.turnSec));
    if (r >= 15 && r <= 600) room.settings.responseSec = r;
    if (tt >= 30 && tt <= 1800) room.settings.turnSec = tt;
    if (typeof m.mode === 'string' && Object.hasOwn(MODES, m.mode)) room.settings.mode = m.mode;
    if (m.seats != null) {
      const n = Number(m.seats);
      if (!Number.isInteger(n) || n < MIN_SEATS || n > MAX_SEATS) return `Pick ${MIN_SEATS} to ${MAX_SEATS} seats.`;
      if (n < room.seats.length) return `${room.seats.length} players are already seated. Remove someone before going down to ${n} seats.`;
      room.settings.seats = n;
    }
    await this.saveRoom();
    this.scheduleFlush();
    return null;
  }
  async startGame() {
    const room = this.room;
    if (room.phase !== 'lobby') return 'Already started.';
    if (room.seats.length !== seatCount(room)) return `This table has ${seatCount(room)} seats and ${room.seats.length} are filled. Fill every seat or lower the seat count.`;
    room.phase = 'playing';
    room.games++;
    await this.saveRoom();
    await this.ctx.storage.delete('chat');
    const state = Game.newState(room.seats.map((s) => s.name), (Date.now() ^ (Math.random() * 1e9)) >>> 0, { mode: room.settings.mode });
    for (const c of this.conns.values()) { c.lastLog = 0; c.lastChat = 0; }
    this.mcp.gameStarted();
    this.startEngine(state);
    await this.saveSnap(this.game.snapshot());
    this.scheduleFlush();
    return null;
  }
  // Stop or restart every timer. The pause is saved with the room, so it survives a restart of the server.
  async setPaused(on) {
    const { room, game } = this;
    if (room.phase !== 'playing' || !game) return 'No game is running.';
    const e = on ? game.pause() : game.resume();
    if (e) return e;
    room.pausedAt = game.pausedAt;
    if (!on) this.setCleanup(Date.now() + this.graceMs); // the long wait for an empty room ends with the pause
    this.scheduleNextAlarm();
    await this.saveRoom();
    this.scheduleFlush();
    return null;
  }
  async openNewGame() {
    const room = this.room;
    if (room.phase !== 'over') return 'The current game is still running.';
    room.phase = 'lobby';
    room.pausedAt = null;
    this.game = null;
    this.mcp.gameClosed();
    await this.ctx.storage.delete('snap:n');
    await this.saveRoom();
    for (const c of this.conns.values()) { c.lastLog = 0; c.lastChat = 0; }
    this.broadcast({ t: 'reset' });
    this.scheduleFlush();
    return null;
  }
  async postChat(seat, rawText, channel) {
    const room = this.room;
    if (!this.game) {
      // Lobby chat lives on the room itself
      room.lobbyChat = room.lobbyChat || [];
      const text = String(rawText || '').trim().slice(0, 400);
      if (!text) return null;
      // Clients skip indexes they have already passed, so two messages in one millisecond must not share one.
      const prev = room.lobbyChat[room.lobbyChat.length - 1];
      room.lobbyChat.push({ i: Math.max(Date.now(), prev ? prev.i + 1 : 0), from: seat, rec: null, text, at: Date.now(), t: 0 });
      room.lobbyChat = room.lobbyChat.slice(-100);
      await this.saveRoom();
      this.scheduleFlush();
      return null;
    }
    const e = this.game.chat(seat, rawText, channel);
    if (e) return e;
    if (!this.destroyed) await this.ctx.storage.put('chat', this.game.s.chat);
    return null;
  }

  async onMessage(ws, data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    const conn = this.conns.get(ws);
    if (!conn) return;
    if (conn.auth) await conn.auth; // a hello is still being checked: keep messages in order
    const room = this.room;
    const err = (msg) => this.send(ws, { t: 'error', msg });
    switch (m.t) {
      case 'hello': {
        const auth = conn.auth = this.seatOf(m.token);
        const seat = await auth;
        if (conn.auth === auth) conn.auth = null;
        conn.seat = seat >= 0 ? seat : null;
        conn.token = seat >= 0 ? m.token : null;
        conn.hostKey = room.hostKey && m.hostKey === room.hostKey ? m.hostKey : null;
        conn.lastLog = 0; conn.lastChat = 0;
        this.send(ws, { t: 'hello', seat: conn.seat, token: conn.token, host: this.isHost(conn) });
        const meta = await this.meta('/all');
        this.send(ws, { t: 'notes', notes: meta.notes });
        this.send(ws, { t: 'rulebook', rulebook: meta.rulebook });
        this.scheduleFlush();
        return;
      }
      case 'join': {
        if (room.phase === 'lobby' && conn.seat != null) return err('You already have a seat.');
        const r = await this.joinSeat(m.name, this.isHost(conn));
        if (r.error) return err(r.error);
        conn.seat = r.seat; conn.token = r.token;
        this.send(ws, { t: 'joined', seat: conn.seat, token: conn.token });
        this.scheduleFlush();
        return;
      }
      case 'leave': {
        if (room.phase !== 'lobby' || conn.seat == null) return;
        await this.removeSeat(conn.seat);
        return;
      }
      case 'kick': {
        if (room.phase !== 'lobby' || !this.isHost(conn)) return err('Only the host can remove players in the lobby.');
        if (!Number.isInteger(m.seat) || m.seat < 0 || m.seat >= room.seats.length || room.seats[m.seat].host) return;
        await this.removeSeat(m.seat);
        return;
      }
      case 'settings': {
        if (!this.isHost(conn) || room.phase !== 'lobby') return err('Only the host can change settings in the lobby.');
        const e = await this.applySettings(m);
        if (e) return err(e);
        return;
      }
      case 'start': {
        if (!this.isHost(conn)) return err('Only the host (who created the room) can start.');
        const e = await this.startGame();
        if (e) return err(e);
        return;
      }
      case 'pause': {
        if (!this.isHost(conn)) return err('Only the host can pause the game.');
        const e = await this.setPaused(!!m.on);
        if (e) return err(e);
        return;
      }
      case 'newGame': {
        if (room.phase !== 'over') return err('The current game is still running.');
        if (!this.isHost(conn)) return err('Only the host can open a new game.');
        await this.openNewGame();
        return;
      }
      case 'respond': {
        if (!this.game || conn.seat == null) return err('You are not seated in this game.');
        const e = this.game.respond(conn.seat, m.id, m.resp);
        if (e) return err(e);
        return;
      }
      case 'allyGive': {
        if (!this.game || conn.seat == null) return;
        const e = this.game.allyGive(conn.seat, m.cards);
        if (e) return err(e);
        this.scheduleFlush();
        return;
      }
      case 'chat': {
        if (conn.seat == null) return err('Spectators cannot chat.');
        const e = await this.postChat(conn.seat, m.text, Array.isArray(m.to) ? m.to.slice(0, 8) : m.channel);
        if (e) return err(e);
        return;
      }
      case 'note': {
        const name = conn.seat != null ? room.seats[conn.seat].name : String(m.name || 'Spectator').slice(0, 20);
        const r = await this.meta('/notes/add', { text: m.text, name, room: room.code });
        if (r.error) return err(r.error);
        this.broadcast({ t: 'notes', notes: r.notes });
        return;
      }
      case 'noteDelete': {
        const r = await this.meta('/notes/del', { id: m.id });
        this.broadcast({ t: 'notes', notes: r.notes });
        return;
      }
      case 'rulebook': {
        const name = conn.seat != null ? room.seats[conn.seat].name : 'Spectator';
        const r = await this.meta(m.reset ? '/rulebook/reset' : '/rulebook/set', { text: m.text, name });
        if (r.error) return err(r.error);
        this.broadcast({ t: 'rulebook', rulebook: r.rulebook });
        return;
      }
    }
  }

  // A seat was removed: those after it move down one.
  reseat(removed) {
    for (const c of this.conns.values()) {
      if (c.seat === removed) { c.seat = null; c.token = null; } else if (c.seat > removed) c.seat--;
    }
    for (const [ws, c] of this.conns) this.send(ws, { t: 'hello', seat: c.seat, token: c.token, host: this.isHost(c) });
  }

  scheduleFlush() {
    this.mcp.changed();
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, 40);
  }

  // Per seat: is a browser open on it, or has it used MCP recently?
  connectedSeats(now) {
    const live = new Set([...this.conns.values()].map((c) => c.seat));
    return this.room.seats.map((_, i) => live.has(i) || this.mcp.isSeen(i, now));
  }

  flush() {
    const room = this.room;
    if (!room) return;
    const now = Date.now();
    const connected = this.connectedSeats(now);
    // Nothing happens in the room when an MCP player goes quiet, so come back to update the browsers.
    clearTimeout(this.presenceTimer);
    const lapse = this.conns.size ? this.mcp.nextLapse(now) : Infinity;
    if (lapse < Infinity) this.presenceTimer = setTimeout(() => this.scheduleFlush(), lapse - now);
    const roomInfo = {
      code: room.code, phase: room.phase, settings: room.settings, games: room.games, pausedAt: room.pausedAt ?? null,
      seats: room.seats.map((s, i) => ({ name: s.name, connected: connected[i], host: !!s.host })),
      spectators: [...this.conns.values()].filter((c) => c.seat == null).length,
    };
    for (const [ws, c] of this.conns) {
      if (this.game && room.phase !== 'lobby') {
        const v = this.game.view(c.seat);
        const log = v.log.filter((e) => e.i > c.lastLog);
        const chat = v.chat.filter((e) => e.i > c.lastChat);
        if (log.length) c.lastLog = log[log.length - 1].i;
        if (chat.length) c.lastChat = chat[chat.length - 1].i;
        delete v.log; delete v.chat;
        this.send(ws, { t: 'state', room: roomInfo, seat: c.seat, host: this.isHost(c), view: v, log, chat, now: Date.now() });
      } else {
        const chat = (room.lobbyChat || []).filter((e) => e.i > c.lastChat);
        if (chat.length) c.lastChat = chat[chat.length - 1].i;
        this.send(ws, { t: 'state', room: roomInfo, seat: c.seat, host: this.isHost(c), view: null, log: [], chat, now: Date.now() });
      }
    }
  }
}
