// Tests for the MCP server.
//   node test/mcp.mjs                        in process: the real Worker and Durable Object classes on fake storage
//   node test/mcp.mjs http://localhost:8787  over HTTP against `npm run dev` (protocol, auth, mixed WebSocket + MCP, full bot game)
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createHmac } from 'node:crypto';
import { Game } from '../src/engine.js';
import { ROLES, CARD_KEYS } from '../src/cards.js';
import { TOOLS, checkWebhookUrl, checkSchema, safeEqual, sign, autoResponse, autoDue, DEFAULT_POLICY, turnOptions, promptOptions, getRules } from '../src/mcp.js';

const LIVE = process.argv[2] ? process.argv[2].replace(/\/$/, '') : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (a) => a[Math.floor(Math.random() * a.length)];
async function until(fn, what, ms = 5000) {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(10)) { const v = await fn(); if (v) return v; }
  throw new Error(`timed out: ${what}`);
}

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}\n${e.stack}`); }
}

// ---------------------------------------------------------------- the server under test
class Storage {
  constructor(d) { this.d = d; this.m = new Map(); this.at = null; this.timer = null; this.alarms = []; }
  async get(k) { return Array.isArray(k) ? new Map(k.filter((x) => this.m.has(x)).map((x) => [x, structuredClone(this.m.get(x))])) : structuredClone(this.m.get(k)); }
  async put(k, v) { if (typeof k === 'string') this.m.set(k, structuredClone(v)); else for (const [a, b] of Object.entries(k)) this.m.set(a, structuredClone(b)); }
  async delete(k) { for (const x of [].concat(k)) this.m.delete(x); }
  async list({ prefix = '' } = {}) { return new Map([...this.m].filter(([k]) => k.startsWith(prefix)).sort().map(([k, v]) => [k, structuredClone(v)])); }
  async getAlarm() { return this.at; }
  async setAlarm(t) { clearTimeout(this.timer); this.at = t; this.alarms.push(t); this.timer = setTimeout(() => { this.at = null; this.d.obj.alarm(); }, Math.max(0, t - Date.now())); this.timer.unref(); }
  async deleteAlarm() { clearTimeout(this.timer); this.at = null; }
  async deleteAll() { this.m.clear(); }
}
class Namespace {
  constructor(cls, env) { this.cls = cls; this.env = env; this.all = new Map(); }
  idFromName(n) { return n; }
  start(d) {
    d.gate = null;
    d.obj = new this.cls({ storage: d.storage, waitUntil() {}, blockConcurrencyWhile: (f) => { d.gate = f(); } }, this.env);
  }
  get(name) {
    if (!this.all.has(name)) { const d = { storage: null }; d.storage = new Storage(d); this.all.set(name, d); this.start(d); }
    const d = this.all.get(name);
    return { fetch: async (r) => { await d.gate; return d.obj.fetch(r); } };
  }
  // Drop the instance and start again from storage, like an eviction or a deploy.
  async restart(name) { const d = this.all.get(name); for (const w of (d.obj.game ? d.obj.game.waiters.values() : [])) clearTimeout(w.timer); d.obj.destroyed = true; this.start(d); await d.gate; return d.obj; }
}
let worker; let env;
if (!LIVE) {
  registerHooks({
    resolve: (s, c, next) => (s === 'cloudflare:workers' ? { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true } : next(s, c)),
  });
  const mod = await import('../src/worker.js');
  worker = mod.default;
  env = {};
  env.ROOM = new Namespace(mod.GameRoom, env); env.META = new Namespace(mod.Meta, env);
}
const http = (path, init) => (LIVE ? fetch(LIVE + path, init) : worker.fetch(new Request('https://crown.test' + path, init), env));
const obj = (code) => env.ROOM.all.get(code).obj;
const store = (code) => env.ROOM.all.get(code).storage;

const post = (body, headers = {}) => http('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
let nextId = 1;
const rpc = async (method, params, headers) => { const res = await post({ jsonrpc: '2.0', id: nextId++, method, params }, headers); return { status: res.status, body: await res.json() }; };
async function raw(name, args = {}, token = null, headers = {}) {
  const r = await rpc('tools/call', { name, arguments: args }, { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers });
  const res = r.body.result;
  return { status: r.status, error: r.body.error, isError: !!(res && res.isError), data: res ? JSON.parse(res.content[0].text) : null };
}
async function call(name, args, token) {
  const r = await raw(name, args, token);
  assert.equal(r.error, undefined, `${name}: ${JSON.stringify(r.error)}`);
  assert.equal(r.isError, false, `${name}: ${JSON.stringify(r.data)}`);
  return r.data;
}
async function table({ start = true, ...settings } = {}) {
  const { code, hostKey } = await call('create_room');
  await call('configure_room', { room: code, responseSec: 60, ...settings }, hostKey);
  const seats = [];
  for (let i = 0; i < (settings.seats || 4); i++) seats.push(await call('join_room', { room: code, name: `Bot ${i}` }));
  if (start) await call('start_game', { room: code }, hostKey);
  return { code, hostKey, t: seats.map((s) => s.token) };
}
// Give the engine an exact position, then let it ask the question we want to test.
function rig(code, fn) { const g = obj(code).game; fn(g.s, g); g.changed(); return g; }
const give = (s, p, ...keys) => { // replace a hand with these cards, taken from wherever they are
  s.actionDeck.push(...s.players[p].hand); s.players[p].hand = [];
  for (const key of keys) {
    const id = Object.keys(s.cards).find((x) => s.cards[x] === key && !s.players[p].hand.includes(x));
    assert.ok(id, `no ${key} in this game`);
    s.actionDeck = s.actionDeck.filter((x) => x !== id); s.roleDeck = s.roleDeck.filter((c) => c.harm !== id);
    s.players.forEach((pl) => { pl.hand = pl.hand.filter((x) => x !== id); });
    s.players[p].hand.push(id);
  }
  return s.players[p].hand;
};

// ---------------------------------------------------------------- a bot that only plays what validOptions lists
async function resolveOptions(o) {
  const target = (x) => (x && x.length ? pick(x) : undefined);
  switch (o.type) {
    case 'block': { const c = pick(o.card); return ['block', { card: c && c.id }]; }
    case 'guess': return ['guess_role', { role: pick(o.role) }];
    case 'offer': return ['offer', { accept: pick(o.accept) }];
    case 'giftOffer': return ['gift_offer', { accept: pick(o.accept) }];
    case 'forgedWill': return ['forged_will', { use: pick(o.use) }];
    case 'discard': return ['discard', { cards: o.cards.slice(0, o.count).map((c) => c.id), toDeck: pick(o.toDeck) }];
    case 'jesterDraw': return ['jester_draw', { source: pick(o.source) }];
    case 'assassin': return ['assassin', { target: pick(o.target) }];
    case 'betray': { const c = pick(o.card); return ['betray', { card: c && c.id }]; }
    case 'turn': {
      const a = o.actions; const moves = [];
      if (a.claim_crown) return ['claim_crown', {}];
      for (const p of a.play_card) {
        const m = { card: p.card };
        if (p.targets) m.targets = [0, 1, 2].map(() => pick(p.targets.from));
        if (p.a) { m.a = pick(p.a); m.b = pick(p.b.filter((x) => x !== m.a)); }
        if (p.target) m.target = target(p.target);
        if (p.name) m.name = pick(CARD_KEYS);
        if (Array.isArray(p.mode)) m.mode = pick(p.mode);
        else if (p.mode) {
          const k = pick(Object.keys(p.mode).filter((x) => p.mode[x].target.length)); const q = p.mode[k];
          m.mode = k; m.target = pick(q.target); if (q.give) m.give = q.give.from.slice(0, q.give.pick);
        }
        if (p.blade && Math.random() < 0.7) { m.blade = p.blade[0]; if (p.targets) m.bladeIndex = 1; }
        moves.push(['play_card', m]);
      }
      for (const card of a.discard_one || []) moves.push(['discard', { cards: [card] }]);
      if (a.plague) { const mode = pick(a.plague.mode.filter((x) => x !== 'give' || a.plague.target.length)); moves.push(['plague', mode === 'give' ? { mode, target: pick(a.plague.target) } : { mode }]); }
      for (const u of a.use_role_ability || []) {
        if (u.copy) { if (u.copy.length) moves.push(['use_role_ability', { ability: u.ability, copy: pick(u.copy) }]); }
        else if (Array.isArray(u.mode)) { if (u.target.length) moves.push(['use_role_ability', { ability: u.ability, target: pick(u.target), mode: pick(u.mode) }]); }
        else if (u.mode) { if (u.mode.offer.target.length) moves.push(['use_role_ability', { ability: u.ability, mode: 'offer', target: pick(u.mode.offer.target) }]); }
        else moves.push(['use_role_ability', { ability: u.ability }]);
      }
      if (a.give && Math.random() < 0.3) moves.push(['give', { to: pick(a.give.to), cards: [pick(a.give.cards)] }]);
      if (a.reveal && Math.random() < 0.1) moves.push(['reveal', {}]);
      if (a.end_turn && (!moves.length || Math.random() < 0.4)) return ['end_turn', {}];
      assert.ok(moves.length, `no legal move listed: ${JSON.stringify(a)}`);
      return pick(moves);
    }
  }
}
async function playBot(room, token, stats, auto) {
  // Only one bot per table lets the server pass for it: each of those waits at least a second.
  if (auto) await call('set_auto_policy', { room, delayMinSec: 1, delayMaxSec: 1, autoPassNoForgedWill: false }, token);
  let st = await call('get_state', { room }, token);
  for (let n = 0; n < 5000; n++) {
    if (st.phase === 'over') return st;
    const pr = st.prompts && st.prompts[0];
    if (pr && !(auto && ['block', 'betray'].includes(pr.type) && !pr.options.length)) {
      // An empty answer is always refused, and the refusal lists what is legal.
      const no = await raw('respond_prompt', { room, id: pr.id, resp: { type: '?' } }, token);
      assert.equal(no.data.ok, false);
      if (no.data.validOptions) {
        const [tool, args] = await resolveOptions(no.data.validOptions);
        const r = await raw(tool, { room, ...args }, token);
        stats.calls++;
        if (r.isError && !/no longer open|no open|Mistrust/.test(r.data.error)) throw new Error(`${tool} ${JSON.stringify(args)} refused: ${r.data.error}\n${JSON.stringify(no.data.validOptions)}`);
        if (!r.isError && r.data.delta.prompts.length) { st = { ...r.data.delta, seq: r.data.seq }; continue; }
        if (r.isError) { st = await call('get_state', { room }, token); continue; }
        st = { seq: r.data.seq };
      }
    }
    st = await call('wait_for_event', { room, since_seq: st.seq, timeout_sec: 20 }, token);
    // A wait may only run out for someone with nothing to do (out of the game, say).
    if (st.event === 'timeout') assert.ok(!st.prompts.length || auto, `missed wake-up: ${JSON.stringify(st)}`);
    stats.events[st.event] = (stats.events[st.event] || 0) + 1;
  }
  throw new Error('bot never finished');
}

// ================================================================ protocol (both modes)
await test('initialize, ping, notifications and tools/list', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.status, 200); assert.equal(init.body.result.protocolVersion, '2025-06-18'); assert.ok(init.body.result.capabilities.tools);
  assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26' })).body.result.protocolVersion, '2025-03-26');
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-06-18');
  assert.deepEqual((await rpc('ping')).body.result, {});
  const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202); assert.equal(await note.text(), '');
  const names = (await rpc('tools/list')).body.result.tools.map((t) => t.name);
  for (const n of ['create_room', 'join_room', 'reconnect', 'leave_room', 'configure_room', 'start_game', 'new_game', 'get_state', 'get_log', 'get_chat', 'get_rules', 'wait_for_event', 'respond_prompt',
    'play_card', 'end_turn', 'block', 'guess_role', 'forged_will', 'betray', 'discard', 'offer', 'gift_offer', 'jester_draw', 'assassin', 'use_role_ability', 'reveal', 'give', 'plague', 'claim_crown', 'ally_give',
    'send_chat', 'set_auto_policy', 'register_webhook', 'unregister_webhook']) assert.ok(names.includes(n), n);
  assert.equal(JSON.stringify(TOOLS).toLowerCase().includes('intercept'), false);
});
await test('HTTP and JSON-RPC errors', async () => {
  for (const method of ['GET', 'DELETE']) assert.equal((await http('/api/mcp', { method })).status, 405);
  assert.equal((await (await post('{nope')).json()).error.code, -32700);
  assert.equal((await (await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).json()).error.code, -32600);
  assert.equal((await (await post('null')).json()).error.code, -32600);
  assert.equal((await rpc('nope')).body.error.code, -32601);
  assert.equal((await rpc('tools/call', { name: 'constructor' })).body.error.code, -32602);
  assert.equal((await post('x', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x: 'y'.repeat(70000) } }))).status, 413);
  assert.equal((await rpc('ping', {}, { 'mcp-protocol-version': 'bogus' })).status, 400);
  // a tool sent as a notification must not run
  assert.equal((await post({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'create_room' } })).status, 202);
  const bad = await raw('get_rules', { nope: 1 });
  assert.equal(bad.isError, true); assert.match(bad.data.error, /Unknown argument/);
});
await test('a room that does not exist is rejected and never created', async () => {
  for (const [tool, args, tok] of [['join_room', { name: 'A' }], ['get_state', {}, 'x'], ['configure_room', {}, 'x']]) {
    const r = await raw(tool, { room: 'ZZZZQ', ...args }, tok);
    if (!tok) { assert.equal(r.status, 200); assert.equal(r.isError, true); assert.equal(r.data.error, 'Room not found.'); }
    else { assert.equal(r.status, 401); assert.equal(r.data, null); }
  }
  assert.equal((await raw('get_state', { room: 'ZZZZQ' })).status, 401);
  // a bad token gets exactly the same answer whether or not the room exists
  const { code } = await call('create_room');
  for (const tool of ['get_state', 'reconnect', 'start_game', 'configure_room']) assert.deepEqual(await raw(tool, { room: 'ZZZZQ' }, 'bad'), await raw(tool, { room: code }, 'bad'), tool);
  if (!LIVE) { assert.equal(store('ZZZZQ').m.size, 0); assert.equal(store('ZZZZQ').at, null); }
  assert.match((await raw('join_room', { name: 'A' })).data.error, /room code/);
  assert.match((await raw('join_room', { room: '../x', name: 'A' })).data.error, /room code/);
});
await test('seat and host auth are strict and separate', async () => {
  const { code, hostKey, t } = await table({ start: false });
  const denied = async (tool, tok, args = {}) => { const r = await raw(tool, { room: code, ...args }, tok); assert.equal(r.status, 401, tool); assert.ok(r.error); };
  await denied('get_state', null); await denied('get_state', 'wrong'); await denied('get_state', hostKey);
  await denied('start_game', null); await denied('start_game', 'wrong'); await denied('start_game', t[0]); await denied('configure_room', t[0], { seats: 5 }); await denied('new_game', t[0]);
  // never from the query string or the arguments
  const q = await http(`/api/mcp?token=${t[0]}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_state', arguments: { room: code } } }) });
  assert.equal(q.status, 401);
  assert.equal((await raw('get_state', { room: code, token: t[0] }, t[0])).isError, true);
  // code from the header, any case
  const h = await raw('reconnect', {}, t[2], { 'x-crown-room': ` ${code.toLowerCase()} ` });
  assert.deepEqual(h.data, { seat: 2, phase: 'lobby' });
});
await test('lobby rules match the WebSocket ones', async () => {
  const { code, hostKey, t } = await table({ start: false });
  const refuse = async (tool, args, tok, re) => { const r = await raw(tool, { room: code, ...args }, tok); assert.equal(r.isError, true); assert.match(r.data.error, re); };
  await refuse('join_room', { name: 'Late' }, null, /full/);
  await refuse('configure_room', { seats: 9 }, hostKey, /between/);
  await refuse('configure_room', { responseSec: 5 }, hostKey, /between/);
  await call('leave_room', { room: code }, t[1]);
  assert.equal((await raw('get_state', { room: code }, t[1])).status, 401);
  assert.equal((await call('reconnect', { room: code }, t[2])).seat, 1);
  await refuse('start_game', {}, hostKey, /4 seats and 3/);
  await refuse('join_room', { name: ' bot 0 ' }, null, /taken/);
  await refuse('new_game', {}, hostKey, /still running/);
  await refuse('send_chat', { text: 'psst', to: [0] }, t[0], /public/);
  await call('join_room', { room: code, name: 'Eve' });
  await call('start_game', { room: code }, hostKey);
  await refuse('start_game', {}, hostKey, /Already/);
  await refuse('leave_room', {}, t[0], /lobby/);
  await refuse('join_room', { name: 'Zed' }, null, /already started/);
});
await test('get_rules', async () => {
  const idx = await call('get_rules');
  assert.deepEqual(idx.roles, ROLES); assert.ok(idx.sections.includes('Blocking')); assert.ok(JSON.stringify(idx).length < 2000);
  assert.equal((await call('get_rules', { key: 'poison cup' })).key, 'poisonCup');
  assert.equal((await call('get_rules', { key: 'knight' })).role, 'Knight');
  assert.match((await call('get_rules', { key: 'Black Market mode' })).text, /Gifts/);
  assert.equal((await raw('get_rules', { key: 'zzz' })).isError, true);
  assert.equal(getRules('constructor'), null);
});
await test('get_state is slim and leaks nothing; cursors page through log and chat', async () => {
  const { code, hostKey, t } = await table();
  const st = await call('get_state', { room: code }, t[0]);
  const text = JSON.stringify(st);
  for (const secret of [...t, hostKey]) assert.ok(!text.includes(secret));
  for (const k of ['log', 'chat', 'token', 'hostKey']) assert.ok(!Object.hasOwn(st, k), k);
  assert.ok(!/"(token|hostKey|hand|secret|vis)":/.test(text)); assert.ok(text.length < 6000, `${text.length} bytes`);
  assert.equal(st.myHand.length, 3); assert.equal(st.players.filter((p) => p.role).length, 1); assert.equal(st.players[0].role, st.myRole);
  for (const k of ['phase', 'settings', 'me', 'myLimit', 'used', 'rebelDraw', 'legal', 'prompts', 'waiting', 'players', 'seats', 'decks', 'deadRoles', 'crown', 'turn', 'seq', 'over', 'winner', 'deadlineMs', 'logCursor', 'chatCursor']) assert.ok(Object.hasOwn(st, k), k);
  // log: page two at a time, and see only my own private lines
  let since = 0; const seen = [];
  for (;;) { const p = await call('get_log', { room: code, since, limit: 2 }, t[0]); if (!p.entries.length) { assert.equal(p.next_cursor, since); break; } assert.ok(p.entries.every((e) => e.i > since)); seen.push(...p.entries); since = p.next_cursor; }
  assert.equal(since, st.logCursor);
  assert.equal(seen.filter((e) => e.private).length, 2); assert.ok(!JSON.stringify(seen).includes('"vis"'));
  assert.equal((await raw('get_log', { room: code, limit: 101 }, t[0])).isError, true);
  // chat: table, private, and who can read what
  await call('send_chat', { room: code, text: 'hello all' }, t[0]);
  await call('send_chat', { room: code, text: 'just us', to: [2] }, t[0]);
  const texts = async (i) => (await call('get_chat', { room: code }, t[i])).entries.map((e) => e.text);
  assert.deepEqual(await texts(2), ['hello all', 'just us']); assert.deepEqual(await texts(1), ['hello all']);
  const one = await call('get_chat', { room: code, limit: 1 }, t[2]);
  assert.deepEqual((await call('get_chat', { room: code, since: one.next_cursor }, t[2])).entries.map((e) => e.text), ['just us']);
  assert.match((await raw('send_chat', { room: code, text: 'x', to: 'allies' }, t[0])).data.error, /no allies/);
  assert.equal((await raw('send_chat', { room: code, text: 'x', to: [7] }, t[0])).isError, true);
});
await test('wait_for_event: timeout, chat filter, supersede, phase change', async () => {
  const { code, hostKey, t } = await table({ start: false });
  let st = await call('get_state', { room: code }, t[0]);
  const phase = call('wait_for_event', { room: code, since_seq: st.seq, timeout_sec: 20 }, t[0]);
  await sleep(100); await call('start_game', { room: code }, hostKey);
  assert.equal((await phase).event, 'phase');
  st = await call('get_state', { room: code }, t[0]);
  const idle = [0, 1, 2, 3].find((i) => i !== st.turn.player); const mover = st.turn.player;
  st = await call('get_state', { room: code }, t[idle]);
  assert.equal((await call('wait_for_event', { room: code, since_seq: st.seq, timeout_sec: 0 }, t[idle])).event, 'timeout');
  const first = call('wait_for_event', { room: code, since_seq: st.seq, timeout_sec: 20 }, t[idle]);
  await sleep(100);
  const second = call('wait_for_event', { room: code, since_seq: st.seq, timeout_sec: 20, filter: 'dm' }, t[idle]);
  assert.equal((await first).event, 'superseded');
  await sleep(100);
  await call('send_chat', { room: code, text: 'table talk' }, t[mover]); // filtered out
  await call('send_chat', { room: code, text: 'secret', to: [idle] }, t[mover]);
  const got = await second;
  assert.equal(got.event, 'chat'); assert.deepEqual(got.chat.map((c) => c.text), ['secret']);
  // already satisfied: answers at once. A prompt already shown does not fire again.
  assert.equal((await call('wait_for_event', { room: code, since_seq: 0, timeout_sec: 20 }, t[idle])).event, 'chat');
  st = await call('get_state', { room: code }, t[mover]);
  assert.equal((await call('wait_for_event', { room: code, since_seq: st.seq, timeout_sec: 0 }, t[mover])).event, 'timeout');
  assert.equal((await call('wait_for_event', { room: code, since_seq: st.seq - 1, timeout_sec: 0 }, t[mover])).event, 'prompt');
});
await test('errors carry validOptions', async () => {
  const { code, t } = await table();
  const { turn, prompts: [mine] } = await call('get_state', { room: code }, t[0]).then(async (s) => (s.prompts.length ? s : call('get_state', { room: code }, t[s.turn.player])));
  const r = await raw('play_card', { room: code, card: 'nope' }, t[turn.player]);
  assert.equal(r.isError, true); assert.equal(r.data.ok, false); assert.equal(r.data.validOptions.id, mine.id); assert.ok(Array.isArray(r.data.validOptions.actions.play_card));
  const other = await raw('respond_prompt', { room: code, id: mine.id, resp: { type: 'endTurn' } }, t[(turn.player + 1) % 4]);
  assert.match(other.data.error, /another player/); assert.equal(other.data.validOptions, null);
  assert.match((await raw('block', { room: code, card: null }, t[turn.player])).data.error, /no open block/);
});
const games = LIVE ? [['market', 4]] : [['classic', 4], ['market', 4], ['classic', 8], ['market', 6]];
await Promise.all(games.map(([mode, seats]) => test(`${seats} MCP bots play a full ${mode} game`, async () => {
  const { code, hostKey, t } = await table({ mode, seats });
  const stats = { calls: 0, events: {} };
  const ends = await Promise.all(t.map((tok, i) => playBot(code, tok, stats, i === 0)));
  assert.ok(ends.every((e) => e.phase === 'over' && e.winner)); console.log(`     ${mode} ${seats}: ${stats.calls} actions, events ${JSON.stringify(stats.events)}`);
  await call('new_game', { room: code }, hostKey);
  assert.equal((await call('get_state', { room: code }, t[0])).phase, 'lobby');
})));

