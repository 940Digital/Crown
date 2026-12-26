// Fuzz the CROWN engine with random bots. Checks card conservation and other invariants,
// exercises snapshot/restore, and reports how games end.
import { Game, GameOver } from '../src/engine.js';
import { ROLES, CARDS, CARD_KEYS } from '../src/cards.js';

let stuckCount = 0;
const GAMES = Number(process.argv[2] || 2000);
const tick = () => new Promise((r) => setImmediate(r));
let seed = 12345;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = (a) => a[Math.floor(rnd() * a.length)];

function candidates(g, p) {
  const s = g.s; const pl = s.players[p];
  const all = s.players.map((_, i) => i);
  const out = [];
  const tryA = (a) => { if (!g.checkAction(p, a)) out.push(a); };
  for (const id of pl.hand) {
    const blades = pl.hand.filter((x) => s.cards[x] === 'poisonBlade');
    const tg = all.filter((t) => g.canTarget(p, t));
    const tp = () => (tg.length && rnd() < 0.85 ? pick(tg) : pick(all));
    for (let k = 0; k < 10; k++) {
      const a = { type: 'play', card: id, target: rnd() < 0.6 ? tp() : pick(all), targets: [tp(), tp(), tp()], a: pick(all), b: pick(all),
        mode: pick(['offer', 'end', 'force', 'crown', 'draw', 'public', 'private']), name: pick(CARD_KEYS), bladeIndex: Math.floor(rnd() * 3) };
      if (blades.length && rnd() < 0.5) a.blade = blades[0];
      const others = pl.hand.filter((x) => x !== id);
      a.give = others.slice().sort(() => rnd() - 0.5).slice(0, Math.min(2, others.length));
      tryA(a);
    }
    tryA({ type: 'discardHarm', card: id });
    tryA({ type: 'frenzyDiscard', card: id });
  }
  tryA({ type: 'reveal' });
  for (const ab of ['Spymaster', 'Rebel', 'Fraud', 'Diplomat']) for (let k = 0; k < 3; k++) tryA({ type: 'ability', ability: ab, target: pick(all), mode: pick(['hand', 'role']), copy: pick(ROLES) });
  for (const ally of g.allies(p)) tryA({ type: 'ability', ability: 'Diplomat', mode: 'end', target: ally });
  if (s.mode === 'market') for (const q of all) {
    const c = pl.hand.filter((x) => CARDS[s.cards[x]].type !== 'harm');
    if (q !== p && c.length && rnd() < 0.35) tryA({ type: 'give', to: q, cards: c.slice().sort(() => rnd() - 0.5).slice(0, 1 + Math.floor(rnd() * 2)) });
  }
  for (const ally of g.allies(p)) { const c = pl.hand.filter((x) => CARDS[s.cards[x]].type !== 'harm'); if (c.length) tryA({ type: 'give', to: ally, cards: [pick(c)] }); }
  for (const mode of ['discard', 'discardHand', 'give']) tryA({ type: 'plague', mode, target: pick(all) });
  tryA({ type: 'crown' });
  return out;
}

function respond(g, pr, cheat) {
  const s = g.s; const p = pr.player; const pl = s.players[p];
  switch (pr.type) {
    case 'turn': {
      const c = candidates(g, p);
      const crown = c.find((a) => a.type === 'crown');
      if (crown) return crown;
      const end = !g.checkAction(p, { type: 'endTurn' });
      if (end && (rnd() < 0.35 || !c.length)) return { type: 'endTurn' };
      if (!c.length) { stuckCount++; if (stuckCount < 4) console.log("STUCK", JSON.stringify({hand: pl.hand.map(x=>s.cards[x]), frenzy: (s.turn.frenzy||[]).map(x=>s.cards[x]), allies: g.allies(p), revealed: pl.revealed, role: pl.role, ob: g.obligations(p)})); return 'TIMEOUT'; }
      return pick(c);
    }
    case 'block': return { card: pr.options.length && rnd() < 0.5 ? pick(pr.options) : null };
    case 'guess': return { role: rnd() < cheat ? s.players[pr.target].role : pick(ROLES) };
    case 'offer': return { accept: rnd() < 0.5 };
    case 'forgedWill': return { use: !!g.has(p, 'forgedWill') && rnd() < 0.7 };
    case 'discard': return { cards: pr.options.slice().sort(() => rnd() - 0.5).slice(0, pr.count) };
    case 'reverse': stats.reverse++; return { reverse: rnd() < 0.5 };
    case 'foresight': return { card: pick(pr.options) };
    case 'warHorn': if (!pr.options.length || rnd() < 0.3) return { card: null }; stats.joins++; return { card: pick(pr.options) };
    case 'assassin': return { target: rnd() < 0.8 ? pick(pr.options) : null };
    case 'giftOffer': stats.gifts++; return { accept: rnd() < 0.75 };
    case 'tax': stats.taxes++; return { card: pick(pr.options) };
  }
}

