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
    const id = s.actionDeck.find((x) => s.cards[x] === key);
    assert.ok(id, `no ${key}`);
    s.actionDeck = s.actionDeck.filter((x) => x !== id);
    s.players[p].hand.push(id);
    return id;
  }));
  // Harm cards go to the bottom of the deck, so nobody draws one unless a test puts it there.
  const harm = (id) => CARDS[s.cards[id]].type === 'harm';
  s.actionDeck = [...s.actionDeck.filter(harm), ...s.actionDeck.filter((id) => !harm(id))];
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
    assert.equal(CARDS.betray, undefined); assert.equal(CARDS.ambush, undefined);
    for (const [mode, n] of [['market', 32], ['classic', 34]]) {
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
  'Poison Cup: whoever held it last is the killer and gets the Crown': async () => {
    for (const roles of [{ 0: 'King' }, { 0: 'Rebel' }]) { // the King dies with the Crown in the center, or its holder dies
      const crown = roles[0] === 'King' ? [] : ['crown'];
      const x = await game({ 0: ['steal', ...crown], 1: ['poisonCup'] }, { roles });
      await x.ok(0, { type: 'play', card: x.ids[0][0], target: 1, name: 'poisonCup' });
      for (const p of [1, 2, 3]) await x.ok(p, { use: false });
      assert.equal(x.g.pl(0).lives, 1); assert.ok(x.g.hasCrown(1), 'Steal');
      const y = await game({ 0: ['misdirect'], 1: ['spy'], 2: ['poisonCup', ...crown] }, { roles: { 1: roles[0] } });
      await y.ok(0, { type: 'play', card: y.ids[0][0], a: 1, b: 2 }); await y.ok(1, { card: null }); await y.ok(2, { card: null });
      for (const p of [0, 2, 3]) await y.ok(p, { use: false });
      assert.equal(y.g.pl(1).lives, 1); assert.ok(y.g.hasCrown(2), 'Misdirect: not the player who played it');
    }
    const z = await game({ 0: ['strike'], 1: ['poisonCup'], 2: ['forgedWill'] }, { roles: { 1: 'Rebel', 2: 'King' } });
    await z.ok(0, { type: 'play', card: z.ids[0][0], target: 1 }); await z.ok(1, { card: null }); await z.ok(0, { role: 'Rebel' });
    await z.ok(0, { use: false }); await z.ok(3, { use: false }); await z.ok(2, { use: true }); for (const p of [0, 1, 3]) if (z.ask(p)?.type === 'forgedWill') await z.ok(p, { use: false });
    assert.equal(z.g.pl(2).lives, 1); assert.ok(z.g.hasCrown(1), 'Forged Will');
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
    await x.ok(0, { type: 'play', card: x.g.has(0, 'foresight') }); await x.ok(0, { card: x.ask(0).options[0] }); await x.ok(0, { type: 'endTurn' });
    const d = x.ask(0); assert.deepEqual([d.type, d.count, d.limit, d.why], ['discard', 5, 3, 'grandPlan']);
    await x.ok(0, { cards: d.options.slice(0, 5) }); assert.equal(x.g.pl(0).hand.length, 4, 'three kept, one drawn'); assert.equal(x.g.s.turn.player, 1);
    assert.ok(!x.g.s.turn.grandPlan, 'gone next turn');
  },
  'Grand Plan: the Crown counts toward the three but stays, and a small hand discards nothing': async () => {
    const x = await game({ 0: ['grandPlan', 'crown'] }); await x.ok(0, { type: 'play', card: x.ids[0][0] }); await x.ok(0, { type: 'endTurn' });
    const d = x.ask(0); assert.equal(d.count, 3); assert.ok(!d.options.includes(x.g.s.crown.id));
    const y = await game({ 0: ['grandPlan'] }, { edit: (s) => { s.actionDeck = s.actionDeck.slice(-2); } });
    await y.ok(0, { type: 'play', card: y.ids[0][0] }); await y.ok(0, { type: 'endTurn' }); assert.equal(y.g.s.turn.player, 1);
  },
  'setup: harm cards are in the action deck, and the role deck is roles only, three more than before': () => {
    for (const mode of ['market', 'classic']) for (const [n, size] of [[4, 7], [5, 8], [6, 9], [7, 9], [8, 10]]) for (let seed = 1; seed < 40; seed++) {
      const s = Game.newState(Array.from({ length: n }, (_, i) => `${i}`), seed, { mode }); const where = [...s.actionDeck, ...s.players.flatMap((p) => p.hand)];
      assert.equal(s.roleDeck.length, size); assert.ok(s.roleDeck.every((c) => c.role && c.role !== 'King' && !c.harm));
      assert.equal(where.filter((id) => CARDS[s.cards[id]].type === 'harm').length, mode === 'market' ? 6 : 5);
      assert.equal(s.players.filter((p) => p.role === 'King').length, 1); if (n === 4) assert.equal(new Set(s.players.map((p) => p.role)).size, 4);
    }
  },
  'a game saved with Ambush and harm cards in the role deck still loads and plays': async () => {
    const x = await game({ 0: ['strike'], 1: ['guard'] }, { roles: { 1: 'Jester' }, edit: (s) => {
      s.cards.old = 'ambush'; s.actionDeck.push('old'); const h = s.actionDeck.shift(); s.roleDeck.push({ harm: h });
    } });
    assert.ok(!('old' in x.s.cards)); await x.ok(0, { type: 'play', card: x.ids[0][0], target: 1 }); await x.ok(1, { card: null }); await x.ok(0, { role: 'Jester' });
    for (const p of [0, 2, 3]) await x.ok(p, { use: false });
    assert.ok(x.g.pl(1).role); assert.ok(x.g.s.roleDeck.every((c) => c.role));
  },
  'Foresight: take one of the top five, the rest go back in order': async () => {
    const x = await game({ 0: ['foresight'] }); const top = x.g.s.actionDeck.slice(-5).reverse(); const under = x.g.s.actionDeck.at(-6);
    await x.ok(0, { type: 'play', card: x.ids[0][0] }); const pr = x.ask(0);
    assert.equal(pr.type, 'foresight'); assert.deepEqual(pr.cards.map((c) => c.id), top); assert.equal(x.g.view(1).prompts.length, 0); assert.equal(JSON.stringify(x.g.view(1).waiting).includes(top[0]), false);
    assert.ok(await x.say(0, { card: under })); await x.ok(0, { card: top[2] });
    assert.deepEqual(x.g.pl(0).hand, [top[2]]); assert.deepEqual(x.g.s.actionDeck.slice(-5).reverse(), [top[0], top[1], top[3], top[4], under]);
    assert.ok(!x.sees(1, /You took|next draw first/));
  },
  'Foresight: taking the Poison Cup from the deck is a draw, and no answer takes the top card': async () => {
    const x = await game({ 0: ['foresight'] }, { edit: (s) => { const id = s.actionDeck.find((c) => s.cards[c] === 'poisonCup'); s.actionDeck = [...s.actionDeck.filter((c) => c !== id), id]; } });
    await x.ok(0, { type: 'play', card: x.ids[0][0] }); await x.clock.pass(100); assert.deepEqual(x.keys(0), ['poisonCup']); assert.equal(x.g.pl(0).lives, 0);
  },
  'War Horn: a block does not stop the others, who are asked in turn order': async () => {
    const x = await game({ 0: ['warHorn'], 1: ['steal'], 2: ['guard'], 3: ['strike'] }, { roles: { 2: 'Rebel' } });
    await x.ok(0, { type: 'play', card: x.ids[0][0], target: 2 }); await x.ok(2, { card: x.ids[2][0] });
    assert.deepEqual([x.ask(1).type, x.ask(1).options.length, x.ask(1).target, x.ask(1).from], ['warHorn', 0, 2, 0]); assert.equal(x.g.s.prompts.length, 1);
    assert.ok(await x.say(1, { card: x.ids[1][0] })); await x.ok(1, { card: null });
    await x.ok(3, { card: x.ids[3][0] }); await x.ok(2, { card: null }); assert.deepEqual([x.ask(3).type, x.ask(3).target], ['guess', 2]); await x.ok(3, { role: 'Rebel' });
    assert.equal(x.g.pl(2).lives, 1); assert.equal(x.ask(0).type, 'turn'); assert.deepEqual(x.g.s.discard.map((c) => x.g.key(c)), ['guard', 'strike', 'warHorn']);
  },
  'War Horn: the target dying to the first attack ends it at once': async () => {
    const x = await game({ 0: ['warHorn', 'poisonBlade'], 1: ['strike'], 3: ['ravage'] }, { roles: { 2: 'Rebel' } });
    await x.ok(0, { type: 'play', card: x.ids[0][0], blade: x.ids[0][1], target: 2 }); await x.ok(2, { card: null });
    assert.equal(x.g.pl(2).lives, 1); assert.deepEqual(x.g.s.prompts.map((p) => p.type), ['turn']); assert.deepEqual([x.keys(1), x.keys(3)], [['strike'], ['ravage']]);
  },
  'War Horn: a joining Ravage only hits the target, a Deflect does not stop it, and a kill does': async () => {
    const x = await game({ 0: ['warHorn'], 1: ['ravage'], 2: ['deflect'], 3: ['strike'] }, { roles: { 1: 'Jester', 2: 'Rebel' } });
    await x.ok(0, { type: 'play', card: x.ids[0][0], target: 2 }); await x.ok(2, { card: null }); await x.ok(0, { role: 'Fraud' });
    await x.ok(1, { card: x.ids[1][0] }); assert.ok(x.g.pl(1).revealed); await x.ok(2, { card: x.ids[2][0] }); assert.deepEqual(x.keys(2), ['ravage']);
    await x.ok(2, { card: null }); await x.ok(1, { role: 'Rebel' }); // the second of three
    for (const p of [0, 1, 3]) await x.ok(p, { use: false });
    assert.equal(x.g.pl(2).lives, 1); assert.deepEqual(x.g.s.prompts.map((p) => [p.player, p.type]), [[0, 'turn']]); assert.deepEqual(x.keys(3), ['strike']);
  },
  'War Horn: Stiff Arm ends it, and allies of the target cannot join': async () => {
    const x = await game({ 0: ['warHorn'], 1: ['strike'], 2: ['stiffArm'], 3: ['ravage'] });
    await x.ok(0, { type: 'play', card: x.ids[0][0], target: 2 }); await x.ok(2, { card: x.ids[2][0] }); assert.equal(x.g.s.turn.player, 1); assert.deepEqual(x.keys(3), ['ravage']);
    const y = await game({ 0: ['warHorn'], 1: ['strike'], 3: ['allianceAttack'] }, { mode: 'classic', edit: (s) => s.alliances.push({ a: 1, b: 2, forcedBy: null, trust: false }) });
    await y.ok(0, { type: 'play', card: y.ids[0][0], target: 2 }); await y.ok(2, { card: null }); await y.ok(0, { role: 'King' });
    assert.equal(y.ask(1), undefined); await y.ok(3, { card: y.ids[2][0] }); await y.ok(2, { card: null }); await y.ok(3, { role: 'King' });
    assert.equal(y.ask(1), undefined, 'Alliance Attack does not spread'); assert.equal(y.ask(0).type, 'turn');
  },
  'Reverse Form: draws come from the discard pile and the Jester\'s cards go on the deck, all turn': async () => {
    const pile = (s, ...keys) => { for (const k of keys) { const id = s.actionDeck.find((c) => s.cards[c] === k); s.actionDeck = s.actionDeck.filter((c) => c !== id); s.discard.push(id); } };
    const jester = (hands, ...keys) => game(hands, { edit: (s) => { Object.assign(s.players[0], { role: 'Jester', revealed: true }); pile(s, ...keys); } });
    const x = await jester({ 0: ['usurp', 'strike'], 1: ['guard'] }, 'spy', 'banish', 'steal', 'shatter');
    assert.deepEqual([x.ask(0).type, x.ask(0).discard], ['reverse', 4]); assert.ok(await x.say(0, { type: 'endTurn' })); await x.ok(0, { reverse: true }); assert.equal(x.g.view(2).turn.reverse, true);
    await x.ok(0, { type: 'play', card: x.ids[0][0], mode: 'draw' }); assert.deepEqual(x.keys(0), ['shatter', 'steal', 'strike']); assert.equal(x.g.key(x.g.s.actionDeck.at(-1)), 'usurp');
    await x.ok(0, { type: 'play', card: x.ids[0][1], target: 1 }); await x.ok(1, { card: x.ids[1][0] });
    assert.equal(x.g.key(x.g.s.actionDeck.at(-1)), 'strike'); assert.deepEqual(x.g.s.discard.map((c) => x.g.key(c)), ['spy', 'banish', 'guard'], 'a card someone else plays');
    await x.ok(0, { type: 'endTurn' }); assert.deepEqual(x.keys(0), ['guard', 'shatter', 'steal']); assert.equal(x.g.s.turn.player, 1); assert.ok(!x.g.s.turn.reverse);
    const y = await jester({ 0: ['purity', 'strike'] }, 'spy'); await y.ok(0, { reverse: false }); await y.ok(0, { type: 'play', card: y.ids[0][0] });
    assert.deepEqual(y.g.s.discard.map((c) => y.g.key(c)), ['spy', 'purity']); assert.equal(y.g.pl(0).hand.length, 3);
    const z = await jester({ 0: ['purity'] }); await z.ok(0, { reverse: true }); await z.ok(0, { type: 'play', card: z.ids[0][0] }); assert.deepEqual(z.keys(0), [], 'an empty pile gives nothing');
    const c = await jester({ 0: ['foresight'] }, 'spy', 'poisonCup'); await c.ok(0, { reverse: true }); await c.ok(0, { type: 'play', card: c.ids[0][0] });
    await c.ok(0, { card: c.ask(0).options[0] }); assert.deepEqual([c.keys(0), c.g.pl(0).lives], [['poisonCup'], 0], 'Foresight takes the Poison Cup safely');
    const e = await jester({ 0: ['strike'] }, 'poisonCup'); await e.ok(0, { reverse: true }); await e.ok(0, { type: 'endTurn' }); assert.deepEqual([e.keys(0), e.g.pl(0).lives], [['poisonCup', 'strike'], 0], 'so does a draw');
    const f = await jester({ 0: ['tax'], 1: ['poisonCup'] }, 'spy'); await f.ok(0, { reverse: true }); await f.ok(0, { type: 'play', card: f.ids[0][0] }); await f.ok(1, { card: null }); await f.ok(1, { card: f.ids[1][0] });
    assert.equal(f.g.pl(0).lives, 1, 'being given it still kills'); assert.ok(!f.g.reversed(0), 'dying ends Reverse Form');
  },
  'Reverse Form: discarding down goes on the deck face down; a restored game asks again': async () => {
    const saves = []; const x = await game({ 0: ['guard', 'guard', 'strike', 'spy', 'steal', 'banish'] .filter((k, i, a) => a.indexOf(k) === i).concat('dodge') }, { onStable: (s) => saves.push(s), edit: (s) => { Object.assign(s.players[0], { role: 'Jester', revealed: true }); s.discard.push(s.actionDeck.pop()); } });
    assert.equal(saves.at(-1).turn.stage, 'reverse'); const g2 = new Game(JSON.parse(JSON.stringify(saves.at(-1))), { setTimer: () => 0, clearTimer: () => {} }); g2.run(); await settle(); assert.equal(g2.s.prompts[0].type, 'reverse');
    await x.ok(0, { reverse: true }); await x.ok(0, { type: 'endTurn' }); const d = x.ask(0); assert.deepEqual([d.type, d.count], ['discard', 2]); await x.ok(0, { cards: d.options.slice(0, 2) });
    assert.deepEqual(x.g.s.actionDeck.slice(-2), d.options.slice(0, 2)); assert.equal(x.g.s.discard.length, 0); assert.ok(x.sees(1, /discards down to 5: 2 cards face down/));
  },
  'Reverse Form: a Fraud copying the Jester enters it for that turn': async () => {
    const x = await game({ 0: ['strike'] }, { edit: (s) => { Object.assign(s.players[0], { role: 'Fraud', revealed: true }); Object.assign(s.players[2], { role: 'Jester', revealed: true }); } });
    await x.ok(0, { type: 'ability', ability: 'Fraud', copy: 'Jester' }); assert.ok(x.g.reversed(0)); await x.ok(0, { type: 'endTurn' }); assert.ok(!x.g.reversed(0));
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