if (LIVE) {
  await test('WebSocket players and MCP players share a table', async () => {
    const { code, hostKey } = await (await fetch(`${LIVE}/api/rooms`, { method: 'POST' })).json();
    const ws = new WebSocket(`${LIVE.replace(/^http/, 'ws')}/api/rooms/${code}/ws`);
    const got = []; ws.onmessage = (e) => got.push(JSON.parse(e.data));
    await new Promise((r) => { ws.onopen = r; });
    const say = (m) => ws.send(JSON.stringify(m));
    const state = () => got.findLast((m) => m.t === 'state');
    say({ t: 'hello', token: null, hostKey }); say({ t: 'join', name: 'Human' });
    await until(() => got.some((m) => m.t === 'joined'), 'ws join');
    const t = []; for (const name of ['A', 'B', 'C']) t.push((await call('join_room', { room: code, name })).token);
    await until(() => state()?.room.seats.length === 4, 'seats on ws');
    assert.equal(state().room.seats[0].host, true); // the join right behind hello still counted as the host's
    await until(() => state().room.seats.every((s) => s.connected), 'MCP players shown as connected');
    assert.deepEqual(Object.keys(state()).sort(), ['chat', 'host', 'log', 'now', 'room', 'seat', 't', 'view']);
    assert.deepEqual(Object.keys(state().room.seats[1]).sort(), ['connected', 'host', 'name']);
    say({ t: 'start' });
    await until(() => state()?.view, 'ws start');
    assert.ok(state().log.length);
    await call('send_chat', { room: code, text: 'hi human' }, t[0]);
    await until(() => got.some((m) => m.t === 'state' && m.chat.some((c) => c.text === 'hi human')), 'mcp chat on ws');
    say({ t: 'chat', text: 'hi bots', channel: 'all' });
    await until(async () => (await call('get_chat', { room: code }, t[1])).entries.some((e) => e.text === 'hi bots'), 'ws chat on mcp');
    say({ t: 'respond', id: 'q0', resp: {} });
    await until(() => got.some((m) => m.t === 'error' && /no longer open/.test(m.msg)), 'ws error');
    ws.close();
  });
}

