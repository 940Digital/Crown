// Exact checks of single rules, on a clock the test controls: node test/rules.mjs
import assert from 'node:assert/strict';
import { Game } from '../src/engine.js';
import { CARDS, MODES, DEFAULT_MODE } from '../src/cards.js';

const settle = () => new Promise((r) => setImmediate(r));

// Player 0 is on turn. hands: card keys per player; anyone left out holds nothing.
async function game(hands, { mode, roles = {}, edit = () => {}, ...opts } = {}) {
  const s = Game.newState(['a', 'b', 'c', 'd'], 5, { mode });
  s.turn.player = 0;
  for (const pl of s.players) { s.actionDeck.push(...pl.hand); pl.hand = []; }
  const ids = Object.entries(hands).map(([p, keys]) => keys.map((key) => {
    if (key === 'crown') { s.crown.center = false; s.players[p].hand.push(s.crown.id); return s.crown.id; }
    const id = [...s.actionDeck, ...s.roleDeck.map((c) => c.harm)].find((x) => x && s.cards[x] === key);
    assert.ok(id, `no ${key}`);
    s.actionDeck = s.actionDeck.filter((x) => x !== id); s.roleDeck = s.roleDeck.filter((c) => c.harm !== id);
    s.players[p].hand.push(id);
    return id;
  }));
  for (const [p, role] of Object.entries(roles)) s.players[p].role = role;
  edit(s);
  const clock = { t: 1000, timers: new Set() };
  const g = new Game(s, {
    responseMs: 100, turnMs: 500, now: () => clock.t,
    setTimer: (fn, ms) => { const x = { fn, at: clock.t + ms }; clock.timers.add(x); return x; }, clearTimer: (x) => clock.timers.delete(x), ...opts,
  });
  clock.pass = async (ms) => { clock.t += ms; for (const x of [...clock.timers]) if (x.at <= clock.t && clock.timers.delete(x)) x.fn(); await settle(); };
  g.run().catch((e) => { throw e; });
  await settle();
  const ask = (p) => g.s.prompts.find((x) => x.player === p);
  const say = async (p, resp) => { const e = g.respond(p, ask(p)?.id, resp); await settle(); return e; };
  const ok = async (p, resp) => assert.equal(await say(p, resp), null);
  const keys = (p) => g.pl(p).hand.map((id) => g.key(id)).sort();
  const sees = (p, re) => g.view(p).log.some((e) => re.test(e.text));
  const noBlock = async (...ps) => { for (const p of ps) { assert.equal(ask(p).type, 'block'); await ok(p, { card: null }); } };
  return { g, s, ids, clock, ask, say, ok, keys, sees, noBlock };
}

