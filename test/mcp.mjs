// Tests for the MCP server.
//   node test/mcp.mjs                        in process: the real Worker and Durable Object classes on fake storage
//   node test/mcp.mjs http://localhost:8787  over HTTP against `npm run dev` (protocol, auth, mixed WebSocket + MCP, full bot game)
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { Game } from '../src/engine.js';
import { ROLES, CARDS, CARD_KEYS } from '../src/cards.js';
import { TOOLS, checkWebhook, checkWebhookUrl, checkSchema, safeEqual, sign, signature, autoResponse, autoDue, DEFAULT_POLICY, turnOptions, promptOptions, getRules } from '../src/mcp.js';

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
// harm: false keeps harm cards out of the opening hands and at the bottom of the deck, so they can't disturb a test.
async function table({ start = true, harm = false, ...settings } = {}) {
  const { code, hostKey } = await call('create_room');
  await call('configure_room', { room: code, responseSec: 60, mode: 'classic', ...settings }, hostKey);
  const seats = [];
  for (let i = 0; i < (settings.seats || 4); i++) seats.push(await call('join_room', { room: code, name: `Bot ${i}` }));
  if (start) await call('start_game', { room: code }, hostKey);
  if (start && !harm && !LIVE) rig(code, (s) => {
    const sizes = s.players.map((p) => p.hand.length); const all = [...s.actionDeck, ...s.players.flatMap((p) => p.hand)]; const bad = (id) => CARDS[s.cards[id]].type === 'harm';
    s.actionDeck = [...all.filter(bad), ...all.filter((id) => !bad(id))]; s.players.forEach((p, i) => { p.hand = s.actionDeck.splice(-sizes[i]); });
  });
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
    case 'discard': return ['discard', { cards: o.cards.slice(0, o.count).map((c) => c.id) }];
    case 'reverse': return ['reverse_form', { reverse: pick(o.reverse) }];
    case 'foresight': return ['take_foresight', { card: pick(o.card).id }];
    case 'warHorn': { const c = pick(o.card); return ['join_war_horn', { card: c && c.id }]; }
    case 'assassin': return ['assassin', { target: pick(o.target) }];
    case 'tax': return ['pay_tax', { card: pick(o.card).id }];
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
    if (pr && !(auto && pr.type === 'block' && !pr.options.length)) {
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
  for (const n of ['create_room', 'join_room', 'reconnect', 'leave_room', 'configure_room', 'start_game', 'pause_game', 'resume_game', 'new_game', 'get_state', 'get_log', 'get_chat', 'get_rules', 'wait_for_event', 'respond_prompt',
    'play_card', 'end_turn', 'block', 'guess_role', 'forged_will', 'pay_tax', 'discard', 'offer', 'gift_offer', 'reverse_form', 'take_foresight', 'join_war_horn', 'assassin', 'use_role_ability', 'reveal', 'give', 'plague', 'claim_crown', 'ally_give',
    'send_chat', 'set_auto_policy', 'register_webhook', 'test_webhook', 'unregister_webhook', 'register_bot', 'update_bot', 'delete_bot', 'test_bot_webhook']) assert.ok(names.includes(n), n);
  assert.doesNotMatch(JSON.stringify(TOOLS), /intercept|betray/i);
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
const HOOK = { url: 'https://hook.invalid/x?key=urlsecret', secret: 'topsecret-hmac' };
await test('webhook and policy setup: any phase, one call, clear errors, no secrets back', async () => {
  const { code, hostKey } = await call('create_room');
  const full = { ...HOOK, sigFormat: 'stripe', signatureHeader: 'X-Signature', authHeader: 'X-Api-Key', authValue: 'topsecret-auth' };
  const clean = (o) => { const s = JSON.stringify(o); assert.ok(!/topsecret|urlsecret|"authValue"|"secret"|"url"/.test(s), s); return o; };
  const reg = { room: code, name: 'A' };
  const bad = async (args, re, tool = 'join_room', tok = null) => { const r = await raw(tool, args, tok); assert.equal(r.isError, true, JSON.stringify(args)); assert.match(clean(r.data).error, re); };
  // an invalid part means no seat at all
  await bad({ ...reg, webhook: { ...HOOK, url: 'https://10.0.0.1/' } }, /public host/);
  await bad({ ...reg, webhook: { url: HOOK.url } }, /webhook\.secret/);
  await bad({ ...reg, webhook: { ...HOOK, nope: 1 } }, /webhook\.nope/);
  await bad({ ...reg, webhook: HOOK, autoPolicy: { delayMinSec: 9, delayMaxSec: 2 } }, /delayMinSec/);
  await bad({ ...reg, autoPolicy: { delayMinSec: 0 } }, /autoPolicy\.delayMinSec/);
  const a = clean(await call('join_room', { ...reg, webhook: full, autoPolicy: { autoEndTurnOnlyDefense: true, delayMinSec: 2 } }));
  assert.equal(a.seat, 0); assert.equal(a.autoPolicy.autoEndTurnOnlyDefense, true); assert.equal(a.autoPolicy.delayMaxSec, 8);
  assert.deepEqual(a.webhook.events, ['prompt', 'turn', 'chat_dm', 'chat_all', 'game_over']); assert.equal(a.webhook.sigFormat, 'stripe'); assert.deepEqual(a.webhook.openPrompts, []);
  const b = await call('join_room', { room: code, name: 'B' }); assert.deepEqual(Object.keys(b).sort(), ['seat', 'token']);
  const reject = (args, re) => bad({ room: code, ...HOOK, ...args }, re, 'register_webhook', b.token);
  for (const h of ['Bad Header', 'X-A\r\nX-B', 'X:Y', '', 'é']) await reject({ signatureHeader: h }, /valid header name/);
  for (const h of ['Host', 'content-length', 'Content-Type', 'Transfer-Encoding', 'connection', 'User-Agent', 'AUTHORIZATION', 'cookie', 'CF-Connecting-IP', 'proxy-authorization', 'Sec-Fetch-Mode']) {
    await reject({ signatureHeader: h }, /reserved/); await reject({ authHeader: h, authValue: 'topsecret-v' }, /reserved/);
  }
  await reject({ authHeader: 'X-Api-Key' }, /together/); await reject({ authValue: 'topsecret-v' }, /together/);
  await reject({ authHeader: 'x-crown-signature', authValue: 'topsecret-v' }, /different/);
  for (const authValue of ['topsecret\r\nX: y', 'topsecret\n', ' topsecret']) await reject({ authHeader: 'X-Api-Key', authValue }, /printable/);
  await reject({ authHeader: 'X-Api-Key', authValue: 'topsecret'.repeat(200) }, /characters/);
  await reject({ sigFormat: 'md5' }, /one of/); await reject({ events: ['dm'] }, /one of/);
  await bad({ room: code }, /no webhook/, 'test_webhook', b.token);
  const lobby = clean(await call('register_webhook', { room: code, ...HOOK, events: ['chat'] }, b.token));
  assert.equal(lobby.ok, true); assert.deepEqual(lobby.events, ['chat_dm', 'chat_all']); assert.equal(lobby.sigFormat, 'raw'); assert.equal(lobby.signatureHeader, 'X-Crown-Signature');
  // reconnect: neither part changes if one is wrong
  await bad({ room: code, autoPolicy: { delayMinSec: 1 }, webhook: { ...HOOK, url: 'http://x.com' } }, /https/, 'reconnect', a.token);
  const again = clean(await call('reconnect', { room: code, autoPolicy: { delayMinSec: 4 }, webhook: { ...HOOK, events: ['turn'] } }, a.token));
  assert.deepEqual([again.seat, again.phase, again.autoPolicy.delayMinSec, again.autoPolicy.autoEndTurnOnlyDefense, again.webhook.events.join()], [0, 'lobby', 4, true, 'turn']);
  // an unreachable endpoint is reported, and does not count against the webhook
  const ping = await raw('test_webhook', { room: code }, a.token);
  assert.equal(ping.data.ok, false); assert.ok(ping.data.error); assert.equal(typeof ping.data.deliveryMs, 'number'); clean(ping.data);
  const st = clean(await call('get_state', { room: code }, a.token));
  assert.equal(st.webhook.failures, 0); assert.equal(st.webhook.disabled, false); assert.equal(st.webhook.lastError, ping.data.error);
  await call('unregister_webhook', { room: code }, a.token); assert.equal((await call('get_state', { room: code }, a.token)).webhook, undefined);
  // everyone else learns nothing about it, in the lobby or at the table
  for (const name of ['C', 'D']) await call('join_room', { room: code, name });
  await call('start_game', { room: code }, hostKey);
  const other = clean(await call('get_state', { room: code }, a.token)); assert.ok(!JSON.stringify(other).includes('webhook'));
  assert.equal(clean(await call('register_webhook', { room: code, ...full }, b.token)).ok, true);
});
const games = LIVE ? [['market', 4]] : [['classic', 4], ['market', 4], ['classic', 8], ['market', 6]];
const playing = Promise.all(games.map(([mode, seats]) => test(`${seats} MCP bots play a full ${mode} game`, async () => {
  const { code, hostKey, t } = await table({ mode, seats, harm: true });
  const stats = { calls: 0, events: {} };
  const ends = await Promise.all(t.map((tok, i) => playBot(code, tok, stats, i === 0)));
  assert.ok(ends.every((e) => e.phase === 'over' && e.winner)); console.log(`     ${mode} ${seats}: ${stats.calls} actions, events ${JSON.stringify(stats.events)}`);
  await call('new_game', { room: code }, hostKey);
  assert.equal((await call('get_state', { room: code }, t[0])).phase, 'lobby');
})));

if (LIVE) {
  await playing;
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
    // Whenever the deadline leaves room for it, the shortest delay is kept.
    for (let i = 0; i < 20000; i++) {
      const delayMinSec = 1 + Math.random() * 59; const delayMaxSec = delayMinSec + Math.random() * (60 - delayMinSec); const now = 1.8e12 + i;
      const deadline = now + Math.ceil(delayMinSec * 1000 + 1000 + Math.random() ** 4 * 3e5) + 1;
      const due = autoDue(now, deadline, { delayMinSec, delayMaxSec });
      assert.ok(due >= Math.floor(now + delayMinSec * 1000) && due <= Math.ceil(now + delayMaxSec * 1000) && due <= deadline - 1000, `${delayMinSec} ${delayMaxSec} ${due - now} ${deadline - now}`);
    }
  });
  await test('auto-pass only when there is nothing to choose', () => {
    const g = new Game(Game.newState(['a', 'b', 'c', 'd'], 7)); const s = g.s; const p = s.turn.player; const q = (p + 1) % 4;
    const all = { ...DEFAULT_POLICY, autoEndTurnOnlyDefense: true };
    s.turn.stage = 'main';
    assert.deepEqual(autoResponse(g, { type: 'block', player: q, options: [] }, all), { card: null });
    assert.equal(autoResponse(g, { type: 'block', player: q, options: ['c1'] }, all), null);
    assert.equal(autoResponse(g, { type: 'block', player: q, options: [] }, { ...all, autoPassNoDefense: false }), null);
    assert.equal(autoResponse(g, { type: 'block', player: q, options: [] }, undefined), null);
    assert.deepEqual(autoResponse(g, { type: 'warHorn', player: q, options: [] }, all), { card: null }); assert.equal(autoResponse(g, { type: 'warHorn', player: q, options: ['c1'] }, all), null); assert.equal(autoResponse(g, { type: 'warHorn', player: q, options: [] }, { ...all, autoPassNoAttack: false }), null);
    give(s, q, 'forgedWill'); assert.equal(autoResponse(g, { type: 'forgedWill', player: q }, all), null);
    give(s, q, 'strike'); assert.deepEqual(autoResponse(g, { type: 'forgedWill', player: q }, all), { use: false });
    for (const type of ['guess', 'offer', 'giftOffer', 'discard', 'reverse', 'foresight', 'assassin', 'tax']) assert.equal(autoResponse(g, { type, player: q, options: [] }, all), null);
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
      if (i % 5 === 0) { const h = s.actionDeck.find((id) => CARDS[s.cards[id]].type === 'harm'); if (h) { s.actionDeck = s.actionDeck.filter((c) => c !== h); s.players[p].hand.push(h); } }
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
        else if (Array.isArray(c.mode)) for (const mode of c.mode) (c.target || [undefined]).forEach((target) => ok({ ...base, mode, target }));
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
  await test('raising the delay also applies to a pass already planned', async () => {
    const { code, t } = await table(); const set = (tok, a, b) => call('set_auto_policy', { room: code, delayMinSec: a, delayMaxSec: b }, tok);
    for (const tok of t) await set(tok, 1, 1);
    const { q } = await strike(code, t, ['foresight']); const now = Date.now();
    await set(t[q], 3, 8); const [e] = obj(code).mcp.auto;
    assert.ok(e.due >= now + 3000 && e.due <= Date.now() + 8000); assert.equal(store(code).at, e.due);
    await set(t[q], 3, 8); assert.equal(obj(code).mcp.auto[0], e, 'the same policy again does not postpone it');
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
  await test('new rooms start in Black Market', async () => {
    const { code, hostKey } = await call('create_room');
    const { token } = await call('join_room', { room: code, name: 'A' });
    assert.equal((await call('get_state', { room: code }, token)).settings.mode, 'market');
    for (const name of ['B', 'C', 'D']) await call('join_room', { room: code, name });
    await call('start_game', { room: code }, hostKey);
    assert.equal((await call('get_state', { room: code }, token)).mode, 'market');
  });
  await test('pause: only the host; moves, timers and auto-passes stop; resuming wakes the player with the time they had', async () => {
    const { code, hostKey, t } = await table(); const r = obj(code);
    for (const tok of t) await call('set_auto_policy', { room: code, delayMinSec: 1, delayMaxSec: 1 }, tok);
    assert.equal((await raw('pause_game', { room: code }, t[0])).status, 401);
    const { p, q, pr } = await strike(code, t, ['guard']); await call('get_state', { room: code }, t[q]);
    await call('pause_game', { room: code }, hostKey);
    assert.match((await raw('pause_game', { room: code }, hostKey)).data.error, /already paused/);
    const left = pr.deadline - r.game.pausedAt;
    const st = await call('get_state', { room: code }, t[q]); assert.equal(st.paused, true); assert.equal(st.deadlineMs, left);
    assert.match((await raw('block', { room: code, card: null }, t[q])).data.error, /paused/);
    await call('send_chat', { room: code, text: 'brb' }, t[p]);
    const waiting = call('wait_for_event', { room: code, since_seq: r.game.s.seq, timeout_sec: 10 }, t[q]);
    await sleep(200); assert.ok(r.mcp.waits.has(q), 'not woken during the pause');
    assert.equal((await call('get_state', { room: code }, t[q])).deadlineMs, left);
    await call('resume_game', { room: code }, hostKey);
    const w = await waiting; assert.equal(w.event, 'prompt'); assert.equal(w.prompts[0].id, pr.id);
    assert.ok(Math.abs(pr.deadline - Date.now() - left) < 100); assert.equal((await call('get_state', { room: code }, t[q])).paused, false);
    assert.match((await raw('resume_game', { room: code }, hostKey)).data.error, /not paused/);
    // someone the server passes for
    const b = await table(); const m = obj(b.code).mcp; for (const tok of b.t) await call('set_auto_policy', { room: b.code, delayMinSec: 1, delayMaxSec: 1 }, tok);
    const s = await strike(b.code, b.t, ['foresight']); assert.equal(m.auto.length, 1);
    await call('pause_game', { room: b.code }, b.hostKey); await until(() => !m.auto.length, 'auto-pass called off');
    await sleep(1300); assert.ok(m.game.s.prompts.includes(s.pr), 'not passed during the pause');
    await call('resume_game', { room: b.code }, b.hostKey); await until(() => !m.game.s.prompts.includes(s.pr), 'passed after it');
  });
  await test('pause: over the WebSocket only for the host; survives a restart and an empty room', async () => {
    const { code, hostKey } = await table(); let r = obj(code); const got = [];
    const ws = { send: (x) => got.push(JSON.parse(x)) }; const conn = { seat: 1, lastLog: 0, lastChat: 0 }; r.conns.set(ws, conn);
    await r.onMessage(ws, JSON.stringify({ t: 'pause', on: true })); assert.match(got.at(-1).msg, /Only the host/); assert.equal(r.game.pausedAt, null);
    conn.hostKey = hostKey; await r.onMessage(ws, JSON.stringify({ t: 'pause', on: true })); const { pausedAt } = r.game; assert.ok(pausedAt);
    r.flush(); assert.equal(got.findLast((m) => m.t === 'state').room.pausedAt, pausedAt);
    r.conns.clear(); r.mcp.seen.clear(); await r.markEmpty(); assert.ok(r.cleanupAt - Date.now() > 11 * 3600e3);
    await r.cleanup(Date.now() + 3600e3); assert.ok(r.room, 'still there after an hour');
    r = await env.ROOM.restart(code); await until(() => r.game.s.prompts.length, 'asked again');
    assert.equal(r.game.pausedAt, pausedAt); assert.equal(r.game.s.prompts[0].deadline, pausedAt + 300000);
    await sleep(20); await call('resume_game', { room: code }, hostKey); assert.equal(r.room.pausedAt, null);
    assert.ok(r.game.s.prompts[0].deadline > pausedAt + 300000); assert.ok(r.cleanupAt - Date.now() <= r.graceMs);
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

  // A real HTTP receiver. Webhook URLs must be public, so https://hook.test/<path> is routed to it.
  let hits = []; let answer = () => 200;
  const server = createServer((req, res) => {
    const parts = []; req.on('data', (d) => parts.push(d));
    req.on('end', async () => {
      const text = Buffer.concat(parts).toString();
      const hit = { path: req.url.slice(1), method: req.method, headers: req.headers, text, body: JSON.parse(text), at: Date.now() }; hits.push(hit);
      res.writeHead(await answer(hit), { location: 'https://10.0.0.1/' }); res.end('ignored');
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => { assert.equal(init.redirect, 'manual'); return realFetch(String(url).replace('https://hook.test', `http://127.0.0.1:${server.address().port}`), init); };
  const hmac = (secret, s) => createHmac('sha256', secret).update(s).digest('hex');
  const KEY = 'longenough';
  const hook = (code, tok, path, more = {}) => call('register_webhook', { room: code, url: `https://hook.test/${path}`, secret: KEY, ...more }, tok);
  const on = (path) => hits.filter((h) => h.path === path);
  const got = (path, n = 1) => until(() => on(path).length >= n && on(path), `${n} on /${path}, have ${JSON.stringify(hits.map((h) => [h.path, h.body.event]))}`);
  const quiet = () => sleep(120);
  const dm = (code, tok, text, ...to) => call('send_chat', { room: code, text, ...(to.length ? { to } : {}) }, tok);
  const settled = (m, seat) => until(() => { const h = m.hooks.get(seat); return h.lastStatus && !m.hookq.length && !h.pend; }, 'settled');
  const quietRooms = () => { for (const { obj: { mcp } } of env.ROOM.all.values()) { mcp.hooks.clear(); mcp.hookq = []; } };
  const hookTest = (name, fn) => test(name, () => { quietRooms(); return fn(); });
  const fresh = () => { hits = []; answer = () => 200; };
  // Make the retries due now, then wait for them to be sent.
  const retryNow = async (code) => { const m = obj(code).mcp; for (const e of m.hookq) e.due = 0; await obj(code).alarm(); await quiet(); };

  await hookTest('webhooks: raw signature by default, only for what the seat may know', async () => {
    const { code, t } = await table(); fresh(); const p = obj(code).game.s.turn.player; const [q, r] = [(p + 1) % 4, (p + 2) % 4];
    await hook(code, t[q], 'q', { includeState: false }); await hook(code, t[r], 'r', { events: ['chat'], includeState: false });
    await strike(code, t, ['guard']); const [h] = await got('q');
    assert.equal(h.method, 'POST'); assert.deepEqual(h.body, { room: code, seq: h.body.seq, event: 'prompt', promptType: 'block', fromSeat: p });
    assert.equal(h.headers['x-crown-signature'], hmac(KEY, h.text)); assert.equal(h.headers['content-type'], 'application/json');
    assert.equal(h.headers['user-agent'], 'Crown-Webhook/1.0 (+https://github.com/940Digital/Crown)');
    await dm(code, t[p], 'hush', r); const [c] = await got('r');
    assert.deepEqual([c.body.event, c.body.fromSeat], ['chat_dm', p]); assert.ok(!c.text.includes('hush')); assert.equal(on('q').length, 1);
    fresh(); rig(code, (s, g) => { try { g.win([p], 'done'); } catch { /* GameOver */ } }); await got('q'); await quiet();
    assert.deepEqual(hits.map((x) => [x.path, x.body.event]), [['q', 'game_over']]);
  });
  await hookTest('webhooks: stripe signature, own headers, auth header, nothing leaks', async () => {
    assert.equal(await signature('stripe', 'k', '{}', 1700000000), `t=1700000000,v1=${hmac('k', '1700000000.{}')}`);
    const { code, hostKey, t } = await table(); fresh(); const p = obj(code).game.s.turn.player; const q = (p + 1) % 4;
    const logs = []; const real = { ...console }; for (const k of ['log', 'warn', 'error', 'info']) console[k] = (...a) => logs.push(a.join(' '));
    let outs;
    try {
      answer = () => 500;
      outs = [await hook(code, t[q], 'q?k=urlsecret', { sigFormat: 'stripe', signatureHeader: 'X-Grok-Signature', authHeader: 'X-Api-Key', authValue: 'auth-secret-9' })];
      await strike(code, t, ['guard']); await got('q?k=urlsecret');
      outs.push((await raw('test_webhook', { room: code }, t[q])).data, await call('reconnect', { room: code }, t[q]));
      for (const tok of t) outs.push(await call('get_state', { room: code }, tok));
    } finally { Object.assign(console, real); }
    assert.equal(hits.length, 2);
    for (const h of hits) {
      const [, ts, v1] = h.headers['x-grok-signature'].match(/^t=(\d{10}),v1=([0-9a-f]{64})$/);
      assert.equal(v1, hmac(KEY, `${ts}.${h.text}`)); assert.ok(Math.abs(Date.now() / 1000 - Number(ts)) < 5);
      assert.equal(h.headers['x-crown-signature'], undefined); assert.equal(h.headers['x-api-key'], 'auth-secret-9');
      for (const s of [KEY, 'auth-secret-9', hostKey, ...t]) assert.ok(!h.text.includes(s));
    }
    for (const s of [KEY, 'auth-secret-9', 'urlsecret', 'authValue']) { assert.ok(!JSON.stringify(outs).includes(s), s); assert.ok(!logs.join().includes(s), s); }
    outs.slice(-4).forEach((st, i) => assert.equal(Object.hasOwn(st, 'webhook'), i === q));
  });
  await hookTest('test_webhook: reports the result and never disables the webhook', async () => {
    const { code, t } = await table({ start: false }); fresh(); await hook(code, t[0], 'a', { sigFormat: 'stripe' });
    const ping = async () => (await raw('test_webhook', { room: code }, t[0])).data;
    const ok = await ping(); assert.deepEqual(Object.keys(ok).sort(), ['deliveryMs', 'ok', 'status']); assert.deepEqual([ok.ok, ok.status], [true, 200]);
    assert.deepEqual(hits[0].body, { event: 'test', room: code, seq: 0 }); const [, ts, v1] = hits[0].headers['x-crown-signature'].match(/^t=(\d+),v1=(.+)$/); assert.equal(v1, hmac(KEY, `${ts}.${hits[0].text}`));
    for (const status of [401, 404, 500, 503, 302]) { answer = () => status; const r = await ping(); assert.deepEqual([r.ok, r.status], [false, status]); assert.match(r.error, new RegExp(status)); }
    const m = obj(code).mcp; assert.equal(hits.length, 6, 'no retries'); assert.equal(m.hookq.length, 0);
    const { webhook: w } = await call('get_state', { room: code }, t[0]); assert.deepEqual([w.failures, w.disabled, w.lastStatus], [0, false, 302]); assert.ok(w.lastOkAt);
  });
  await hookTest('webhooks: 429, 5xx and network errors are retried twice, then the webhook turns off after 3 failures', async () => {
    const { code, t } = await table(); fresh(); const g = obj(code); const m = g.mcp; const p = g.game.s.turn.player; const q = (p + 1) % 4;
    await hook(code, t[q], 'down', { events: ['chat_all'] }); const codes = [429, 503, 500]; const seen = [];
    for (let round = 1; round <= 3; round++) {
      answer = () => codes[round - 1]; const n0 = hits.length;
      await dm(code, t[p], `m${round}`); await got('down', n0 + 1); await until(() => m.hookq.length === 1, 'queued');
      let wait = m.hookq[0].due - Date.now(); assert.ok(wait > 1500 && wait <= 2000, `${wait}`); assert.equal(store(code).at, m.hookq[0].due); assert.equal(store(code).m.get('mcp:hookq').length, 1);
      await retryNow(code); wait = m.hookq[0].due - Date.now(); assert.ok(wait > 9000 && wait <= 10000, `${wait}`);
      await retryNow(code); assert.equal(m.hookq.length, 0); assert.equal(hits.length, n0 + 3); assert.equal(m.hooks.get(q).failures, round); seen.push(hits.at(-1).body.newChat.length);
    }
    assert.deepEqual(seen, [1, 2, 3], 'chat that never arrived is offered again');
    assert.equal(m.hooks.get(q).disabled, true); assert.equal(store(code).m.get(`mcp:hook:${q}`).disabled, true);
    await dm(code, t[p], 'm4'); await sleep(2200); assert.equal(hits.length, 9);
    fresh(); await hook(code, t[q], 'up'); assert.equal(m.hooks.get(q).disabled, false);
    await dm(code, t[p], 'm5'); const [h] = await got('up'); assert.deepEqual(h.body.newChat.map((c) => c.text), ['m1', 'm2', 'm3', 'm4', 'm5']);
  });
  await hookTest('webhooks: other 4xx and redirects are final', async () => {
    for (const status of [400, 401, 403, 404, 302]) {
      const { code, t } = await table(); fresh(); answer = () => status; await hook(code, t[0], 'x', { events: ['game_over'] });
      rig(code, (s, g) => { try { g.win([0], 'done'); } catch { /* GameOver */ } }); await got('x'); await quiet();
      const m = obj(code).mcp; assert.equal(hits.length, 1); assert.equal(m.hookq.length, 0, `${status}`); assert.equal(m.hooks.get(0).failures, 1);
    }
  });
  await hookTest('webhooks: an endpoint that never answers holds nobody up', async () => {
    const { code, t } = await table(); fresh(); let release; const held = new Promise((r) => { release = r; }); answer = () => held.then(() => 200);
    for (const [i, tok] of t.entries()) await hook(code, tok, `s${i}`);
    const t0 = Date.now(); const { p, q } = await strike(code, t, ['guard']);
    await call('block', { room: code, card: null }, t[q]); await call('guess_role', { room: code, role: 'King' }, t[p]);
    assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`); assert.ok(hits.length < 10); release(); await quiet();
    fresh(); answer = () => new Promise(() => {}); const slow = (await raw('test_webhook', { room: code }, t[q])).data;
    assert.equal(slow.ok, false); assert.equal(slow.status, null); assert.match(slow.error, /5 seconds/); assert.ok(slow.deliveryMs >= 4900 && slow.deliveryMs < 6000);
  });
  await hookTest('webhooks: a prompt the server passes wakes nobody', async () => {
    // block, and then the real decision that follows it
    const a = await table(); fresh();
    for (const [i, tok] of a.t.entries()) await call('reconnect', { room: a.code, autoPolicy: { delayMinSec: 1, delayMaxSec: 1.2 }, webhook: { url: `https://hook.test/a${i}`, secret: KEY } }, tok);
    const t0 = Date.now(); const { p, q } = await strike(a.code, a.t, ['foresight']); const [g] = await got(`a${p}`);
    assert.equal(g.body.promptType, 'guess'); assert.ok(g.at - t0 >= 1000); assert.equal(on(`a${q}`).length, 0);
    // forgedWill: only the player holding it is woken
    const b = await table(); fresh(); await dieWith(b, true); const holder = (b.p + 2) % 4; const without = (b.p + 3) % 4;
    const [w] = await got(`b${holder}`); assert.equal(w.body.promptType, 'forgedWill'); await quiet(); assert.equal(on(`b${without}`).length, 0); assert.ok(obj(b.code).mcp.auto.some((e) => e.seat === without));
    // turn
    const d = await table(); fresh(); const dp = obj(d.code).game.s.turn.player; const dq = (dp + 1) % 4;
    await hook(d.code, d.t[dq], 'dq'); await call('set_auto_policy', { room: d.code, autoEndTurnOnlyDefense: true, delayMinSec: 1, delayMaxSec: 1.2 }, d.t[dq]);
    rig(d.code, (s) => { give(s, dp, 'guard'); give(s, dq, 'guard'); s.players[dq].role = 'Queen'; });
    await call('end_turn', { room: d.code }, d.t[dp]); assert.equal(obj(d.code).game.s.turn.player, dq); assert.equal(obj(d.code).mcp.auto[0].seat, dq); await sleep(900); assert.equal(on('dq').length, 0);
  });
  // p kills the next seat; the seat after that holds Forged Will. Everyone has a webhook.
  async function dieWith(x, policy) {
    const g = obj(x.code).game; const p = x.p = g.s.turn.player; const v = (p + 1) % 4; const r = (p + 2) % 4; let cards;
    for (const [i, tok] of x.t.entries()) { if (policy) await call('set_auto_policy', { room: x.code, autoEndTurnOnlyDefense: true, delayMinSec: 5, delayMaxSec: 5 }, tok); await hook(x.code, tok, `b${i}`); }
    rig(x.code, (s) => { cards = give(s, p, 'strike', 'poisonBlade'); give(s, v, 'guard', 'foresight'); give(s, r, 'forgedWill'); give(s, (p + 3) % 4, 'foresight'); s.players[v].role = 'Queen'; });
    await call('play_card', { room: x.code, card: cards[0], blade: cards[1], target: v }, x.t[p]); await call('block', { room: x.code, card: null }, x.t[v]);
  }
  await hookTest('webhooks: every decision with a real choice wakes its player at once', async () => {
    const seen = [];
    // Every auto-pass is on, so anything suppressed by mistake would show up here.
    const setup = async (mode, fn) => {
      const x = await table({ mode }); fresh(); x.p = obj(x.code).game.s.turn.player; x.q = (x.p + 1) % 4; let ids;
      for (const [i, tok] of x.t.entries()) await call('reconnect', { room: x.code, autoPolicy: { autoEndTurnOnlyDefense: true, delayMinSec: 30, delayMaxSec: 30 }, webhook: { url: `https://hook.test/${i}`, secret: KEY } }, tok);
      rig(x.code, (s) => { ids = fn(s, x); }); await quiet(); fresh(); x.ids = ids; x.do = (seat, tool, args) => { fresh(); x.at = Date.now(); return call(tool, { room: x.code, ...args }, x.t[seat]); };
      x.wakes = async (seat, type, event = 'prompt') => {
        const h = (await got(`${seat}`)).find((y) => y.body.promptType === type); assert.ok(h, `${type}: ${JSON.stringify(on(`${seat}`).map((y) => y.body.promptType))}`);
        assert.ok(h.at - x.at < 500, `${type} took ${h.at - x.at} ms`); assert.equal(h.body.event, event); assert.ok(h.body.prompts.some((y) => y.type === type)); assert.ok(h.body.deadlineMs > 0);
        assert.equal(on(`${seat}`).filter((y) => y.body.promptType === type).length, 1); seen.push(type); return h.body;
      };
      return x;
    };
    let x = await setup('classic', (s, { p, q }) => { const h = give(s, p, 'strike', 'banish'); give(s, q, 'guard'); return h; });
    await x.do(x.p, 'play_card', { card: x.ids[0], target: x.q }); const b = await x.wakes(x.q, 'block'); assert.equal(b.prompts[0].options.length, 1); assert.equal(b.fromSeat, x.p);
    await x.do(x.q, 'block', { card: null }); await x.wakes(x.p, 'guess');
    x = await setup('classic', (s, { p }) => give(s, p, 'pact', 'strike'));
    await x.do(x.p, 'play_card', { card: x.ids[0], mode: 'offer', target: x.q }); await x.wakes(x.q, 'offer');
    x = await setup('market', (s, { p, q }) => { const h = give(s, p, 'tax', 'strike'); give(s, q, 'guard', 'poisonBlade'); return h; });
    await x.do(x.p, 'give', { to: x.q, cards: [x.ids[1]] }); await x.wakes(x.q, 'giftOffer'); await x.do(x.q, 'gift_offer', { accept: false });
    await x.do(x.p, 'play_card', { card: x.ids[0] }); await x.wakes(x.q, 'block'); for (const z of [(x.p + 2) % 4, (x.p + 3) % 4, x.q]) await x.do(z, 'block', { card: null }); const y = await x.wakes(x.q, 'tax'); assert.equal(y.prompts[0].options.length, 2); assert.equal(y.fromSeat, x.p);
    x = await setup('classic', (s, { p, q }) => { const h = give(s, p, 'strike', 'poisonBlade'); give(s, q, 'guard', 'foresight'); give(s, (p + 2) % 4, 'forgedWill'); s.players[q].role = 'Queen'; return h; });
    await x.do(x.p, 'play_card', { card: x.ids[0], blade: x.ids[1], target: x.q }); await x.do(x.q, 'block', { card: null }); await x.wakes((x.p + 2) % 4, 'forgedWill');
    x = await setup('classic', (s, { p }) => { give(s, p, 'strike'); while (s.players[p].hand.length < 9) s.players[p].hand.push(s.actionDeck.splice(s.actionDeck.findIndex((id) => s.cards[id] !== 'strike' && CARDS[s.cards[id]].type !== 'harm'), 1)[0]); s.players[p].role = 'Queen'; });
    await x.do(x.p, 'end_turn'); const { prompts: [d] } = await x.wakes(x.p, 'discard');
    await x.do(x.p, 'discard', { cards: d.options.slice(0, d.count) });
    if (!obj(x.code).mcp.isAuto(obj(x.code).game.s.prompts[0])) { const n = await x.wakes(x.q, 'turn', 'turn'); assert.equal(n.turn.player, x.q); }
    x = await setup('classic', (s, { p, q }) => { give(s, p, 'strike'); give(s, q, 'strike'); Object.assign(s.players[q], { role: 'Jester', revealed: true }); });
    await x.do(x.p, 'end_turn'); await x.wakes(x.q, 'reverse'); await x.do(x.q, 'reverse_form', { reverse: false });
    x = await setup('market', (s, { p, q }) => { const h = give(s, p, 'foresight', 'warHorn'); give(s, q, 'guard'); give(s, (p + 2) % 4, 'strike'); give(s, (p + 3) % 4, 'spy'); s.players[q].role = 'Queen'; return h; });
    const f = await x.do(x.p, 'play_card', { card: x.ids[0] }); assert.equal(f.delta.prompts[0].cards.length, 5); await x.wakes(x.p, 'foresight'); await x.do(x.p, 'take_foresight', { card: f.delta.prompts[0].cards[1].id });
    await x.do(x.p, 'play_card', { card: x.ids[1], target: x.q }); await x.do(x.q, 'block', { card: null }); await x.do(x.p, 'guess_role', { role: 'King' });
    const j = await x.wakes((x.p + 2) % 4, 'warHorn'); assert.equal(j.prompts[0].target, x.q); assert.equal(j.prompts[0].options.length, 1); await x.do((x.p + 2) % 4, 'join_war_horn', { card: null });
    x = await setup('classic', (s, { p, q }) => { give(s, p, 'strike'); give(s, q, 'strike'); Object.assign(s.players[p], { role: 'Assassin', revealed: true }); });
    await x.do(x.p, 'end_turn'); await x.wakes(x.p, 'assassin');
    await x.do(x.p, 'assassin', { target: null }); await x.wakes(x.q, 'turn', 'turn');
    assert.deepEqual([...new Set(seen)].sort(), ['assassin', 'block', 'discard', 'foresight', 'forgedWill', 'giftOffer', 'guess', 'offer', 'reverse', 'tax', 'turn', 'warHorn']);
  });
  // p holds two cards that resolve at once, and Strikes to follow; q can block. Everyone has a webhook.
  const midTurn = async (more = {}) => {
    const { code, t } = await table(); const p = obj(code).game.s.turn.player; const q = (p + 1) % 4; let ids;
    rig(code, (s) => { ids = give(s, p, 'purity', 'usurp', 'strike', 'strike'); give(s, q, 'guard', 'spy'); s.players[p].role = 'Queen'; }); await quiet();
    for (const [i, tok] of t.entries()) await hook(code, tok, `${i}`, i === p ? more : {});
    await quiet(); fresh();
    return { code, t, p, q, ids: [...ids], plays: [{ card: ids[0] }, { card: ids[1], mode: 'draw' }], m: obj(code).mcp };
  };
  await hookTest('webhooks: your own turn continuing after your card wakes nobody by default, and keeps waiting chat', async () => {
    const x = await midTurn(); assert.equal((await call('get_state', { room: x.code }, x.t[x.p])).webhook.wakeOnContinuation, false);
    await dm(x.code, x.t[x.q], 'psst', x.p); const { due } = await until(() => x.m.hooks.get(x.p).pend, 'held'); const t0 = Date.now();
    for (const play of x.plays) {
      const { delta } = await call('play_card', { room: x.code, ...play }, x.t[x.p]);
      assert.deepEqual(delta.prompts.map((pr) => [pr.type, pr.player]), [['turn', x.p]]); assert.ok(delta.deadlineMs > 0);
      assert.equal(delta.prompts[0].id, obj(x.code).game.s.prompts[0].id);
    }
    obj(x.code).game.changed(); await call('get_state', { room: x.code }, x.t[x.p]); await quiet(); // nor does a later look announce it
    assert.equal(hits.length, 0); assert.equal(x.m.hooks.get(x.p).pend.due, due);
    const [h] = await got(`${x.p}`); assert.ok(h.at - t0 >= 1900 && h.at - t0 < 2600, `${h.at - t0} ms`);
    assert.equal(h.body.event, 'chat_dm'); assert.deepEqual(h.body.newChat.map((c) => c.text), ['psst']); assert.equal(h.body.prompts[0].type, 'turn');
    await quiet(); assert.equal(hits.length, 1);
  });
  await hookTest('webhooks: wakeOnContinuation also wakes you after each card you play', async () => {
    const x = await midTurn({ wakeOnContinuation: true }); assert.equal((await call('get_state', { room: x.code }, x.t[x.p])).webhook.wakeOnContinuation, true);
    for (const [i, play] of x.plays.entries()) {
      const { delta } = await call('play_card', { room: x.code, ...play }, x.t[x.p]); const h = (await got(`${x.p}`, i + 1))[i];
      assert.equal(h.body.event, 'turn'); assert.equal(h.body.prompts[0].id, delta.prompts[0].id);
    }
    await quiet(); assert.equal(hits.length, 2);
    const again = await call('reconnect', { room: x.code, webhook: { url: 'https://hook.test/z', secret: KEY, wakeOnContinuation: true } }, x.t[x.p]); assert.equal(again.webhook.wakeOnContinuation, true);
  });
  await hookTest('webhooks: a turn or guess handed back by another player still wakes you by default', async () => {
    const x = await midTurn(); const act = async (seat, tool, args) => { fresh(); const at = Date.now(); await call(tool, { room: x.code, ...args }, x.t[seat]); return at; };
    const wakes = async (seat, at, event, type) => { const [h] = await got(`${seat}`); assert.ok(h.at - at < 500); await quiet(); assert.deepEqual(hits.map((y) => [y.path, y.body.event, y.body.promptType]), [[`${seat}`, event, type]]); };
    await wakes(x.q, await act(x.p, 'play_card', { card: x.ids[2], target: x.q }), 'prompt', 'block');
    await wakes(x.p, await act(x.q, 'block', { card: obj(x.code).game.s.players[x.q].hand[0] }), 'turn', 'turn');
    await wakes(x.q, await act(x.p, 'play_card', { card: x.ids[3], target: x.q }), 'prompt', 'block');
    await wakes(x.p, await act(x.q, 'block', { card: null }), 'prompt', 'guess');
  });
  await hookTest('webhooks: your own end_turn still wakes you by default for discard and Assassin', async () => {
    const setups = {
      discard: (s, p) => { while (s.players[p].hand.length < 9) s.players[p].hand.push(s.actionDeck.splice(s.actionDeck.findIndex((id) => CARDS[s.cards[id]].type !== 'harm'), 1)[0]); },
      assassin: (s, p) => { give(s, p, 'strike'); Object.assign(s.players[p], { role: 'Assassin', revealed: true }); },
    };
    for (const [type, fn] of Object.entries(setups)) {
      const x = await midTurn(); rig(x.code, (s) => fn(s, x.p)); await quiet(); fresh(); const at = Date.now();
      const { delta } = await call('end_turn', { room: x.code }, x.t[x.p]); assert.equal(delta.prompts[0].type, type);
      const [h] = await got(`${x.p}`); assert.ok(h.at - at < 500); await quiet(); assert.deepEqual(hits.map((y) => [y.path, y.body.event, y.body.promptType]), [[`${x.p}`, 'prompt', type]]);
    }
  });
  await hookTest('webhooks: events split into turn, prompt, chat_dm, chat_all, with chat for both', async () => {
    const { code, t } = await table(); fresh(); const p = obj(code).game.s.turn.player; const q = (p + 1) % 4; const kinds = (path) => on(path).map((h) => h.body.event);
    rig(code, (s) => { give(s, p, 'strike', 'guard'); give(s, q, 'guard', 'strike'); });
    await hook(code, t[p], 'dm', { events: ['chat_dm'] }); await hook(code, t[q], 'all', { events: ['chat_all'] }); await hook(code, t[(p + 2) % 4], 'both', { events: ['chat'] }); await hook(code, t[(p + 3) % 4], 'def');
    await dm(code, t[q], 'table'); await dm(code, t[p], 'table too'); await sleep(2300);
    assert.deepEqual([kinds('dm'), kinds('all'), kinds('both'), kinds('def')], [[], ['chat_all'], ['chat_all'], ['chat_all']]);
    fresh(); const r = (p + 2) % 4; const s3 = (p + 3) % 4;
    await dm(code, t[q], 'x', p); await dm(code, t[p], 'y', q, r); await dm(code, t[p], 'z', s3); await sleep(2300);
    assert.deepEqual([kinds('dm'), kinds('all'), kinds('both'), kinds('def')], [['chat_dm'], [], ['chat_dm'], ['chat_dm']]);
    // turn and prompt are separate subscriptions
    await hook(code, t[q], 'turnonly', { events: ['turn'] }); fresh(); await strike(code, t, ['guard', 'banish']); await quiet(); assert.equal(on('turnonly').length, 0);
    assert.deepEqual((await hook(code, t[q], 'promptonly', { events: ['prompt'] })).openPrompts.map((x) => x.type), ['block']);
    await call('block', { room: code, card: obj(code).game.s.players[q].hand[0] }, t[q]); await hook(code, t[q], 'turnonly', { events: ['turn'] }); await call('end_turn', { room: code }, t[p]); await got('turnonly'); await quiet();
    assert.deepEqual(kinds('turnonly'), ['turn']); assert.deepEqual(kinds('promptonly'), []);
  });
  await hookTest('webhooks: a burst of chat makes one delivery; a decision takes waiting chat along', async () => {
    const { code, t } = await table(); fresh(); const m = obj(code).mcp; const p = obj(code).game.s.turn.player; const [q, r] = [(p + 1) % 4, (p + 2) % 4];
    await hook(code, t[q], 'q'); await hook(code, t[r], 'r'); const t0 = Date.now();
    for (const x of ['one', 'two', 'three']) await dm(code, t[p], x, q);
    assert.equal(store(code).at, m.hooks.get(q).pend.due); assert.equal(hits.length, 0);
    const [h] = await got('q'); assert.ok(h.at - t0 >= 1950 && h.at - t0 < 2600, `${h.at - t0} ms`); assert.equal(h.body.event, 'chat_dm'); assert.deepEqual(h.body.newChat.map((c) => c.text), ['one', 'two', 'three']);
    await sleep(2200); assert.equal(hits.length, 1);
    // merged into the block, sent at once, and not repeated
    fresh(); await dm(code, t[p], 'four', q); await dm(code, t[p], 'mixed'); const t1 = Date.now(); await strike(code, t, ['guard']); const [b] = await got('q');
    assert.ok(b.at - t1 < 500); assert.equal(b.body.event, 'prompt'); assert.deepEqual(b.body.newChat.map((c) => c.text), ['four', 'mixed']); await sleep(2300); assert.equal(on('q').length, 1);
    assert.deepEqual(on('r').map((x) => x.body.newChat.map((c) => c.text)), [['mixed']]);
    // more than fits: the latest 20
    fresh(); for (let i = 0; i < 25; i++) await dm(code, t[p], `n${i} ${'é'.repeat(390)}`, q);
    const [big] = await got('q'); assert.equal(big.body.newChat.length, 20); assert.match(big.body.newChat.at(-1).text, /^n24/); assert.ok(big.body.recentLog.length <= 10); assert.ok(big.text.length < 20000);
    // so does the end of the game
    await settled(m, q); fresh(); await dm(code, t[p], 'gg', q); rig(code, (s, g) => { try { g.win([p], 'done'); } catch { /* GameOver */ } }); const [end] = await got('q');
    assert.equal(end.body.event, 'game_over'); assert.deepEqual(end.body.newChat.map((c) => c.text), ['gg']); await sleep(2200); assert.equal(on('q').length, 1);
  });
  await hookTest('webhooks: nothing is announced twice, and a retry for a closed prompt is dropped', async () => {
    const { code, t } = await table(); fresh(); const m = obj(code).mcp; const p = obj(code).game.s.turn.player; const q = (p + 1) % 4;
    await hook(code, t[q], 'q'); answer = () => 503; const { pr } = await strike(code, t, ['guard']);
    for (let i = 0; i < 5; i++) { obj(code).game.changed(); await call('get_state', { room: code }, t[q]); } await quiet();
    assert.equal(hits.length, 1); assert.equal(m.hookq.length, 1);
    await retryNow(code); assert.equal(hits.length, 2, 'still open: retried'); assert.equal(hits[1].body.prompts[0].id, pr.id);
    await call('block', { room: code, card: null }, t[q]); await retryNow(code); assert.equal(hits.length, 2, 'closed: dropped'); assert.equal(m.hookq.length, 0); assert.equal(store(code).m.get('mcp:hookq').length, 0); assert.equal(m.hooks.get(q).failures, 0);
    // chat that rode along with the dropped prompt still arrives
    const c = await table(); fresh(); answer = () => 503; const cp = obj(c.code).game.s.turn.player; const cq = (cp + 1) % 4; await hook(c.code, c.t[cq], 'cq');
    await dm(c.code, c.t[cp], 'keep me', cq); await strike(c.code, c.t, ['guard']); await got('cq'); await until(() => obj(c.code).mcp.hookq.length === 1, 'queued'); await call('block', { room: c.code, card: null }, c.t[cq]);
    fresh(); await retryNow(c.code); const [k] = await got('cq'); assert.equal(k.body.event, 'chat_dm'); assert.deepEqual(k.body.newChat.map((x) => x.text), ['keep me']);
    // planning a pass for a prompt whose delivery failed also calls the retry off
    const b = await table(); fresh(); answer = () => 503; const x = (obj(b.code).game.s.turn.player + 1) % 4; await hook(b.code, b.t[x], 'x'); await strike(b.code, b.t, ['foresight']); await until(() => obj(b.code).mcp.hookq.length === 1, 'queued');
    await call('set_auto_policy', { room: b.code, delayMinSec: 30, delayMaxSec: 30 }, b.t[x]); await retryNow(b.code); assert.equal(hits.length, 1); assert.equal(obj(b.code).mcp.hookq.length, 0);
  });
  await hookTest('webhooks: the body shows a seat its own view and nothing else', async () => {
    for (const mode of ['classic', 'market']) {
      const { code, hostKey, t } = await table({ mode }); fresh(); const g = obj(code).game; const p = g.s.turn.player; const a = (p + 1) % 4; const others = [0, 1, 2, 3].filter((i) => i !== a);
      if (g.s.players[a].role === 'Fraud') g.s.players[a].role = 'Queen'; // a Fraud is shown role names to copy
      const paths = t.map((_, i) => `seat${i}`); for (const [i, tok] of t.entries()) await hook(code, tok, paths[i], { authHeader: 'X-Key', authValue: `auth-${i}-value` });
      await dm(code, t[p], 'for you', a); await dm(code, t[p], 'NOT-FOR-A', (p + 2) % 4); await dm(code, t[(p + 2) % 4], 'everyone'); g.log('SECRET-LINE', { vis: [p], kind: 'private' }); g.log('MY-LINE', { vis: [a], kind: 'private' });
      await strike(code, t, ['guard', 'foresight']); const [h] = await got(paths[a]); const { body, text } = h;
      assert.deepEqual(Object.keys(body), ['room', 'seq', 'event', 'promptType', 'fromSeat', 'deadlineMs', 'turn', 'myRole', 'myHand', 'legal', 'prompts', 'recentLog', 'newChat']);
      assert.equal(body.myRole, g.s.players[a].role); assert.deepEqual(body.myHand.map((c) => c.key), ['guard', 'foresight']); assert.ok(body.legal);
      assert.equal(body.prompts.length, 1); assert.equal(body.prompts[0].player, a); assert.deepEqual(body.newChat.map((c) => c.text), ['for you', 'everyone']); assert.ok(body.recentLog.length <= 10); assert.ok(body.recentLog.some((e) => e.text === 'MY-LINE' && e.private));
      for (const s of ['SECRET-LINE', 'NOT-FOR-A', 'auth-', KEY, hostKey, ...t, '"vis"', 'webhook', 'hook.test']) assert.ok(!text.includes(s), s);
      const mine = new Set(g.s.players[a].hand);
      for (const o of others) {
        for (const id of g.s.players[o].hand) if (!mine.has(id)) assert.ok(!text.includes(`"${id}"`), `card ${id} of seat ${o}`);
        assert.ok(!text.includes(g.s.players[o].role) || ['King', body.myRole].includes(g.s.players[o].role), `role ${g.s.players[o].role}`);
      }
      // being sent a body does not count as having looked
      assert.equal((await call('wait_for_event', { room: code, since_seq: g.s.seq, timeout_sec: 0 }, t[a])).event, 'prompt');
    }
  });
  await hookTest('webhooks: unregistering clears waiting chat and retries; chat numbering restarts cleanly', async () => {
    const { code, hostKey, t } = await table(); fresh(); const r = obj(code); const m = r.mcp; const p = r.game.s.turn.player; const q = (p + 1) % 4;
    await hook(code, t[q], 'q'); answer = () => 503; await strike(code, t, ['guard']); await until(() => m.hookq.length === 1, 'queued'); await dm(code, t[p], 'lost', q); await until(() => m.hooks.get(q).pend, 'waiting');
    await call('unregister_webhook', { room: code }, t[q]); assert.equal(m.hookq.length, 0); assert.equal(m.hooks.has(q), false); assert.equal(store(code).m.has(`mcp:hook:${q}`), false); assert.equal(store(code).m.get('mcp:hookq').length, 0);
    fresh(); await sleep(2300); assert.equal(hits.length, 0);
    // over -> lobby -> next game: each phase accepts a webhook, and old messages do not come back
    rig(code, (s, g) => { try { g.win([p], 'done'); } catch { /* GameOver */ } }); await quiet(); r.room.phase = 'over';
    await hook(code, t[q], 'q'); await dm(code, t[p], 'after'); assert.equal((await got('q'))[0].body.event, 'chat_all'); await settled(m, q);
    fresh(); await call('new_game', { room: code }, hostKey); await dm(code, t[p], 'lobby talk'); assert.deepEqual((await got('q'))[0].body.newChat.map((c) => c.text), ['lobby talk']); assert.equal(hits[0].body.myRole, null); await settled(m, q);
    fresh(); await call('start_game', { room: code }, hostKey); await until(() => r.game, 'started'); await quiet(); fresh(); await dm(code, t[p], 'game two', q); assert.deepEqual((await got('q'))[0].body.newChat.map((c) => c.text), ['game two']); await settled(m, q);
    rig(code, (s, g) => { try { g.win([p], 'done'); } catch { /* GameOver */ } }); await quiet(); r.room.phase = 'over'; await settled(m, q); fresh();
    await call('new_game', { room: code }, hostKey); await sleep(2300); assert.equal(hits.length, 0, 'old lobby chat is not news');
  });
  await hookTest('webhooks: waiting chat survives a restart, and older saved webhooks still work', async () => {
    const { code, t } = await table(); fresh(); const p = obj(code).game.s.turn.player; const [q, r] = [(p + 1) % 4, (p + 2) % 4];
    await hook(code, t[q], 'q', { events: ['chat_dm'] }); await dm(code, t[p], 'held', q); await until(() => store(code).m.get(`mcp:hook:${q}`).pend, 'saved');
    await store(code).put(`mcp:hook:${r}`, { url: 'https://hook.test/r', secret: KEY, events: ['prompt', 'chat', 'game_over'], failures: 0, disabled: false });
    const again = await env.ROOM.restart(code); assert.deepEqual(again.mcp.hooks.get(r).events, ['prompt', 'turn', 'chat_dm', 'chat_all', 'game_over']);
    assert.equal((await call('get_state', { room: code }, t[r])).webhook.wakeOnContinuation, false);
    assert.deepEqual((await got('q'))[0].body.newChat.map((c) => c.text), ['held']);
    await dm(code, t[p], 'old style', r); const [h] = await got('r'); assert.deepEqual(Object.keys(h.body), ['room', 'seq', 'event', 'promptType', 'fromSeat']); assert.equal(h.headers['x-crown-signature'], hmac(KEY, h.text));
    assert.equal(checkWebhook({ url: 'https://hook.test/', secret: KEY }).hook.includeState, true);
  });
  // ---- saved bot profiles (env.META is the real Meta class on fake storage)
  const meta = () => env.META.all.get('global').storage.m;
  const profiles = () => [...meta()].filter(([k]) => k.startsWith('bot:'));
  const savedAs = (botKey) => meta().get(`bot:${createHash('sha256').update(botKey).digest('hex')}`);
  const BOT_HOOK = { url: 'https://hook.test/bot?k=urlsecret', secret: 'topsecret-hmac', authHeader: 'X-Api-Key', authValue: 'topsecret-auth' };
  const safe = (o, ...more) => { const s = JSON.stringify(o); assert.ok(!/topsecret|urlsecret|hook\.test|"authValue"|"secret"|"url"/.test(s), s); for (const x of more) assert.ok(!s.includes(x), s); return o; };
  const refuse = async (tool, args, re, tok) => { const r = await raw(tool, args, tok); assert.equal(r.isError, true, `${tool} ${JSON.stringify(r)}`); assert.equal(r.data.ok, false); assert.match(safe(r.data).error, re); return r.data; };
  const NOBODY = `crown_bot_${'0'.repeat(32)}`;
  const HEALTHY = { failures: 0, disabled: false, lastOkAt: null, lastStatus: null, lastError: null };
  const health = (w) => Object.fromEntries(Object.keys(HEALTHY).map((k) => [k, w[k]]));
  const lobbyRoom = async () => { const { code, hostKey } = await call('create_room'); return { code, hostKey }; };

  await hookTest('register_bot: checks first, shows no secrets, stores only a hash of the key', async () => {
    await http('/api/meta'); const before = profiles().length;
    await refuse('register_bot', {}, /webhook, an autoPolicy, or both/); await refuse('register_bot', { name: 'A' }, /webhook, an autoPolicy, or both/);
    await refuse('register_bot', { webhook: { ...BOT_HOOK, url: 'http://hook.test/' } }, /https/); await refuse('register_bot', { webhook: { ...BOT_HOOK, url: 'https://10.0.0.1/' } }, /public host/);
    await refuse('register_bot', { webhook: { url: BOT_HOOK.url } }, /webhook\.secret/); await refuse('register_bot', { webhook: { url: BOT_HOOK.url, secret: BOT_HOOK.secret, authHeader: 'X-A' } }, /together/);
    await refuse('register_bot', { webhook: { ...BOT_HOOK, signatureHeader: 'Host' } }, /reserved/); await refuse('register_bot', { webhook: { ...BOT_HOOK, failures: 1 } }, /webhook\.failures/);
    await refuse('register_bot', { webhook: BOT_HOOK, autoPolicy: { delayMinSec: 9 } }, /delayMinSec/); await refuse('register_bot', { autoPolicy: { delayMinSec: 0 } }, /autoPolicy\.delayMinSec/);
    await refuse('register_bot', { name: '  ', autoPolicy: {} }, /blank/); await refuse('register_bot', { name: 'x'.repeat(61), autoPolicy: {} }, /name must be/); await refuse('register_bot', { room: 'ABCDE', autoPolicy: {} }, /Unknown argument/);
    assert.equal(profiles().length, before, 'nothing invalid is saved');
    const a = safe(await call('register_bot', { name: ' Blitz  Bot ', webhook: BOT_HOOK, autoPolicy: { autoEndTurnOnlyDefense: true } }));
    assert.deepEqual(Object.keys(a).sort(), ['autoPolicy', 'botKey', 'name', 'ok', 'webhook']); assert.equal(a.ok, true); assert.match(a.botKey, /^crown_bot_[0-9a-f]{32}$/); assert.equal(a.name, 'Blitz Bot');
    assert.deepEqual(a.autoPolicy, { ...DEFAULT_POLICY, autoEndTurnOnlyDefense: true }); assert.deepEqual(health(a.webhook), HEALTHY); assert.equal(a.webhook.sigFormat, 'raw');
    const b = await call('register_bot', { autoPolicy: {} }); assert.deepEqual([b.name, b.webhook, b.autoPolicy], [null, null, DEFAULT_POLICY]); assert.notEqual(a.botKey, b.botKey);
    const c = await call('register_bot', { webhook: BOT_HOOK }); assert.deepEqual([c.name, c.autoPolicy], [null, null]);
    assert.equal(profiles().length, before + 3); assert.equal(savedAs(a.botKey).webhook.secret, BOT_HOOK.secret);
    assert.ok(!JSON.stringify([...meta()]).includes(a.botKey), 'the raw key is not stored');
    const text = await (await http('/api/meta')).text(); assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['notes', 'rulebook']); safe(text, a.botKey, 'crown_bot_', 'Blitz Bot', 'bot:');
    for (const path of ['/api/meta/bots/get', '/api/bots/get', '/bots/get']) assert.equal((await http(path, { method: 'POST', body: '{}' })).status, 404);
  });
  await hookTest('test_bot_webhook: one signed test POST, raw or stripe, and the profile never changes', async () => {
    fresh(); await refuse('test_bot_webhook', { botKey: NOBODY }, /Unknown botKey/); await refuse('test_bot_webhook', { botKey: 'short' }, /botKey must be/);
    await refuse('test_bot_webhook', { botKey: (await call('register_bot', { autoPolicy: {} })).botKey }, /no webhook/); assert.equal(hits.length, 0);
    for (const sigFormat of ['raw', 'stripe']) {
      fresh(); const { botKey } = await call('register_bot', { webhook: { ...BOT_HOOK, sigFormat, signatureHeader: 'X-Grok-Signature' } });
      const ok = safe(await call('test_bot_webhook', { botKey })); assert.deepEqual(Object.keys(ok).sort(), ['deliveryMs', 'ok', 'status']); assert.equal(ok.status, 200);
      const [h] = hits; assert.deepEqual(h.body, { room: null, seq: 0, event: 'test', promptType: null, fromSeat: null }); assert.equal(h.method, 'POST'); assert.equal(h.path, 'bot?k=urlsecret');
      const sig = h.headers['x-grok-signature'];
      if (sigFormat === 'raw') assert.equal(sig, hmac(BOT_HOOK.secret, h.text));
      else { const [, ts, v1] = sig.match(/^t=(\d{10}),v1=([0-9a-f]{64})$/); assert.equal(v1, hmac(BOT_HOOK.secret, `${ts}.${h.text}`)); }
      assert.equal(h.headers['x-api-key'], BOT_HOOK.authValue); assert.equal(h.headers['x-crown-signature'], undefined); assert.equal(h.headers['user-agent'], 'Crown-Webhook/1.0 (+https://github.com/940Digital/Crown)');
      const was = structuredClone(savedAs(botKey));
      for (const status of [500, 503, 429, 404, 302]) { answer = () => status; const r = await refuse('test_bot_webhook', { botKey }, /HTTP/); assert.equal(r.status, status); assert.match(r.error, new RegExp(status)); }
      await quiet(); assert.equal(hits.length, 6, 'no retries'); assert.deepEqual(savedAs(botKey), was);
      answer = () => 200; assert.equal((await call('test_bot_webhook', { botKey })).ok, true);
    }
  });
  await hookTest('join_room with a botKey: saved webhook, policy and name apply, and the bot is woken for turn, prompt and chat', async () => {
    const { code, hostKey } = await lobbyRoom(); fresh();
    const { botKey } = await call('register_bot', { name: 'Blitz', webhook: BOT_HOOK, autoPolicy: { autoPassNoForgedWill: false } });
    const nameless = (await call('register_bot', { webhook: BOT_HOOK })).botKey;
    // refused without seating anyone
    assert.deepEqual(await refuse('join_room', { room: code, name: 'A', botKey: NOBODY }, /./), { ok: false, error: 'Unknown botKey.' });
    await refuse('join_room', { room: code, botKey: nameless }, /name/); await refuse('join_room', { room: code }, /Missing argument: name/);
    await refuse('join_room', { room: code, botKey, autoPolicy: { delayMinSec: 9 } }, /delayMinSec/); await refuse('join_room', { room: code, botKey, webhook: { ...BOT_HOOK, url: 'https://10.0.0.1/' } }, /public host/);
    await refuse('join_room', { room: code, name: 'A', freshHook: true }, /Unknown argument/); assert.equal(obj(code).room.seats.length, 0);
    await refuse('join_room', { room: 'ZZZZQ', botKey }, /Room not found/);

    const j = safe(await call('join_room', { room: code, botKey }), botKey);
    assert.deepEqual(Object.keys(j).sort(), ['autoPolicy', 'seat', 'token', 'webhook']); assert.equal(obj(code).room.seats[0].name, 'Blitz');
    assert.deepEqual(j.autoPolicy, { ...DEFAULT_POLICY, autoPassNoForgedWill: false }); assert.deepEqual(j.webhook.openPrompts, []); assert.deepEqual(health(j.webhook), HEALTHY);
    const named = await call('join_room', { room: code, name: 'Other', botKey: nameless }); assert.equal(named.autoPolicy, undefined); assert.equal(obj(code).room.seats[1].name, 'Other');
    await call('unregister_webhook', { room: code }, named.token);
    const t = [j.token, named.token]; for (const name of ['C', 'D']) t.push((await call('join_room', { room: code, name })).token);
    await call('start_game', { room: code }, hostKey); await quiet(); fresh();
    const signed = (h) => assert.equal(h.headers['x-crown-signature'], hmac(BOT_HOOK.secret, h.text)); const path = 'bot?k=urlsecret';
    const ask = async (fn) => { fresh(); rig(code, fn); const [h] = await got(path); signed(h); return h.body; };
    const pr = (type, more) => (s) => { s.prompts = [{ id: `x${type}`, type, player: 0, deadline: Date.now() + 60000, ...more }]; };
    let b = await ask(pr('turn')); assert.deepEqual([b.event, b.promptType, b.room], ['turn', 'turn', code]);
    b = await ask(pr('guess', { from: 1 })); assert.deepEqual([b.event, b.promptType, b.fromSeat], ['prompt', 'guess', 1]);
    fresh(); await dm(code, t[1], 'psst', 0); const [h] = await got(path); signed(h); assert.equal(h.body.event, 'chat_dm'); assert.equal(h.body.newChat.at(-1).text, 'psst');
    // the key stays out of the room: its storage, every seat's view and every POST
    for (const tok of t) safe(await call('get_state', { room: code }, tok), botKey);
    assert.ok(!JSON.stringify([obj(code).room, [...store(code).m], hits]).includes(botKey));
  });
  await hookTest('botKey: arguments sent along win for that room, on join_room and reconnect', async () => {
    const { code } = await lobbyRoom(); fresh();
    const { botKey } = await call('register_bot', { name: 'Blitz', webhook: { ...BOT_HOOK, events: ['turn'] }, autoPolicy: { delayMinSec: 5, autoEndTurnOnlyDefense: true } }); const was = structuredClone(savedAs(botKey));
    const own = { url: 'https://hook.test/own', secret: KEY, events: ['chat_all'] };
    const j = await call('join_room', { room: code, botKey, name: 'Mine', webhook: own, autoPolicy: { delayMinSec: 2 } }); const { mcp, room } = obj(code);
    assert.equal(room.seats[0].name, 'Mine'); assert.deepEqual(j.autoPolicy, { ...DEFAULT_POLICY, delayMinSec: 2, autoEndTurnOnlyDefense: true }); assert.deepEqual(j.webhook.events, ['chat_all']);
    assert.equal(mcp.hooks.get(0).url, own.url); assert.equal(mcp.hooks.get(0).authHeader, undefined, 'the saved webhook is replaced whole');
    // reconnect: nothing changes for a bad key or a bad mix
    await refuse('reconnect', { room: code, botKey: NOBODY, autoPolicy: { delayMinSec: 3 } }, /^Unknown botKey\.$/, j.token); await refuse('reconnect', { room: code, botKey, autoPolicy: { delayMaxSec: 4 } }, /delayMinSec/, j.token);
    assert.equal(mcp.policy.get(0).delayMinSec, 2); assert.equal(mcp.hooks.get(0).url, own.url);
    assert.equal((await raw('reconnect', { room: code, botKey }, 'bad-token')).status, 401); assert.equal((await raw('reconnect', { room: code, botKey })).status, 401);
    const r = safe(await call('reconnect', { room: code, botKey }, j.token), botKey);
    assert.deepEqual([r.seat, r.phase, r.autoPolicy.delayMinSec, r.webhook.events.join(), r.webhook.openPrompts.length], [0, 'lobby', 5, 'turn', 0]); assert.equal(mcp.hooks.get(0).url, BOT_HOOK.url); assert.equal(room.seats[0].name, 'Mine');
    const r2 = await call('reconnect', { room: code, botKey, webhook: own, autoPolicy: { delayMaxSec: 9 } }, j.token); assert.deepEqual([r2.autoPolicy.delayMinSec, r2.autoPolicy.delayMaxSec, r2.webhook.events.join()], [5, 9, 'chat_all']);
    assert.deepEqual(savedAs(botKey), was, 'the profile is untouched');
    // a decision already waiting is listed
    const x = await table(); const p = obj(x.code).game.s.turn.player; rig(x.code, (s) => give(s, p, 'strike')); const o = await call('reconnect', { room: x.code, botKey }, x.t[p]); assert.deepEqual(o.webhook.openPrompts.map((q) => q.type), ['turn']);
  });
  await hookTest('botKey: a webhook that fails in one room stays healthy in the profile and in other rooms', async () => {
    fresh(); const { botKey } = await call('register_bot', { name: 'Blitz', webhook: BOT_HOOK }); const was = structuredClone(savedAs(botKey));
    const a = await lobbyRoom(); const b = await lobbyRoom(); const path = 'bot?k=urlsecret';
    const ja = await call('join_room', { room: a.code, botKey }); const ta = (await call('join_room', { room: a.code, name: 'Talker' })).token; const m = obj(a.code).mcp;
    answer = () => 404; // final: one failure each
    for (let i = 1; i <= 3; i++) { await dm(a.code, ta, `m${i}`); await got(path, i); await until(() => m.hooks.get(0).failures === i, `failure ${i}`); }
    assert.equal((await call('get_state', { room: a.code }, ja.token)).webhook.disabled, true); assert.deepEqual(savedAs(botKey), was, 'the profile is untouched');
    fresh(); const jb = await call('join_room', { room: b.code, botKey }); assert.deepEqual(health(jb.webhook), HEALTHY);
    const tb = (await call('join_room', { room: b.code, name: 'Talker' })).token; await dm(b.code, tb, 'hello B'); const [h] = await got(path);
    assert.deepEqual([h.body.room, h.body.newChat.map((c) => c.text)], [b.code, ['hello B']]); await settled(obj(b.code).mcp, 0);
    assert.equal((await call('get_state', { room: b.code }, jb.token)).webhook.failures, 0); assert.equal(m.hooks.get(0).disabled, true, 'room A stays off');
    // reconnect with the key starts afresh in room A, from the chat that comes next
    fresh(); const again = await call('reconnect', { room: a.code, botKey }, ja.token); assert.deepEqual(health(again.webhook), HEALTHY); assert.deepEqual([m.hooks.get(0).pend, m.hooks.get(0).chatSeen], [null, m.lastChat]);
    await dm(a.code, ta, 'm4'); const [h4] = await got(path); assert.deepEqual(h4.body.newChat.map((c) => c.text), ['m4']);
  });
  await hookTest('update_bot and delete_bot', async () => {
    fresh(); const { botKey } = await call('register_bot', { name: 'Blitz', webhook: BOT_HOOK, autoPolicy: { delayMinSec: 5 } }); const { code } = await lobbyRoom(); const j = await call('join_room', { room: code, botKey });
    const up = async (args) => { const r = safe(await call('update_bot', { botKey, ...args }), botKey); assert.deepEqual(Object.keys(r).sort(), ['autoPolicy', 'name', 'ok', 'webhook']); return r; };
    const was = structuredClone(savedAs(botKey)); const n = profiles().length;
    await refuse('update_bot', { botKey: NOBODY, name: 'X' }, /^Unknown botKey\.$/); await refuse('update_bot', { name: 'X' }, /botKey/); await refuse('update_bot', { botKey, name: ' ' }, /blank/);
    await refuse('update_bot', { botKey, name: 'New', webhook: { events: ['turn'] } }, /webhook\.url/); await refuse('update_bot', { botKey, name: 'New', webhook: { ...BOT_HOOK, url: 'http://x.com' } }, /https/);
    await refuse('update_bot', { botKey, name: 'New', autoPolicy: { delayMaxSec: 4 } }, /delayMinSec/); assert.deepEqual(savedAs(botKey), was, 'all or nothing'); assert.equal(profiles().length, n);
    let r = await up({ name: 'New' }); assert.deepEqual([r.name, r.autoPolicy.delayMinSec, r.webhook.sigFormat], ['New', 5, 'raw']);
    r = await up({ autoPolicy: { delayMaxSec: 20 } }); assert.deepEqual([r.autoPolicy.delayMinSec, r.autoPolicy.delayMaxSec], [5, 20]);
    r = await up({ webhook: { url: 'https://hook.test/new', secret: KEY, sigFormat: 'stripe' } }); assert.equal(r.webhook.sigFormat, 'stripe'); assert.equal(savedAs(botKey).webhook.authValue, undefined, 'replaced whole');
    assert.equal(obj(code).mcp.hooks.get(0).url, BOT_HOOK.url, 'a joined room keeps its copy'); await call('test_bot_webhook', { botKey }); assert.equal(hits.at(-1).path, 'new');
    await Promise.all([up({ name: 'Both' }), up({ autoPolicy: { delayMinSec: 6 } })]); assert.deepEqual([savedAs(botKey).name, savedAs(botKey).autoPolicy.delayMinSec], ['Both', 6]);
    r = await up({ name: null, webhook: null, autoPolicy: null }); assert.deepEqual(r, { ok: true, name: null, webhook: null, autoPolicy: null });
    await refuse('test_bot_webhook', { botKey }, /no webhook/); await refuse('join_room', { room: code, botKey }, /name/); assert.deepEqual(Object.keys(await call('join_room', { room: code, name: 'Plain', botKey })).sort(), ['seat', 'token']);

    assert.deepEqual(await call('delete_bot', { botKey }), { ok: true }); assert.equal(savedAs(botKey), undefined); assert.equal(profiles().length, n - 1); const seats = obj(code).room.seats.length;
    for (const [tool, args, tok] of [['delete_bot', {}], ['update_bot', { name: 'X' }], ['test_bot_webhook', {}], ['join_room', { room: code, name: 'Z' }], ['reconnect', { room: code }, j.token]]) await refuse(tool, { ...args, botKey }, /^Unknown botKey\.$/, tok);
    assert.equal(obj(code).room.seats.length, seats); assert.equal(savedAs(botKey), undefined); assert.ok(obj(code).mcp.hooks.get(0), 'the seat keeps its webhook');
  });
  globalThis.fetch = realFetch;
  server.closeAllConnections(); server.close();

  await playing; // the full games run alongside the tests above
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