function checkInvariants(g, where) {
  const s = g.s;
  const seen = new Map();
  const put = (id, loc) => { if (seen.has(id)) throw new Error(`card ${id} (${s.cards[id]}) in ${loc} and ${seen.get(id)} @${where}`); seen.set(id, loc); };
  s.players.forEach((pl, i) => pl.hand.forEach((id) => put(id, 'hand' + i)));
  s.actionDeck.forEach((id) => put(id, 'deck'));
  s.discard.forEach((id) => put(id, 'discard'));
  s.limbo.forEach((id) => put(id, 'limbo'));
  if (s.roleDeck.some((c) => !c.role)) throw new Error(`role deck holds something else @${where}`);
  if (s.crown.center) put(s.crown.id, 'center');
  if (s.discard.includes(s.crown.id) || s.actionDeck.includes(s.crown.id)) throw new Error(`Crown in a pile @${where}`);
  const total = Object.keys(s.cards).length;
  if (seen.size !== total) {
    const missing = Object.keys(s.cards).filter((id) => !seen.has(id)).map((id) => `${id}:${s.cards[id]}`);
    throw new Error(`card count ${seen.size}/${total} missing ${missing} @${where}`);
  }
  s.players.forEach((pl, i) => {
    if (!pl.out && !pl.role) throw new Error(`living player ${i} has no role @${where}`);
    if (pl.out && pl.hand.length) throw new Error(`out player ${i} holds cards @${where}`);
  });
  s.alliances.forEach((x) => { if (s.players[x.a].out || s.players[x.b].out) throw new Error('alliance with out player'); });
  if (s.mode === 'market') {
    if (s.alliances.length) throw new Error(`alliance in Black Market @${where}`);
    const bad = Object.values(s.cards).filter((k) => ['pact', 'forcedFavor', 'trustAlliance', 'allianceAttack'].includes(k));
    if (bad.length) throw new Error(`classic-only card in Black Market: ${bad} @${where}`);
    if (Object.values(s.cards).includes('betray')) throw new Error('Betray is retired');
  } else if (Object.values(s.cards).some((k) => ['stiffArm', 'mistrust'].includes(k))) throw new Error(`Black Market card in Classic @${where}`);
  const roles = s.players.filter((pl) => !pl.out).map((pl) => pl.role);
  // At most two of each role, plus one extra from the role deck, and only ever one King.
  const rc = {}; for (const r of [...roles, ...s.roleDeck.filter((c) => c.role).map((c) => c.role), ...s.deadRoles.map((d) => d.role)]) rc[r] = (rc[r] || 0) + 1;
  if (roles.filter((r) => r === 'King').length > 1 || (rc.King || 0) > 1 || Object.values(rc).some((c) => c > 3)) throw new Error(`bad role counts ${JSON.stringify(rc)} @${where}`);
}