// ================================================================ in process only
if (!LIVE) {
  await test('webhook URL checks', () => {
    for (const u of ['http://example.com', 'ftp://example.com', 'nope', 'https://localhost', 'https://localhost./x', 'https://a.localhost', 'https://printer.local', 'https://intranet', 'https://user:pw@example.com',
      'https://0.0.0.0', 'https://10.1.2.3', 'https://127.0.0.1', 'https://127.1', 'https://2130706433', 'https://0x7f.0.0.1', 'https://169.254.169.254', 'https://172.16.0.1', 'https://172.31.255.255', 'https://192.168.1.1', 'https://100.64.0.1', 'https://224.0.0.1',
      'https://[::1]', 'https://[::]', 'https://[fc00::1]', 'https://[fd12:3456::1]', 'https://[fe80::1]', 'https://[febf::1]', 'https://[::ffff:127.0.0.1]', 'https://[::ffff:8.8.8.8]', 'https://[0:0:0:0:0:ffff:a00:1]', 'https://[64:ff9b::7f00:1]', 'https://[2002:7f00:1::]']) assert.ok(checkWebhookUrl(u).error, u);
    for (const u of ['https://example.com/hook', 'https://hooks.example.com:8443/a?b=c', 'https://8.8.8.8/x', 'https://172.32.0.1', 'https://[2606:4700::1111]/x']) assert.ok(checkWebhookUrl(u).url, u);
  });
  await test('helpers: constant-time compare, signature, schema, delay', async () => {
    assert.equal(await safeEqual('abc', 'abc'), true);
    for (const [a, b] of [['abc', 'abd'], ['abc', 'abcd'], ['', ''], [undefined, undefined], [null, 'a']]) assert.equal(await safeEqual(a, b), false);
    assert.equal(await sign('s3cret', '{"a":1}'), createHmac('sha256', 's3cret').update('{"a":1}').digest('hex'));
    assert.equal(checkSchema({ type: ['string', 'null'] }, null), null); assert.match(checkSchema({ type: 'integer' }, 1.5), /integer/);
    const P = DEFAULT_POLICY;
    assert.equal(P.autoEndTurnOnlyDefense, false); assert.ok(!Object.keys(P).some((k) => /intercept/i.test(k)));
    assert.equal(autoDue(1000, 1e6, P, () => 0), 4000); assert.equal(autoDue(1000, 1e6, P, () => 1), 9000);
    assert.equal(autoDue(1000, 5000, P, () => 1), 4000); assert.equal(autoDue(1000, 1200, P, () => 1), 1000);
  });
  await test('auto-pass only when there is nothing to choose', () => {
    const g = new Game(Game.newState(['a', 'b', 'c', 'd'], 7)); const s = g.s; const p = s.turn.player; const q = (p + 1) % 4;
    const all = { ...DEFAULT_POLICY, autoEndTurnOnlyDefense: true };
    s.turn.stage = 'main';
    assert.deepEqual(autoResponse(g, { type: 'block', player: q, options: [] }, all), { card: null });
    assert.equal(autoResponse(g, { type: 'block', player: q, options: ['c1'] }, all), null);
    assert.equal(autoResponse(g, { type: 'block', player: q, options: [] }, { ...all, autoPassNoDefense: false }), null);
    assert.equal(autoResponse(g, { type: 'block', player: q, options: [] }, undefined), null);
    assert.deepEqual(autoResponse(g, { type: 'betray', player: q, options: [] }, all), { card: null });
    assert.equal(autoResponse(g, { type: 'betray', player: q, options: ['c1'] }, all), null);
    give(s, q, 'forgedWill'); assert.equal(autoResponse(g, { type: 'forgedWill', player: q }, all), null);
    give(s, q, 'strike'); assert.deepEqual(autoResponse(g, { type: 'forgedWill', player: q }, all), { use: false });
    for (const type of ['guess', 'offer', 'giftOffer', 'discard', 'jesterDraw', 'assassin']) assert.equal(autoResponse(g, { type, player: q, options: [] }, all), null);
    const turn = { type: 'turn', player: p };
    give(s, p, 'guard', 'dodge'); assert.deepEqual(autoResponse(g, turn, all), { type: 'endTurn' }); assert.equal(autoResponse(g, turn, DEFAULT_POLICY), null);
    give(s, p); assert.deepEqual(autoResponse(g, turn, all), { type: 'endTurn' });
    for (const k of ['strike', 'forgedWill', 'load', 'plague', 'frenzy']) { give(s, p, 'guard', k); assert.equal(autoResponse(g, turn, all), null, k); }
    give(s, p, 'guard'); s.players[p].role = 'Spymaster'; s.players[p].revealed = true; assert.equal(autoResponse(g, turn, all), null);
    s.players[p].used = ['Spymaster']; assert.ok(autoResponse(g, turn, all));
  });
  await test('every listed option is accepted by the engine', () => {
    let n = 0;
    for (let i = 0; i < 400; i++) {
      const g = new Game(Game.newState(['a', 'b', 'c', 'd', 'e'], 50 + i, { mode: i % 2 ? 'market' : 'classic' })); const s = g.s; const p = s.turn.player;
      s.turn.stage = 'main';
      for (let k = 0; k < 6; k++) { s.players[p].hand.push(s.actionDeck.pop()); }
      if (i % 5 === 0) { const h = s.roleDeck.find((c) => c.harm); s.roleDeck = s.roleDeck.filter((c) => c !== h); s.players[p].hand.push(h.harm); }
      if (i % 3 === 0) s.players[p].revealed = true;
      if (i % 4 === 0) s.players[(p + 1) % 5].revealed = true;
      if (i % 4 === 0 && !g.market) s.alliances.push({ a: p, b: (p + 2) % 5, forcedBy: i % 8 ? null : (p + 2) % 5, trust: false });
      const ok = (a) => { n++; const e = g.checkAction(p, a); if (e && !/Mistrust/.test(e)) assert.fail(`${JSON.stringify(a)}: ${e}`); };
      const o = turnOptions(g, p);
      if (o.end_turn) ok({ type: 'endTurn' }); if (o.reveal) ok({ type: 'reveal' });
      for (const c of o.play_card) {
        const base = { type: 'play', card: c.card, ...(c.blade ? { blade: c.blade[0], bladeIndex: 2 } : {}) };
        if (c.targets) ok({ ...base, targets: [0, 1, 2].map((x) => c.targets.from[x % c.targets.from.length]) });
        else if (c.a) ok({ ...base, a: c.a[0], b: c.b[1] });
        else if (Array.isArray(c.mode)) c.mode.forEach((mode) => ok({ ...base, mode }));
        else if (c.mode) for (const [mode, m] of Object.entries(c.mode)) m.target.forEach((target) => ok({ ...base, mode, target, give: m.give && m.give.from.slice(0, m.give.pick) }));
        else if (c.target) c.target.forEach((target) => ok({ ...base, target, name: 'strike' }));
        else ok(base);
      }
      for (const u of o.use_role_ability || []) {
        if (u.copy) u.copy.forEach((copy) => ok({ type: 'ability', ability: u.ability, copy }));
        else if (Array.isArray(u.mode)) u.target.forEach((target) => u.mode.forEach((mode) => ok({ type: 'ability', ability: u.ability, target, mode })));
        else if (u.mode) for (const [mode, m] of Object.entries(u.mode)) m.target.forEach((target) => ok({ type: 'ability', ability: u.ability, mode, target }));
        else ok({ type: 'ability', ability: u.ability });
      }
      if (o.plague) o.plague.mode.forEach((mode) => ok({ type: 'plague', mode, target: (o.plague.target || [])[0] }));
      if (o.give) o.give.to.forEach((to) => ok({ type: 'give', to, cards: [o.give.cards[0]] }));
    }
    assert.ok(n > 3000);
    assert.deepEqual(promptOptions(new Game(Game.newState(['a', 'b', 'c', 'd'], 1)), { id: 'q1', type: 'assassin', player: 0, options: [1, 2] }).target, [null, 1, 2]);
  });

  // attacker strikes target; returns the block prompt
  async function strike(code, t, targetHand) {
    const g = obj(code).game; const p = g.s.turn.player; const q = (p + 1) % g.s.n;
    let card; rig(code, (s) => { [card] = give(s, p, 'strike'); give(s, q, ...targetHand); });
    await call('play_card', { room: code, card, target: q }, t[p]);
    return { p, q, pr: g.s.prompts.find((x) => x.type === 'block') };
  }
  await test('auto-pass waits a random delay on the alarm, ahead of cleanup, and does not wake the player', async () => {
    const { code, t } = await table();
    for (const tok of t) await call('set_auto_policy', { room: code, delayMinSec: 1, delayMaxSec: 1.2 }, tok);
    const t0 = Date.now(); const { p, q, pr } = await strike(code, t, ['foresight']);
    const [e] = store(code).m.get('mcp:auto');
    assert.deepEqual(Object.keys(e).sort(), ['due', 'promptId', 'resp', 'seat']); assert.equal(e.seat, q); assert.equal(e.promptId, pr.id); assert.deepEqual(e.resp, { card: null });
    assert.ok(e.due - t0 >= 1000 && e.due - t0 < 1400); assert.equal(store(code).at, e.due); assert.ok(obj(code).cleanupAt > e.due + 60000);
    assert.equal((await call('wait_for_event', { room: code, since_seq: obj(code).game.s.seq - 1, timeout_sec: 0 }, t[q])).event, 'timeout');
    const w = await call('wait_for_event', { room: code, since_seq: obj(code).game.s.seq, timeout_sec: 5 }, t[p]);
    assert.equal(w.event, 'prompt'); assert.equal(w.prompts[0].type, 'guess'); assert.ok(Date.now() - t0 >= 1000);
    assert.equal(store(code).m.has('mcp:auto'), false); await until(() => store(code).at === obj(code).mcp.keepAt, 'alarm back to keep-alive');
  });
  await test('auto-pass never fires with an option, and is dropped if the player answers first', async () => {
    const a = await table(); for (const tok of a.t) await call('set_auto_policy', { room: a.code, delayMinSec: 1, delayMaxSec: 1 }, tok);
    const s1 = await strike(a.code, a.t, ['guard']);
    assert.equal(obj(a.code).mcp.auto.length, 0);
    const b = await table(); for (const tok of b.t) await call('set_auto_policy', { room: b.code, delayMinSec: 1, delayMaxSec: 1 }, tok);
    const s2 = await strike(b.code, b.t, ['foresight']);
    assert.equal(obj(b.code).mcp.auto.length, 1);
    await call('block', { room: b.code, card: null }, b.t[s2.q]);
    assert.equal(obj(b.code).mcp.auto.length, 0); assert.equal(store(b.code).m.has('mcp:auto'), false);
    await sleep(1300);
    assert.ok(obj(a.code).game.s.prompts.some((x) => x.id === s1.pr.id), 'still waiting for the player');
  });
  await test('auto end of turn is called off when an ally hands over a playable card', async () => {
    const { code, t } = await table(); const g = obj(code).game; const p = g.s.turn.player; const ally = (p + 1) % 4; let card;
    await call('set_auto_policy', { room: code, autoEndTurnOnlyDefense: true, delayMinSec: 1, delayMaxSec: 1 }, t[p]);
    rig(code, (s) => { give(s, p, 'guard'); [card] = give(s, ally, 'strike'); s.alliances.push({ a: p, b: ally, forcedBy: null, trust: false }); });
    await until(() => obj(code).mcp.auto.length === 1, 'auto end turn planned');
    assert.equal((await raw('ally_give', { room: code, cards: [card, card] }, t[ally])).isError, true);
    await call('ally_give', { room: code, cards: [card] }, t[ally]);
    assert.equal(obj(code).mcp.auto.length, 0);
    await sleep(1200); assert.equal(g.s.turn.player, p);
  });
  await test('keep-alive runs only for a game in progress with MCP players and no WebSocket', async () => {
    const { code, hostKey, t } = await table({ start: false }); const r = obj(code); const s = store(code);
    assert.equal(s.at, r.cleanupAt, 'not in the lobby');
    await call('start_game', { room: code }, hostKey); await until(() => s.at === r.mcp.keepAt, 'keep-alive set');
    const first = s.at; assert.ok(first - Date.now() > 25000 && first - Date.now() <= 30000);
    await call('get_state', { room: code }, t[0]); assert.equal(s.at, first, 'calls do not rewrite the alarm');
    const { n } = r.game.s.turn; r.mcp.keepAt = 0; await r.alarm();
    assert.ok(s.at === r.mcp.keepAt && s.at - Date.now() > 25000, 'set again'); assert.equal(r.game.s.turn.n, n);
    const ws = { send() {} }; r.conns.set(ws, { seat: null }); await r.markOccupied(); assert.equal(s.at, r.cleanupAt, 'a WebSocket is enough');
    r.conns.delete(ws); await r.markEmpty(); assert.equal(s.at, r.mcp.keepAt);
    r.mcp.seen.clear(); r.scheduleNextAlarm(); assert.equal(s.at, r.cleanupAt, 'not without MCP players');
    await call('get_state', { room: code }, t[0]); assert.equal(s.at, r.mcp.keepAt);
    rig(code, (st, g) => { try { g.win([0], 'done'); } catch { /* GameOver */ } }); await until(() => s.at === r.cleanupAt, 'stops at game over');
  });
  await test('restart: stale auto-passes are dropped, waits resync, policy and seats survive', async () => {
    const { code, t } = await table();
    for (const tok of t) await call('set_auto_policy', { room: code, delayMinSec: 1, delayMaxSec: 1 }, tok);
    const { q } = await strike(code, t, ['foresight']);
    const { seq } = obj(code).game.s; const old = obj(code).game;
    // planted: an entry whose id will be reused by a different prompt after the restart
    await store(code).put('mcp:auto', [{ seat: old.s.turn.player, promptId: 'q1', due: 0, resp: { type: 'endTurn' } }]);
    const again = await env.ROOM.restart(code);
    assert.equal(again.mcp.auto.length, 0); assert.equal(again.mcp.policy.size, 4);
    const { player, n } = again.game.s.turn;
    const w = await call('wait_for_event', { room: code, since_seq: seq + 50, timeout_sec: 20 }, t[q]);
    assert.equal(w.event, 'resync'); assert.ok(w.seq < seq + 50);
    assert.equal((await call('wait_for_event', { room: code, since_seq: seq + 50, timeout_sec: 20 }, t[player])).event, 'prompt');
    await again.alarm(); assert.deepEqual([again.game.s.turn.player, again.game.s.turn.n], [player, n]);
  });
  await test('leaving the lobby moves policy, webhook and presence with the right player', async () => {
    const { code, t } = await table({ start: false });
    await call('set_auto_policy', { room: code, delayMinSec: 2 }, t[2]);
    await call('register_webhook', { room: code, url: 'https://hook.test/two', secret: 'topsecret2' }, t[2]);
    await call('register_webhook', { room: code, url: 'https://hook.test/one', secret: 'topsecret1' }, t[1]);
    await call('leave_room', { room: code }, t[1]);
    const m = obj(code).mcp;
    assert.equal(m.hooks.get(1).url, 'https://hook.test/two'); assert.equal(m.hooks.size, 1); assert.equal(m.policy.get(1).delayMinSec, 2);
    assert.equal(store(code).m.get('mcp:hook:1').url, 'https://hook.test/two'); assert.equal(store(code).m.has('mcp:hook:2'), false); assert.equal(store(code).m.has('mcp:policy:2'), false);
    assert.ok(!JSON.stringify(await call('get_state', { room: code }, t[2])).includes('topsecret'));
  });

  const realFetch = globalThis.fetch; let hits = []; let answer = () => 200;
  globalThis.fetch = async (url, init) => { hits.push({ url, ...init, at: Date.now() }); return new Response(null, { status: answer(), headers: { location: 'https://10.0.0.1/' } }); };
  await test('webhooks: signed, minimal, only for what the seat may know', async () => {
    const { code, t } = await table(); hits = []; const p = obj(code).game.s.turn.player; const q = (p + 1) % 4; const r = (p + 2) % 4;
    assert.equal((await raw('register_webhook', { room: code, url: 'https://10.0.0.1/', secret: 'longenough' }, t[q])).isError, true);
    assert.equal((await raw('register_webhook', { room: code, url: 'https://hook.test/', secret: 'short' }, t[q])).isError, true);
    const out = await call('register_webhook', { room: code, url: 'https://hook.test/q', secret: 'longenough' }, t[q]);
    assert.ok(!JSON.stringify(out).includes('longenough'));
    await call('register_webhook', { room: code, url: 'https://hook.test/r', secret: 'longenough', events: ['chat'] }, t[r]);
    await strike(code, t, ['guard']); await until(() => hits.length === 1, 'prompt webhook');
    const h = hits[0]; const body = JSON.parse(h.body);
    assert.equal(h.url, 'https://hook.test/q'); assert.equal(h.redirect, 'manual'); assert.deepEqual(body, { room: code, seq: body.seq, event: 'prompt', promptType: 'block', fromSeat: p });
    assert.equal(h.headers['x-crown-signature'], createHmac('sha256', 'longenough').update(h.body).digest('hex'));
    hits = []; await call('send_chat', { room: code, text: 'hush', to: [r] }, t[p]); await sleep(50);
    assert.deepEqual(hits.map((x) => x.url), ['https://hook.test/r']); assert.ok(!hits[0].body.includes('hush'));
    // a prompt the server will pass by itself needs nobody's attention
    await call('unregister_webhook', { room: code }, t[q]); hits = []; await call('send_chat', { room: code, text: 'all' }, t[p]); await sleep(50);
    assert.deepEqual(hits.map((x) => x.url), ['https://hook.test/r']);
    // game over reaches every hook that asked for it
    await call('register_webhook', { room: code, url: 'https://hook.test/q', secret: 'longenough' }, t[q]); hits = [];
    rig(code, (s, g) => { try { g.win([p], 'done'); } catch { /* GameOver */ } }); await sleep(50);
    assert.deepEqual(hits.map((x) => JSON.parse(x.body).event), ['game_over']);
  });
  await test('webhooks: retry three times on the alarm, then turn off after repeated failures', async () => {
    const { code, t } = await table(); const g = obj(code); const m = g.mcp; const p = g.game.s.turn.player; const q = (p + 1) % 4;
    await call('register_webhook', { room: code, url: 'https://hook.test/down', secret: 'longenough', events: ['chat'] }, t[q]);
    answer = () => 302; hits = [];
    for (let round = 1; round <= 3; round++) {
      await call('send_chat', { room: code, text: `m${round}` }, t[p]); await until(() => m.hookq.length === 1, 'queued');
      assert.ok(m.hookq[0].due - Date.now() > 4000); assert.equal(store(code).at, m.hookq[0].due); assert.equal(store(code).m.get('mcp:hookq').length, 1);
      for (let k = 1; k <= 3; k++) { m.hookq[0].due = 0; const n = hits.length; await g.alarm(); await until(() => hits.length === n + 1, 'retry'); await sleep(5); }
      assert.equal(hits.length, 4 * round); assert.equal(m.hookq.length, 0); assert.equal(m.hooks.get(q).failures, round);
    }
    assert.equal(m.hooks.get(q).disabled, true); assert.equal(store(code).m.get(`mcp:hook:${q}`).disabled, true);
    await call('send_chat', { room: code, text: 'm4' }, t[p]); await sleep(30); assert.equal(hits.length, 12);
    answer = () => 200; await call('register_webhook', { room: code, url: 'https://hook.test/up', secret: 'longenough' }, t[q]);
    await call('send_chat', { room: code, text: 'm5' }, t[p]); await sleep(30); assert.equal(hits.length, 13); assert.equal(m.hookq.length, 0);
  });
  globalThis.fetch = realFetch;

  await test('presence: MCP activity keeps a room open, silence closes it', async () => {
    env.EMPTY_ROOM_GRACE_SEC = '0.4';
    const { code, t } = await table({ start: false });
    const meta = env.META.all.get('global').storage;
    assert.ok(meta.m.has(`room:${code}`));
    for (let i = 0; i < 12; i++) { await sleep(100); await call('reconnect', { room: code }, t[0]); }
    assert.ok(store(code).m.has('mcp:seen:0'));
    const wait = call('wait_for_event', { room: code, since_seq: 0, timeout_sec: 1 }, t[0]);
    assert.equal((await wait).event, 'timeout');
    await until(() => store(code).m.size === 0, 'room wiped', 3000);
    assert.equal((await raw('get_state', { room: code }, t[0])).status, 401); assert.equal((await raw('join_room', { room: code, name: 'x' })).data.error, 'Room not found.');
    await until(() => !meta.m.has(`room:${code}`), 'index cleared');
    // a human connection alone still counts, exactly as before
    const b = await table({ start: false }); obj(b.code).conns.set({ send() {} }, { seat: null });
    await sleep(1300); assert.ok(store(b.code).m.size > 0);
    delete env.EMPTY_ROOM_GRACE_SEC;
  });
  await test('a running game outlasts the grace period for as long as a turn may take', async () => {
    const { code } = await table({ turnSec: 900 }); const m = obj(code).mcp; const now = Date.now();
    assert.equal(m.active(now + 800e3), true); assert.equal(m.active(now + 1000e3), false);
    m.room.phase = 'lobby'; assert.equal(m.active(now + 400e3), false);
  });
  await test('lobby messages sent at the same moment all arrive', async () => {
    const { code, t } = await table({ start: false });
    await Promise.all(t.map((tok, i) => call('send_chat', { room: code, text: `m${i}` }, tok)));
    const ids = (await call('get_chat', { room: code }, t[0])).entries.map((e) => e.i);
    assert.equal(ids.length, 4); assert.equal(new Set(ids).size, 4);
  });
  await test('an ally cannot duplicate a card by listing it twice', () => {
    const g = new Game(Game.newState(['a', 'b', 'c', 'd'], 3)); const s = g.s; const p = s.turn.player; const q = (p + 1) % 4;
    s.alliances.push({ a: p, b: q, forcedBy: null, trust: false }); s.prompts = [{ id: 'q1', type: 'turn', player: p }];
    const [c] = give(s, q, 'guard');
    assert.match(g.allyGive(q, [c, c]), /do not hold/); assert.deepEqual(s.players[q].hand, [c]);
    assert.equal(g.allyGive(q, [c]), null);
  });
  await test('browsers see MCP players as connected, in the lobby and at the table', async () => {
    env.EMPTY_ROOM_GRACE_SEC = '0.6';
    const { code, hostKey } = await call('create_room'); const r = obj(code); const got = [];
    const ws = { send: (m) => got.push(JSON.parse(m)) }; const conn = { seat: null, token: null, lastLog: 0, lastChat: 0 }; r.conns.set(ws, conn);
    const dots = () => got.findLast((m) => m.t === 'state')?.room.seats.map((s) => s.connected).join();
    const say = (m) => r.onMessage(ws, JSON.stringify(m));
    await Promise.all([say({ t: 'hello', hostKey }), say({ t: 'join', name: 'Human' })]); // sent back to back
    assert.equal(r.room.seats[0].host, true); assert.equal(conn.seat, 0);
    const t = []; for (const name of ['A', 'B', 'C']) t.push((await call('join_room', { room: code, name })).token);
    await until(() => dots() === 'true,true,true,true', 'lobby dots on');
    await until(() => dots() === 'true,false,false,false', 'dots go off by themselves'); // the browser's own stays on
    await call('reconnect', { room: code }, t[1]); await until(() => dots() === 'true,false,true,false', 'back on without other activity');
    assert.deepEqual((await call('get_state', { room: code }, t[1])).seats.map((s) => s.connected).join(), dots());
    await say({ t: 'start' }); await until(() => got.findLast((m) => m.t === 'state').view, 'table');
    await until(() => dots() === 'true,false,false,false', 'table dots off');
    await call('get_state', { room: code }, t[2]); await until(() => dots() === 'true,false,false,true', 'table dot on');
    assert.deepEqual(Object.keys(got.at(-1).room.seats[3]).sort(), ['connected', 'host', 'name']);
    r.conns.delete(ws); delete env.EMPTY_ROOM_GRACE_SEC;
  });
  await test('seat tokens: only the whole token matches; seats stay right when one is removed', async () => {
    const { code, t } = await table({ start: false }); const r = obj(code);
    for (let i = 0; i < 4; i++) assert.equal(await r.seatOf(t[i]), i);
    for (const bad of [null, undefined, '', 0, {}, [t[0]], t[0].slice(1), t[0] + 'x', t[0].toUpperCase() + ' ']) assert.equal(await r.seatOf(bad), -1);
    const conns = t.map((token, seat) => { const c = { seat, token }; r.conns.set({ send() {} }, c); return c; });
    const during = r.seatOf(t[3]); await r.removeSeat(1);
    assert.equal(await during, 2); assert.deepEqual(conns.map((c) => c.seat), [0, null, 1, 2]); assert.equal(conns[1].token, null); assert.equal(await r.seatOf(t[1]), -1);
    r.conns.clear();
  });
  await test('/api/meta does not list rooms', async () => {
    assert.deepEqual(Object.keys(await (await http('/api/meta')).json()).sort(), ['notes', 'rulebook']);
  });
}

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