const tests = {
  'Black Market is the default, and Betray is gone': () => {
    assert.equal(DEFAULT_MODE, 'market'); assert.equal(Object.keys(MODES)[0], 'market');
    assert.equal(Game.newState(['a', 'b', 'c', 'd'], 1).mode, 'market');
    assert.equal(CARDS.betray, undefined);
    for (const [mode, n] of [['market', 26], ['classic', 29]]) {
      const s = Game.newState(['a', 'b', 'c', 'd'], 1, { mode });
      assert.equal(s.actionDeck.length + 12, n); for (const k of ['tax', 'grandPlan']) assert.ok(Object.values(s.cards).includes(k));
    }
  },
  'a game saved with a Betray card loads without it': () => {
    const s = Game.newState(['a', 'b', 'c', 'd'], 1); s.cards.old = 'betray'; s.players[2].hand.push('old');
    const g = new Game(s); assert.ok(!('old' in s.cards)); assert.equal(g.pl(2).hand.length, 3);
  },
  'an accepted gift goes straight back to the giver\'s turn': async () => {
    const x = await game({ 0: ['strike'] });
    await x.ok(0, { type: 'give', to: 1, cards: x.ids[0] }); await x.ok(1, { accept: true });
    assert.deepEqual(x.g.s.prompts.map((p) => [p.player, p.type]), [[0, 'turn']]); assert.deepEqual(x.keys(1), ['strike']);
  },
  'Spy: private by default or by choice, public for everyone': async () => {
    for (const mode of [undefined, 'private', 'public']) {
      const x = await game({ 0: ['spy'], 1: ['guard', 'steal'] });
      await x.ok(0, { type: 'play', card: x.ids[0][0], target: 1, mode }); await x.ok(1, { card: null });
      const hand = /hand: .*guard.*steal/;
      assert.equal(x.sees(0, hand), true); for (const p of [2, 3, null]) assert.equal(x.sees(p, hand), mode === 'public', `${mode} ${p}`);
    }
    const x = await game({ 0: ['spy'], 1: ['guard'] });
    assert.match(await x.say(0, { type: 'play', card: x.ids[0][0], target: 1, mode: 'crown' }), /public.*private/);
    await x.ok(0, { type: 'play', card: x.ids[0][0], target: 1, mode: 'public' }); await x.ok(1, { card: x.ids[1][0] });
    assert.equal(x.sees(2, /sees/), false, 'blocked');
  },
  'Expose: public by default or by choice, private for the player only': async () => {
    for (const mode of [undefined, 'public', 'private']) {
      const x = await game({ 0: ['expose'] }, { roles: { 1: 'Jester' } }); const open = mode !== 'private';
      await x.ok(0, { type: 'play', card: x.ids[0][0], target: 1, mode }); await x.ok(1, { card: null });
      assert.equal(x.g.pl(1).revealed, open);
      assert.equal(x.g.view(0).players[1][open ? 'role' : 'known'], 'Jester');
      for (const p of [2, 3, null]) { const v = x.g.view(p).players[1]; assert.equal(v.role, open ? 'Jester' : null); assert.equal(v.known, null); assert.equal(x.sees(p, /\[\[p:1\]\].*Jester/), open); }
    }
  },
  'Tax: everyone with cards picks one at the same time, unseen by the others': async () => {
    const x = await game({ 0: ['tax'], 1: ['strike', 'guard'], 2: ['crown', 'steal'] });
    await x.ok(0, { type: 'play', card: x.ids[0][0] }); assert.deepEqual(x.g.s.prompts.map((p) => [p.player, p.type]), [[1, 'block'], [2, 'block']]); await x.noBlock(1, 2);
    assert.deepEqual(x.g.s.prompts.map((p) => [p.player, p.type]), [[1, 'tax'], [2, 'tax']]);
    assert.ok(await x.say(1, { card: null })); assert.ok(await x.say(1, { card: x.ids[2][1] }));
    await x.ok(1, { card: x.ids[1][1] }); assert.deepEqual(x.keys(0), []); await x.ok(2, { card: x.ids[2][0] });
    assert.deepEqual([x.keys(0), x.keys(1), x.keys(2)], [['crown', 'guard'], ['strike'], ['steal']]);
    assert.ok(x.sees(0, /gave you: .*guard/)); assert.ok(!x.sees(3, /guard|gave/)); assert.ok(!x.sees(2, /guard/));
    assert.deepEqual(x.g.s.discard.map((c) => x.g.key(c)), ['tax']);
  },
  'Tax: running out of time gives a random card, but not the Crown': async () => {
    const x = await game({ 0: ['tax'], 1: ['crown', 'steal'] });
    await x.ok(0, { type: 'play', card: x.ids[0][0] }); await x.clock.pass(100); assert.equal(x.ask(1).type, 'tax'); await x.clock.pass(100);
    assert.deepEqual([x.keys(0), x.keys(1)], [['steal'], ['crown']]);
  },
  'Tax: a Poison Cup kills, and whoever paid with it is the killer': async () => {
    const x = await game({ 0: ['tax'], 1: ['steal'], 2: ['poisonCup'] }, { roles: { 0: 'King' } });
    await x.ok(0, { type: 'play', card: x.ids[0][0] }); await x.noBlock(1, 2); await x.ok(1, { card: x.ids[1][0] }); await x.ok(2, { card: x.ids[2][0] });
    assert.equal(x.g.pl(0).lives, 1); assert.ok(x.g.hasCrown(2));
  },
  'Tax: no legal play when nobody else has cards': async () => {
    const x = await game({ 0: ['tax'] });
    assert.match(await x.say(0, { type: 'play', card: x.ids[0][0] }), /Nobody/); assert.equal(x.g.playableAtAll(0, x.ids[0][0]), false);
  },
  'Tax: a block spares only the blocker': async () => {
    const x = await game({ 0: ['tax'], 1: ['guard', 'strike'], 2: ['deflect', 'spy'], 3: ['steal'] });
    await x.ok(0, { type: 'play', card: x.ids[0][0] });
    await x.ok(1, { card: x.ids[1][0] }); await x.ok(2, { card: x.ids[2][0] }); await x.ok(3, { card: null });
    assert.deepEqual(x.g.s.prompts.map((p) => [p.player, p.type]), [[3, 'tax']]); await x.ok(3, { card: x.ids[3][0] });
    assert.deepEqual([0, 1, 2, 3].map(x.keys), [['steal'], ['strike'], ['spy', 'tax'], []]); assert.equal(x.ask(0).type, 'turn');
  },
  'Tax: a Dodge already up blocks it, and Stiff Arm ends the turn before anyone pays': async () => {
    const x = await game({ 0: ['tax'], 1: ['strike'], 2: ['stiffArm'], 3: ['steal'] }, { edit: (s) => { s.players[1].dodge[0] = true; } });
    await x.ok(0, { type: 'play', card: x.ids[0][0] }); assert.equal(x.ask(1), undefined);
    await x.ok(2, { card: x.ids[2][0] }); await x.ok(3, { card: null });
    assert.deepEqual([x.keys(1), x.keys(3)], [['strike'], ['steal']]); assert.equal(x.g.s.turn.player, 1);
  },
  'Tax: a Counterattack that kills the taxer ends it, and later blockers keep their cards': async () => {
    const x = await game({ 0: ['tax'], 1: ['counterattack'], 2: ['guard'], 3: ['steal'] }, { roles: { 0: 'Jester' } });
    await x.ok(0, { type: 'play', card: x.ids[0][0] });
    await x.ok(1, { card: x.ids[1][0] }); await x.ok(2, { card: x.ids[2][0] }); await x.ok(3, { card: null });
    await x.ok(0, { card: null }); assert.equal(x.ask(1).type, 'guess'); await x.ok(1, { role: 'Jester' });
    assert.equal(x.g.pl(0).lives, 1); assert.deepEqual([x.keys(2), x.keys(3)], [['guard'], ['steal']]); assert.ok(!x.g.s.prompts.some((p) => p.type === 'tax'));
  },
  'Grand Plan: draw five, play them, then discard to three before the end-of-turn draw': async () => {
    const x = await game({ 0: ['grandPlan', 'guard', 'steal', 'strike'] }, { edit: (s) => { const i = s.actionDeck.findIndex((id) => s.cards[id] === 'foresight'); s.actionDeck.push(...s.actionDeck.splice(i, 1)); } });
    await x.ok(0, { type: 'play', card: x.ids[0][0] });
    assert.equal(x.g.pl(0).hand.length, 8); assert.equal(x.ask(0).type, 'turn', 'no discard yet');
    await x.ok(0, { type: 'play', card: x.g.has(0, 'foresight') }); await x.ok(0, { type: 'endTurn' });
    const d = x.ask(0); assert.deepEqual([d.type, d.count, d.limit, d.why], ['discard', 4, 3, 'grandPlan']);
    await x.ok(0, { cards: d.options.slice(0, 4) }); assert.equal(x.g.pl(0).hand.length, 4, 'three kept, one drawn'); assert.equal(x.g.s.turn.player, 1);
    assert.ok(!x.g.s.turn.grandPlan, 'gone next turn');
  },
  'Grand Plan: the Crown counts toward the three but stays, and a small hand discards nothing': async () => {
    const x = await game({ 0: ['grandPlan', 'crown'] }); await x.ok(0, { type: 'play', card: x.ids[0][0] }); await x.ok(0, { type: 'endTurn' });
    const d = x.ask(0); assert.equal(d.count, 3); assert.ok(!d.options.includes(x.g.s.crown.id));
    const y = await game({ 0: ['grandPlan'] }, { edit: (s) => { s.discard = s.actionDeck.splice(0); s.actionDeck = s.discard.splice(0, 2); s.discard = []; } });
    await y.ok(0, { type: 'play', card: y.ids[0][0] }); await y.ok(0, { type: 'endTurn' }); assert.equal(y.g.s.turn.player, 1);
  },
  'pause: no timer runs, no move is accepted, and everyone keeps the time they had': async () => {
    const x = await game({ 0: ['tax'], 1: ['strike'], 2: ['guard'] });
    await x.ok(0, { type: 'play', card: x.ids[0][0] }); await x.noBlock(1, 2); await x.clock.pass(40);
    assert.equal(x.g.pause(), null); assert.match(x.g.pause(), /already/); assert.equal(x.clock.timers.size, 0);
    await x.clock.pass(100000); assert.equal(x.g.s.prompts.length, 2);
    assert.match(await x.say(1, { card: x.ids[1][0] }), /paused/); assert.match(x.g.allyGive(1, x.ids[1]), /paused/); assert.equal(x.g.chat(1, 'brb', 'all'), null);
    assert.equal(x.g.resume(), null); assert.match(x.g.resume(), /not paused/);
    await x.clock.pass(59); assert.equal(x.g.s.prompts.length, 2);
    assert.equal(x.g.pause(), null); await x.clock.pass(500); x.g.resume(); assert.equal(x.g.s.prompts.length, 2, 'paused twice');
    await x.clock.pass(1); assert.deepEqual(x.keys(0), ['guard', 'strike']); assert.equal(x.ask(0).type, 'turn');
  },
  'pause: a game started paused waits for the host': async () => {
    const x = await game({ 0: ['strike'] }, { pausedAt: 400 });
    assert.equal(x.clock.timers.size, 0); assert.equal(x.ask(0).deadline, 900); x.g.resume(); assert.equal(x.ask(0).deadline, 1500);
    await x.clock.pass(499); assert.equal(x.g.s.turn.player, 0); await x.clock.pass(1); assert.equal(x.g.s.turn.player, 1);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack}`); }
}
console.log(`\n${Object.keys(tests).length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