async function playOne(gi) {
  const names = ['Ana', 'Bo', 'Cy', 'Di', 'Ed', 'Fi', 'Gus', 'Hal'].slice(0, 4 + (Math.floor(gi / 2) % 5)); // 4 to 8 players
  stats.sizes[names.length] = (stats.sizes[names.length] || 0) + 1;
  let state = Game.newState(names, 1000 + gi, { mode: gi % 2 ? 'market' : 'classic' });
  let stable = null;
  const mk = (st) => new Game(st, { setTimer: () => null, clearTimer: () => {}, onStable: (snap) => { stable = snap; } });
  let g = mk(state);
  let err = null;
  let runP = g.run().catch((e) => { err = e; });
  const cheat = 0.15 + (gi % 4) * 0.1;
  let steps = 0; let restored = 0;
  while (!g.s.winner && !err) {
    await tick();
    if (err) break;
    if (++steps > 20000 || g.s.turn.n > 600) return { stall: true, turns: g.s.turn.n };
    const prompts = [...g.s.prompts];
    if (prompts.length === 1 && prompts[0].type === 'turn') checkInvariants(g, `turn ${g.s.turn.n}`);
    // sometimes restore from the last stable snapshot (simulates a server restart)
    if (stable && rnd() < 0.002 && restored < 3) {
      g.cleanupPrompts();
      g = mk(JSON.parse(JSON.stringify(stable)));
      restored++;
      runP = g.run().catch((e) => { err = e; });
      continue;
    }
    // occasional ally gift from a non-active player
    if (prompts.length === 1 && prompts[0].type === 'turn' && rnd() < 0.05) {
      const to = g.s.turn.player;
      for (const q of g.allies(to)) { const c = g.s.players[q].hand.filter((x) => CARDS[g.s.cards[x]].type !== 'harm'); if (c.length) { const e = g.allyGive(q, [c[0]]); if (e) throw new Error('allyGive refused: ' + e); break; } }
      continue;
    }
    for (const pr of prompts) {
      const r = respond(g, pr, cheat);
      if (r === 'TIMEOUT') { g.waiters.get(pr.id).finish({ type: 'endTurn', auto: true }); continue; }
      const e = g.respond(pr.player, pr.id, r);
      if (e && e !== 'That decision is no longer open.') throw new Error(`bot response rejected (${pr.type}): ${e} ${JSON.stringify(r)}`);
    }
  }
  await Promise.race([runP, tick()]);
  if (err) throw err;
  checkInvariants(g, 'end');
  for (const e of g.s.log) {
    const t = e.text || '';
    if (t.includes('[[c:stiffArm]] ends')) stiffArms++;
    if (!t.includes('[[c:crown]]') && !(t.includes('[[c:') && /took your|You took|You inherit/.test(t) && t.includes('crown'))) continue;
    const k = /^You gave/.test(t) ? 'given away' : /from the center/.test(t) ? 'taken from the center' : /body/.test(t) ? (e.vis ? 'killer takes it from the body' : null) : /forgedWill\]\] keeps the/.test(t) ? 'own Forged Will saves it' : /You inherit/.test(t) ? 'heir takes it with Forged Will' : /You took/.test(t) ? 'stolen at random' : /hands over/.test(t) ? 'stolen by name' : /takes the \[\[c:crown\]\] from \[\[p/.test(t) ? 'usurped from a hand' : /returns to the center/.test(t) ? 'returns to the center' : /protection fails/.test(t) ? 'kills the Knight with it' : /plays the/.test(t) ? 'played to win' : null;
    if (k) crownMoves[k] = (crownMoves[k] || 0) + 1;
  }
  return { turns: g.s.turn.n, reason: g.s.winner.reason.replace(/\[\[p:\d\]\]/g, 'P').replace(/\[\[r:(\w+)\]\]/g, '$1').replace(/\[\[c:(\w+)\]\]/g, '$1'), deaths: g.s.deadRoles.length, restored };
}

const stats = { reasons: {}, turns: 0, deaths: 0, stalls: 0, restored: 0, gifts: 0, taxes: 0, reverse: 0, joins: 0, sizes: {} };
const crownMoves = {};
let stiffArms = 0;
for (let i = 0; i < GAMES; i++) {
  let r;
  try { r = await playOne(i); } catch (e) { console.error(`GAME ${i} FAILED:`, e.stack || e); process.exit(1); }
  if (r.stall) { stats.stalls++; continue; }
  const key = r.reason.replace(/P/g, 'X').replace(/ X /, ' X ');
  const k2 = /King was never killed/.test(key) ? 'King survives the role deck' : /claims the Crown/.test(key) ? 'Crown holder plays the Crown' : /last player/.test(key) ? 'Last player standing' : key;
  stats.reasons[k2] = (stats.reasons[k2] || 0) + 1;
  stats.turns += r.turns; stats.deaths += r.deaths; stats.restored += r.restored;
}
const done = GAMES - stats.stalls;
console.log(`games ${GAMES}, finished ${done}, stalls ${stats.stalls}, restores exercised ${stats.restored}`);
console.log(`avg turns ${(stats.turns / done).toFixed(1)}, avg deaths ${(stats.deaths / done).toFixed(1)}`);
console.log(stats.reasons);
console.log('crown movement', crownMoves);
console.log("player counts", stats.sizes);
console.log(`gift offers ${stats.gifts}, taxes paid ${stats.taxes}, stiff arms ${stiffArms}, Reverse Form choices ${stats.reverse}, War Horn joins ${stats.joins}`);
