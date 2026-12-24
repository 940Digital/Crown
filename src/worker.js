// CROWN server: a Worker that serves the client and routes to Durable Objects.
//   Room (one per room code): lobby, seats, the live Game engine, WebSockets.
//   Meta (single global):     the shared notepad and the editable rulebook.
import { DurableObject } from 'cloudflare:workers';
import { Game } from './engine.js';
import { DEFAULT_RULEBOOK } from './rulebook.js';

const MIN_SEATS = 4;
const MAX_SEATS = 8;
const seatCount = (room) => Math.min(MAX_SEATS, Math.max(MIN_SEATS, Number(room.settings.seats) || MIN_SEATS));
// A room with nobody connected is wiped after this long. Long enough to survive a refresh or a dropped connection.
const EMPTY_GRACE_SEC = 300;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      // Whoever creates the room gets a secret host key; the room remembers it.
      const hostKey = crypto.randomUUID().replace(/-/g, '');
      for (let attempt = 0; attempt < 8; attempt++) {
        let code = '';
        for (let i = 0; i < 5; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        const r = await (await stub.fetch(new Request('https://room/init', { method: 'POST', body: JSON.stringify({ code, hostKey }) }))).json();
        if (r.ok) return json({ code, hostKey });
      }
      return json({ error: 'Could not create a room. Try again.' }, 503);
    }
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
    this.errors = 0;
    ctx.blockConcurrencyWhile(async () => {
      this.room = (await ctx.storage.get('room')) || null;
      const snap = await this.loadSnap();
      if (this.room && this.room.phase === 'playing' && snap && !snap.winner) {
        // chat is saved on every message, so scheming survives a restart even mid-turn
        withChat(snap, await ctx.storage.get('chat'));
        this.startEngine(snap, 'The server restarted. The game resumes from the last safe point; any move in progress was undone.');
      } else if (this.room && snap) {
        this.game = this.makeGame(snap);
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
  async markOccupied() {
    await this.ctx.storage.delete('emptySince');
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + this.graceMs);
  }
  async markEmpty() {
    await this.ctx.storage.put('emptySince', Date.now());
    await this.ctx.storage.setAlarm(Date.now() + this.graceMs);
  }
  async alarm() {
    const st = this.ctx.storage;
    const now = Date.now();
    if (this.conns.size) { await st.delete('emptySince'); await st.setAlarm(now + this.graceMs); return; }
    const since = await st.get('emptySince');
    // A room found empty with no record of when it emptied (a restart) still gets a full grace period.
    if (since == null) { await st.put('emptySince', now); await st.setAlarm(now + this.graceMs); return; }
    if (now - since < this.graceMs) { await st.setAlarm(since + this.graceMs); return; }
    await this.destroyRoom();
  }
  async destroyRoom() {
    this.destroyed = true;
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.game) this.game.cleanupPrompts();
    this.game = null; this.lastStable = null; this.room = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  makeGame(state) {
    const st = this.room.settings;
    return new Game(state, {
      responseMs: st.responseSec * 1000,
      turnMs: st.turnSec * 1000,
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
      this.room = { code, hostKey, phase: 'lobby', seats: [], settings: { responseSec: 120, turnSec: 300, mode: 'classic', seats: 4 }, created: Date.now(), games: 0 };
      await this.saveRoom();
      await this.markEmpty(); // nobody connected yet: wiped if the creator never shows up
      return json({ ok: true });
    }
    if (!this.room) {
      this.destroyed = false;
      this.room = { code: url.searchParams.get('code'), phase: 'lobby', seats: [], settings: { responseSec: 120, turnSec: 300, mode: 'classic', seats: 4 }, created: Date.now(), games: 0 };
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

  seatOf(token) { return token ? this.room.seats.findIndex((s) => s.token === token) : -1; }
  // The host is whoever created the room (holds its host key), or whoever sits in the host's seat.
  isHost(conn) {
    const room = this.room;
    if (!room || !conn) return false;
    if (room.hostKey && conn.hostKey === room.hostKey) return true;
    return conn.seat != null && !!(room.seats[conn.seat] && room.seats[conn.seat].host);
  }

  async onMessage(ws, data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    const conn = this.conns.get(ws);
    if (!conn) return;
    const room = this.room;
    const err = (msg) => this.send(ws, { t: 'error', msg });
    switch (m.t) {
      case 'hello': {
        const seat = this.seatOf(m.token);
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
        if (room.phase !== 'lobby') return err('The game has already started. You can watch as a spectator.');
        if (conn.seat != null) return err('You already have a seat.');
        const name = String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
        if (!name) return err('Enter a name.');
        if (room.seats.some((s) => s.name.toLowerCase() === name.toLowerCase())) return err('That name is taken in this room.');
        if (room.seats.length >= seatCount(room)) return err(`The table is full (${seatCount(room)} seats).`);
        const token = crypto.randomUUID().replace(/-/g, '');
        const noHostSeat = !room.seats.some((s) => s.host);
        // Rooms opened straight from a link (no creator) fall back to the first player seated.
        const host = noHostSeat && (this.isHost(conn) || !room.hostKey);
        room.seats.push({ name, token, joined: Date.now(), host });
        await this.saveRoom();
        conn.seat = room.seats.length - 1; conn.token = token;
        this.send(ws, { t: 'joined', seat: conn.seat, token });
        this.scheduleFlush();
        return;
      }
      case 'leave': {
        if (room.phase !== 'lobby' || conn.seat == null) return;
        const wasHost = room.seats[conn.seat].host;
        room.seats.splice(conn.seat, 1);
        if (wasHost && !room.hostKey && room.seats.length) room.seats[0].host = true;
        await this.saveRoom();
        this.reseat();
        this.scheduleFlush();
        return;
      }
      case 'kick': {
        if (room.phase !== 'lobby' || !this.isHost(conn)) return err('Only the host can remove players in the lobby.');
        if (!Number.isInteger(m.seat) || m.seat < 0 || m.seat >= room.seats.length || room.seats[m.seat].host) return;
        room.seats.splice(m.seat, 1);
        await this.saveRoom();
        this.reseat();
        this.scheduleFlush();
        return;
      }
      case 'settings': {
        if (!this.isHost(conn) || room.phase !== 'lobby') return err('Only the host can change settings in the lobby.');
        const r = Math.round(Number(m.responseSec)); const tt = Math.round(Number(m.turnSec));
        if (r >= 15 && r <= 600) room.settings.responseSec = r;
        if (tt >= 30 && tt <= 1800) room.settings.turnSec = tt;
        if (m.mode === 'classic' || m.mode === 'market') room.settings.mode = m.mode;
        if (m.seats != null) {
          const n = Number(m.seats);
          if (!Number.isInteger(n) || n < MIN_SEATS || n > MAX_SEATS) return err(`Pick ${MIN_SEATS} to ${MAX_SEATS} seats.`);
          if (n < room.seats.length) return err(`${room.seats.length} players are already seated. Remove someone before going down to ${n} seats.`);
          room.settings.seats = n;
        }
        await this.saveRoom();
        this.scheduleFlush();
        return;
      }
      case 'start': {
        if (!this.isHost(conn)) return err('Only the host (who created the room) can start.');
        if (room.phase !== 'lobby') return err('Already started.');
        if (room.seats.length !== seatCount(room)) return err(`This table has ${seatCount(room)} seats and ${room.seats.length} are filled. Fill every seat or lower the seat count.`);
        room.phase = 'playing';
        room.games++;
        await this.saveRoom();
        await this.ctx.storage.delete('chat');
        const state = Game.newState(room.seats.map((s) => s.name), (Date.now() ^ (Math.random() * 1e9)) >>> 0, { mode: room.settings.mode });
        for (const c of this.conns.values()) { c.lastLog = 0; c.lastChat = 0; }
        this.startEngine(state);
        await this.saveSnap(this.game.snapshot());
        this.scheduleFlush();
        return;
      }
      case 'newGame': {
        if (room.phase !== 'over') return err('The current game is still running.');
        if (!this.isHost(conn)) return err('Only the host can open a new game.');
        room.phase = 'lobby';
        this.game = null;
        await this.ctx.storage.delete('snap:n');
        await this.saveRoom();
        for (const c of this.conns.values()) { c.lastLog = 0; c.lastChat = 0; }
        this.broadcast({ t: 'reset' });
        this.scheduleFlush();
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
        if (!this.game) {
          // Lobby chat lives on the room itself
          room.lobbyChat = room.lobbyChat || [];
          const text = String(m.text || '').trim().slice(0, 400);
          if (!text) return;
          room.lobbyChat.push({ i: Date.now(), from: conn.seat, rec: null, text, at: Date.now(), t: 0 });
          room.lobbyChat = room.lobbyChat.slice(-100);
          await this.saveRoom();
          this.scheduleFlush();
          return;
        }
        const e = this.game.chat(conn.seat, m.text, Array.isArray(m.to) ? m.to.slice(0, 8) : m.channel);
        if (e) return err(e);
        if (!this.destroyed) await this.ctx.storage.put('chat', this.game.s.chat);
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

  reseat() {
    for (const c of this.conns.values()) {
      const s = this.seatOf(c.token);
      c.seat = s >= 0 ? s : null;
      if (s < 0) c.token = null;
    }
    for (const [ws, c] of this.conns) this.send(ws, { t: 'hello', seat: c.seat, token: c.token, host: this.isHost(c) });
  }

  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, 40);
  }

  flush() {
    const room = this.room;
    if (!room) return;
    const connected = new Set([...this.conns.values()].map((c) => c.seat).filter((s) => s != null));
    const roomInfo = {
      code: room.code, phase: room.phase, settings: room.settings, games: room.games,
      seats: room.seats.map((s, i) => ({ name: s.name, connected: connected.has(i), host: !!s.host })),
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
