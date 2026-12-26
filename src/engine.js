// CROWN rules engine. Authoritative game state + every card, prompt and visibility rule.
// The host (Durable Object or test harness) creates a Game, calls run(), forwards player
// responses to respond(), and sends each player view(p).

import { ROLES, CARDS, ACTION_KEYS, HARM_KEYS, DEFAULT_MODE, MODES, inMode } from './cards.js';

export class GameOver extends Error {}

const P = (i) => `[[p:${i}]]`;
const C = (k) => `[[c:${k}]]`;
const R = (r) => `[[r:${r}]]`;
// After Grand Plan, the hand size to discard down to before the end-of-turn draw.
const PLAN_LIMIT = 3;
// Role cards added to the role deck on top of the usual ones, so that it lasts without the harm cards in it.
const EXTRA_ROLES = 3;
const ATTACKS = ['strike', 'allianceAttack', 'ravage', 'warHorn'];
const JOIN_ATTACKS = ['strike', 'allianceAttack', 'ravage']; // what can answer a War Horn
const PAUSED = 'The game is paused. Wait for the host to resume it.';
const clone = (o) => JSON.parse(JSON.stringify(o));

export class Game {
  constructor(state, opts = {}) {
    this.s = state;
    this.opts = { responseMs: 120000, turnMs: 300000, ...opts };
    this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer || ((t) => clearTimeout(t));
    this.now = opts.now || (() => Date.now());
    this.onChange = opts.onChange || (() => {});
    this.onStable = opts.onStable || (() => {});
    this.waiters = new Map();
    this.running = false;
    this.pausedAt = opts.pausedAt ?? null; // while set, the clock stands still at this moment
    if (state.crown && state.crown.id == null) {
      const h = state.crown.holder;
      state.cards.cr = 'crown';
      state.crown = { id: 'cr', center: h == null };
      if (h != null && state.players[h]) state.players[h].hand.push('cr');
    }
    // Intercept, Betray and Ambush were retired: drop any copies from older saves.
    const gone = Object.keys(state.cards).filter((id) => ['intercept', 'betray', 'ambush'].includes(state.cards[id]));
    if (gone.length) {
      const keep = (arr) => arr.filter((id) => !gone.includes(id));
      for (const pl of state.players) pl.hand = keep(pl.hand);
      state.actionDeck = keep(state.actionDeck); state.discard = keep(state.discard); state.limbo = keep(state.limbo || []);
      for (const id of gone) delete state.cards[id];
    }
  }

  // ---------- setup ----------
  static newState(names, seed = Date.now(), { mode = DEFAULT_MODE } = {}) {
    const s = {
      v: 1, mode: Object.hasOwn(MODES, mode) ? mode : DEFAULT_MODE, rng: (seed >>> 0) || 1, n: names.length, players: [], cards: {}, actionDeck: [], discard: [],
      roleDeck: [], deadRoles: [], limbo: [], alliances: [], crown: { id: 'cr', center: true }, kingDead: false,
      turn: null, log: [], chat: [], prompts: [], winner: null, seq: 1, logSeq: 1,
    };
    new Game(s).setup(names);
    return s;
  }

  setup(names) {
    const s = this.s;
    const n = names.length;
    // 5 to 8 players: extra copies of the role cards (never the King), scaling up so 8 players
    // have exactly two of each. The action deck stays the same size at every table.
    const grow = (list) => (n > 4 ? [...list, ...this.shuffle(list).slice(0, Math.round(((n - 4) * list.length) / 4))] : list);
    const others = this.shuffle(grow(ROLES.filter((r) => r !== 'King')));
    const dealt = this.shuffle(['King', ...others.slice(0, n - 1)]);
    const rest = [...others.slice(n - 1), ...this.shuffle(ROLES.filter((r) => r !== 'King')).slice(0, EXTRA_ROLES)];
    s.cards[s.crown.id] = 'crown';
    let k = 1;
    const actionIds = [];
    for (const key of [...ACTION_KEYS, ...HARM_KEYS].filter((k) => inMode(k, s.mode))) for (let c = 0; c < CARDS[key].count; c++) { const id = 'c' + k++; s.cards[id] = key; actionIds.push(id); }
    s.roleDeck = this.shuffle(rest.map((role) => ({ role })));
    s.actionDeck = this.shuffle(actionIds);
    s.players = names.map((name, i) => ({
      name, role: dealt[i], revealed: false, hand: [], out: false, banished: false, used: [], rebelDraw: false,
      fraudCopy: null, dodge: {}, known: {}, lives: 0,
    }));
    const dealer = Math.floor(this.rand() * n);
    s.turn = { player: dealer, n: 1, stage: 'start', activeDied: false, frenzy: null };
    this.log(`The ${R('King')} is shown to the table. One of you is the King. The ${C('crown')} sits in the center.`, { kind: 'setup' });
    s.players.forEach((pl, i) => this.log(`Your role is ${R(pl.role)}.`, { vis: [i], kind: 'private' }));
    for (let r = 0; r < 3; r++) for (let i = 0; i < n; i++) s.players[i].hand.push(s.actionDeck.pop());
    s.players.forEach((pl, i) => this.log(`You were dealt ${pl.hand.map((id) => C(s.cards[id])).join(', ')}.`, { vis: [i], kind: 'private' }));
    this.log(`Each player is dealt 3 action cards. ${P(dealer)} deals and moves first.`, { kind: 'setup' });
  }

  // ---------- rng ----------
  rand() {
    let t = (this.s.rng += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(this.rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }

  // ---------- helpers ----------
  pl(i) { return this.s.players[i]; }
  key(id) { return this.s.cards[id]; }
  alive(i) { return i != null && this.s.players[i] && !this.s.players[i].out; }
  living() { return this.s.players.map((_, i) => i).filter((i) => this.alive(i)); }
  allied(a, b) { return this.s.alliances.some((x) => (x.a === a && x.b === b) || (x.a === b && x.b === a)); }
  allies(p) { return this.s.alliances.filter((x) => x.a === p || x.b === p).map((x) => (x.a === p ? x.b : x.a)); }
  alliance(a, b) { return this.s.alliances.find((x) => (x.a === a && x.b === b) || (x.a === b && x.b === a)); }
  has(p, key) { return this.pl(p).hand.find((id) => this.key(id) === key) || null; }
  purity(p) { return !!this.has(p, 'purity'); }
  get market() { return this.s.mode === 'market'; }
  mistrust(p) { return !!this.has(p, 'mistrust') && !this.purity(p); }
  isCrown(id) { return id === this.s.crown.id; }
  hasCrown(p) { return p != null && !!this.s.players[p] && this.s.players[p].hand.includes(this.s.crown.id); }
  noCrown(ids) { return ids.filter((id) => !this.isCrown(id)); }
  // Hand size for the hand limit. The Crown counts like any other card.
  handSize(p) { return this.pl(p).hand.length; }
  staggered(p) { return !!this.has(p, 'stagger') && !this.purity(p); }
  hasAbility(p, role) {
    const pl = this.pl(p);
    if (!pl.revealed || pl.out) return false;
    return pl.role === role || (pl.role === 'Fraud' && pl.fraudCopy === role);
  }
  knightImmune(p) {
    const pl = this.pl(p);
    return pl.role === 'Knight' || (pl.revealed && pl.role === 'Fraud' && pl.fraudCopy === 'Knight');
  }
  diplomatBonus(p) { return !this.market && this.hasAbility(p, 'Diplomat') || this.allies(p).some((a) => this.hasAbility(a, 'Diplomat')); }
  limit(p) {
    let L = 5;
    if (this.diplomatBonus(p)) L += 1;
    if (this.has(p, 'load') && !this.purity(p)) L = Math.min(L, 3);
    return L;
  }
  canTarget(p, t, harmful = true) {
    return Number.isInteger(t) && t !== p && this.alive(t) && !(harmful && this.allied(p, t));
  }
  canEnd(p, ally) {
    const x = this.alliance(p, ally);
    return !!x && (x.forcedBy == null || x.forcedBy === p);
  }
  removeFromHand(p, ids) {
    const pl = this.pl(p);
    pl.hand = pl.hand.filter((id) => !ids.includes(id));
  }
  // Reverse Form: for this turn the Jester draws from the discard pile, and their own cards go on top of the action deck.
  reversed(p) { const { turn } = this.s; return !!(turn && turn.reverse && turn.player === p); }
  // by: whose played or discarded cards these are.
  toDiscard(ids, by = null) {
    for (const id of ids) {
      this.s.limbo = this.s.limbo.filter((x) => x !== id);
      // The Crown is never discarded. Anything that would discard it sends it back to the center.
      if (this.isCrown(id)) { this.crownToCenter(); continue; }
      (this.reversed(by) ? this.s.actionDeck : this.s.discard).push(id);
    }
  }
  crownToCenter() {
    const s = this.s;
    s.players.forEach((pl) => { pl.hand = pl.hand.filter((x) => x !== s.crown.id); });
    s.limbo = s.limbo.filter((x) => x !== s.crown.id);
    if (!s.crown.center) { s.crown.center = true; this.log(`The ${C('crown')} returns to the center.`, { kind: 'crown' }); }
  }
  // Discards as the table sees them: in Reverse Form they go face down.
  dropList(p, ids) { return this.reversed(p) ? `${ids.length} card${ids.length === 1 ? '' : 's'} face down` : this.cardList(ids); }
  cardList(ids) { return ids.map((id) => C(this.key(id))).join(', '); }
  changed() { this.onChange(); }

  log(text, { vis = null, kind = 'info' } = {}) {
    const s = this.s;
    s.log.push({ i: s.logSeq++, t: s.turn ? s.turn.n : 0, tp: s.turn ? s.turn.player : null, vis, kind, text, at: this.now() });
    if (s.log.length > 1500) s.log.splice(0, s.log.length - 1500);
    this.changed();
  }

  // ---------- prompts ----------
  ask(p, prompt, def, ms = this.opts.responseMs) {
    const id = 'q' + this.s.seq++;
    const pr = { id, player: p, deadline: this.clock() + ms, ...prompt };
    this.s.prompts.push(pr);
    return new Promise((resolve) => {
      const finish = (resp) => {
        this.s.prompts = this.s.prompts.filter((x) => x.id !== id);
        const w = this.waiters.get(id);
        if (w) this.clearTimer(w.timer);
        this.waiters.delete(id);
        resolve(resp);
        this.changed();
      };
      const expire = () => {
        if (!this.waiters.has(id)) return;
        if (pr.type !== 'turn') this.log(`${P(p)} ran out of time.`, { kind: 'info' });
        finish({ ...def, timedOut: true });
      };
      this.waiters.set(id, { finish, expire, timer: this.pausedAt == null ? this.setTimer(expire, ms) : null, pr });
      this.changed();
    });
  }

  // ---------- pause ----------
  // Deadlines are measured on this clock, which stops while the game is paused.
  clock() { return this.pausedAt ?? this.now(); }
  pause() {
    if (this.s.winner) return 'The game is over.';
    if (this.pausedAt != null) return 'The game is already paused.';
    this.pausedAt = this.now();
    for (const w of this.waiters.values()) { this.clearTimer(w.timer); w.timer = null; }
    this.log('The host paused the game. All timers are stopped.', { kind: 'info' });
    return null;
  }
  // Every open decision gets back exactly the time it had left.
  resume() {
    if (this.pausedAt == null) return 'The game is not paused.';
    const now = this.now();
    const shift = now - this.pausedAt;
    this.pausedAt = null;
    for (const w of this.waiters.values()) {
      w.pr.deadline += shift;
      w.timer = this.setTimer(w.expire, Math.max(0, w.pr.deadline - now));
    }
    this.log('The host resumed the game.', { kind: 'info' });
    return null;
  }

  respond(p, id, resp) {
    if (this.pausedAt != null) return PAUSED;
    const w = this.waiters.get(id);
    if (!w) return 'That decision is no longer open.';
    if (w.pr.player !== p) return 'That decision belongs to another player.';
    if (!resp || typeof resp !== 'object') return 'Bad response.';
    const err = this.validate(p, w.pr, resp);
    if (err) return err;
    w.finish(resp);
    return null;
  }

  validate(p, pr, r) {
    switch (pr.type) {
      case 'turn': return this.checkAction(p, r);
      case 'block': return r.card == null || pr.options.includes(r.card) ? null : 'You cannot block with that.';
      case 'guess': return ROLES.includes(r.role) ? null : 'Pick a role.';
      case 'offer': return typeof r.accept === 'boolean' ? null : 'Accept or decline.';
      case 'forgedWill': return r.use === true ? (this.has(p, 'forgedWill') ? null : 'You do not hold Forged Will.') : r.use === false ? null : 'Use or pass.';
      case 'discard': {
        if (!Array.isArray(r.cards) || new Set(r.cards).size !== r.cards.length) return 'Pick cards to discard.';
        if (r.cards.length !== pr.count) return `Pick exactly ${pr.count} card${pr.count > 1 ? 's' : ''}.`;
        if (!r.cards.every((id) => pr.options.includes(id))) return 'You cannot discard that card.';
        return null;
      }
      case 'reverse': return typeof r.reverse === 'boolean' ? null : 'Enter Reverse Form or not?';
      case 'foresight': return pr.options.includes(r.card) ? null : 'Take one of the cards you looked at.';
      case 'warHorn': return r.card == null || pr.options.includes(r.card) ? null : 'Join with an attack card from your hand, or pass.';
      case 'assassin': return r.target == null || pr.options.includes(r.target) ? null : 'Pick a valid target.';
      case 'giftOffer': return typeof r.accept === 'boolean' ? null : 'Accept or reject the gift.';
      case 'tax': return pr.options.includes(r.card) ? null : 'Pick a card from your hand to give.';
      default: return 'Unknown decision.';
    }
  }

  cleanupPrompts() {
    for (const [, w] of this.waiters) this.clearTimer(w.timer);
    this.waiters.clear();
    this.s.prompts = [];
  }

  snapshot() { return clone({ ...this.s, prompts: [] }); }

  // ---------- main loop ----------
  async run() {
    if (this.running || this.s.winner) return;
    this.running = true;
    try {
      while (!this.s.winner) {
        await this.playTurn();
        this.nextTurn();
      }
    } catch (e) {
      if (!(e instanceof GameOver)) { this.running = false; this.cleanupPrompts(); throw e; }
    }
    this.cleanupPrompts();
    this.running = false;
    this.onStable(this.snapshot());
    this.changed();
  }

  nextTurn() {
    const s = this.s;
    let q = s.turn.player;
    for (let k = 1; k <= s.n; k++) { q = (s.turn.player + k) % s.n; if (!s.players[q].out) break; }
    s.turn = { player: q, n: s.turn.n + 1, stage: 'start', activeDied: false, frenzy: null };
  }

  async playTurn() {
    const s = this.s;
    const p = s.turn.player;
    const pl = this.pl(p);
    if (pl.out) { s.turn.stage = 'done'; return; }
    if (s.turn.stage === 'start') {
      pl.used = []; pl.rebelDraw = false;
      if (pl.fraudCopy) { this.log(`${P(p)}'s copied ${R(pl.fraudCopy)} ability fades.`); pl.fraudCopy = null; }
      this.log(`Turn ${s.turn.n}: ${P(p)}`, { kind: 'turn' });
      if (pl.banished) {
        pl.banished = false;
        this.log(`${P(p)} is banished and skips this turn.`, { kind: 'info' });
        this.clearDodgesAgainst(p);
        s.turn.stage = 'done';
        return;
      }
      s.turn.stage = this.hasAbility(p, 'Jester') ? 'reverse' : 'main';
    }
    if (s.turn.stage === 'reverse') {
      this.onStable(this.snapshot());
      const r = await this.ask(p, { type: 'reverse', discard: s.discard.length }, { reverse: false });
      if (r.reverse) this.enterReverse(p); else this.log(`${P(p)} (${R('Jester')}) plays this turn normally.`, { kind: 'ability' });
      s.turn.stage = 'main';
    }
    if (s.turn.stage === 'main') {
      while (true) {
        this.onStable(this.snapshot());
        const a = await this.ask(p, { type: 'turn' }, { type: 'endTurn', auto: true }, this.opts.turnMs);
        if (a.type === 'endTurn') {
          if (a.auto) { this.log(`${P(p)}'s turn timed out.`); await this.autoResolve(p); }
          break;
        }
        await this.doAction(p, a);
        if (s.turn.activeDied) { this.log(`${P(p)} died during their turn, so it skips to the end-of-turn draw.`); break; }
        if (s.turn.stiffArmed) {
          const left = (s.turn.frenzy || []).filter((id) => pl.hand.includes(id));
          if (left.length) { this.removeFromHand(p, left); this.toDiscard(left, p); this.log(`${P(p)}'s unplayed Frenzy cards are discarded: ${this.dropList(p, left)}.`); }
          s.turn.frenzy = null;
          break;
        }
      }
      s.turn.stage = 'end';
    }
    if (s.turn.stage === 'end') {
      await this.endOfTurn(p);
      s.turn.stage = 'done';
    }
  }

  enterReverse(p) {
    this.s.turn.reverse = true;
    this.log(`${P(p)} (${R('Jester')}) enters Reverse Form for this turn: they draw from the discard pile, and their cards go on top of the action deck.`, { kind: 'ability' });
  }

  obligations(p) {
    const s = this.s;
    const out = [];
    if (s.turn.frenzy) s.turn.frenzy = s.turn.frenzy.filter((id) => this.pl(p).hand.includes(id));
    if (s.turn.frenzy && s.turn.frenzy.length) out.push('Finish your Frenzy: play (or discard, if unplayable) every remaining attack and skill card.');
    if (!this.purity(p)) {
      if (this.has(p, 'frenzy')) out.push('You hold Frenzy. You must play it this turn.');
      if (this.has(p, 'plague')) out.push('You hold Plague. You must resolve it this turn.');
    }
    return out;
  }

  async autoResolve(p) {
    const s = this.s;
    const pl = this.pl(p);
    if (s.turn.frenzy && s.turn.frenzy.length) {
      const ids = s.turn.frenzy.filter((id) => pl.hand.includes(id));
      this.removeFromHand(p, ids); this.toDiscard(ids, p);
      this.log(`${P(p)}'s unplayed Frenzy cards are discarded: ${this.dropList(p, ids)}.`);
      s.turn.frenzy = null;
    }
    if (!this.purity(p) && this.has(p, 'frenzy')) {
      const all = this.noCrown(pl.hand);
      this.removeFromHand(p, all); this.toDiscard(all, p);
      this.log(`${P(p)} never played Frenzy. Their whole hand is discarded: ${this.dropList(p, all)}.`);
    }
    if (!this.purity(p) && this.has(p, 'plague')) {
      if (pl.revealed) { const id = this.has(p, 'plague'); this.removeFromHand(p, [id]); this.toDiscard([id], p); this.log(`${P(p)} discards ${C('plague')}.`); }
      else { const all = this.noCrown(pl.hand); this.removeFromHand(p, all); this.toDiscard(all, p); this.log(`${P(p)} never resolved Plague and discards their whole hand: ${this.dropList(p, all)}.`); }
    }
  }

  // ---------- action validation ----------
  checkAction(p, a) {
    const s = this.s;
    const pl = this.pl(p);
    if (!a || typeof a.type !== 'string') return 'Unknown action.';
    const frenzyOn = !!(s.turn.frenzy && s.turn.frenzy.filter((id) => pl.hand.includes(id)).length);
    switch (a.type) {
      case 'endTurn': {
        const ob = this.obligations(p);
        return ob.length ? ob[0] : null;
      }
      case 'reveal': return pl.revealed ? 'Your role is already revealed.' : null;
      case 'ability': return this.checkAbility(p, a);
      case 'play': return this.checkPlay(p, a, frenzyOn);
      case 'give': {
        if (frenzyOn) return 'Finish your Frenzy first.';
        if (this.market) return this.giftCheck(p, a);
        if (!this.allied(p, a.to)) return 'You can only give cards to an ally.';
        if (!Array.isArray(a.cards) || !a.cards.length) return 'Pick cards to give.';
        if (new Set(a.cards).size !== a.cards.length || !a.cards.every((id) => pl.hand.includes(id))) return 'You do not hold those cards.';
        if (a.cards.some((id) => CARDS[this.key(id)].type === 'harm')) return 'Harm cards cannot be traded.';
        return null;
      }
      case 'discardHarm': {
        if (!pl.hand.includes(a.card) || CARDS[this.key(a.card)].type !== 'harm') return 'That is not a harm card in your hand.';
        if (this.purity(p)) return null;
        if (this.key(a.card) === 'stagger' && pl.revealed) return null;
        return 'You cannot discard that harm card right now.';
      }
      case 'plague': {
        if (!this.has(p, 'plague')) return 'You do not hold Plague.';
        if (frenzyOn) return 'Finish your Frenzy first.';
        if (pl.revealed) return a.mode === 'discard' ? null : 'Your role is revealed, so Plague is simply discarded.';
        if (a.mode === 'discardHand') return null;
        if (a.mode === 'give') return this.canTarget(p, a.target) ? null : 'Pick a non-allied player to give Plague to.';
        return 'Pick how to resolve Plague.';
      }
      case 'crown': {
        if (!this.hasCrown(p)) return 'You do not hold the Crown.';
        if (s.roleDeck.length) return 'The Crown can only be played once the role deck is empty.';
        return null;
      }
      case 'frenzyDiscard': {
        if (!frenzyOn || !s.turn.frenzy.includes(a.card)) return 'That card is not part of your Frenzy.';
        return this.playableAtAll(p, a.card) ? 'That card has a legal play, so you must play it.' : null;
      }
      default: return 'Unknown action.';
    }
  }

  checkAbility(p, a) {
    const pl = this.pl(p);
    if (!pl.revealed) return 'Reveal your role first.';
    if (!this.hasAbility(p, a.ability)) return 'You do not have that ability.';
    if (pl.used.includes(a.ability)) return 'You already used that ability this turn.';
    switch (a.ability) {
      case 'Spymaster':
        if (!this.canTarget(p, a.target)) return 'Pick a non-allied player.';
        return a.mode === 'hand' || a.mode === 'role' ? null : 'Look at their hand or their role?';
      case 'Rebel': return null;
      case 'Fraud': {
        if (pl.role !== 'Fraud') return 'Only the Fraud can copy.';
        if (pl.fraudCopy) return 'You already copied an ability this turn.';
        const ok = this.fraudOptions(p).includes(a.copy);
        return ok ? null : 'Pick a role that another living player has revealed.';
      }
      case 'Diplomat':
        if (this.market) return 'In Black Market the Diplomat has no active ability.';
        if (a.mode === 'end') return this.canEnd(p, a.target) ? null : 'You cannot end that alliance.';
        return this.canTarget(p, a.target) ? null : 'Pick a player you are not already allied with.';
      case 'Assassin': return 'The Assassin attacks automatically after your turn ends.';
      default: return 'That ability is always on.';
    }
  }

  fraudOptions(p) {
    const out = new Set();
    this.living().forEach((i) => { const o = this.pl(i); if (i !== p && o.revealed && o.role && !['Fraud', 'King'].includes(o.role)) out.add(o.role); });
    return [...out];
  }

  checkPlay(p, a, frenzyOn) {
    const s = this.s;
    const pl = this.pl(p);
    const id = a.card;
    if (!pl.hand.includes(id)) return 'That card is not in your hand.';
    const key = this.key(id);
    const def = CARDS[key];
    if (frenzyOn && !s.turn.frenzy.includes(id)) return 'Finish your Frenzy first.';
    if (key === 'crown') return s.roleDeck.length ? 'The Crown can only be played once the role deck is empty.' : 'Use the Play the Crown button.';
    if (def.type === 'defense') return 'Defense cards are played when something is aimed at you.';
    if (key === 'forgedWill') return 'Forged Will is played when another player dies.';
    if (key === 'poisonBlade') return 'Poison Blade is paired with an attack. Play an attack card and add the blade.';
    if (def.type === 'harm' && key !== 'frenzy') return key === 'plague' ? 'Use the Plague options to resolve it.' : 'Harm cards cannot be played.';
    if (a.blade != null) {
      if (!ATTACKS.includes(key)) return 'Poison Blade only pairs with an attack card.';
      if (!pl.hand.includes(a.blade) || this.key(a.blade) !== 'poisonBlade') return 'You do not hold that Poison Blade.';
    }
    const T = (t) => this.canTarget(p, t);
    switch (key) {
      case 'strike': case 'allianceAttack': case 'warHorn': case 'banish': case 'shatter':
        return T(a.target) ? null : 'Pick a non-allied player.';
      case 'spy': case 'expose':
        // Left out, the mode is what the card did before there was a choice: a private Spy, a public Expose.
        if (a.mode != null && !['public', 'private'].includes(a.mode)) return 'Show it to everyone (public) or only to you (private)?';
        if (key === 'spy') return T(a.target) ? null : 'Pick a non-allied player.';
        return T(a.target) && !this.pl(a.target).revealed ? null : 'Pick a non-allied player whose role is hidden.';
      case 'tax': return this.taxPayers(p).length ? null : 'Nobody has a card to give you.';
      case 'ravage': {
        if (!Array.isArray(a.targets) || a.targets.length !== 3 || !a.targets.every(T)) return 'Pick three attacks (non-allied players, repeats allowed).';
        if (a.blade != null && ![0, 1, 2].includes(a.bladeIndex)) return 'Pick which attack the blade goes on.';
        return null;
      }
      case 'misdirect': {
        const x = a.a; const y = a.b;
        if (x === y || !this.alive(x) || !this.alive(y)) return 'Pick two different players.';
        if (![x, y].every((z) => z === p || T(z))) return 'You cannot swap an ally\'s hand.';
        return null;
      }
      case 'pact': case 'trustAlliance':
        if (a.mode === 'offer') return T(a.target) ? null : 'Offer to a player you are not allied with.';
        if (a.mode === 'end') return this.canEnd(p, a.target) ? null : 'You cannot end that alliance.';
        return 'Offer or end?';
      case 'forcedFavor': {
        if (a.mode === 'end') return this.canEnd(p, a.target) ? null : 'You cannot end that alliance.';
        if (a.mode !== 'force') return 'Force or end?';
        if (!T(a.target)) return 'Pick a non-allied player.';
        const others = pl.hand.filter((x) => x !== id);
        const need = Math.min(2, others.length);
        if (!Array.isArray(a.give) || a.give.length !== need || new Set(a.give).size !== need || !a.give.every((x) => others.includes(x))) return `Pick ${need} card${need === 1 ? '' : 's'} to give.`;
        return null;
      }
      case 'usurp':
        if (a.mode === 'draw') return null;
        if (a.mode !== 'crown') return 'Steal the Crown or draw two?';
        if (!s.kingDead) return 'The Crown can only be usurped once the King is dead.';
        if (this.hasCrown(p)) return 'You already hold the Crown.';
        return null;
      case 'steal':
        if (!T(a.target) || !this.pl(a.target).hand.length) return 'Pick a non-allied player who has cards.';
        return CARDS[a.name] ? null : 'Name a card.';
      case 'foresight': case 'strategize': case 'grandPlan': case 'purity': case 'frenzy': return null;
      default: return 'That card cannot be played.';
    }
  }

  playableAtAll(p, id) {
    const key = this.key(id);
    const tg = this.living().filter((t) => this.canTarget(p, t));
    switch (key) {
      case 'strike': case 'allianceAttack': case 'warHorn': case 'banish': case 'spy': case 'shatter': case 'ravage': case 'misdirect': return tg.length > 0;
      case 'tax': return this.taxPayers(p).length > 0;
      case 'expose': return tg.some((t) => !this.pl(t).revealed);
      case 'pact': case 'trustAlliance': return tg.length > 0 || this.allies(p).some((a) => this.canEnd(p, a));
      case 'forcedFavor': return tg.length > 0 || this.allies(p).some((a) => this.canEnd(p, a));
      case 'steal': return tg.some((t) => this.pl(t).hand.length);
      case 'poisonBlade': {
        // During a Frenzy the blade can only ride on another Frenzy attack.
        const pool = this.s.turn && this.s.turn.frenzy && this.s.turn.frenzy.includes(id) ? this.s.turn.frenzy : this.pl(p).hand;
        return pool.some((x) => x !== id && this.pl(p).hand.includes(x) && ATTACKS.includes(this.key(x)) && this.playableAtAll(p, x));
      }
      case 'forgedWill': return false;
      case 'usurp': case 'foresight': case 'strategize': case 'grandPlan': case 'purity': return true;
      default: return false;
    }
  }

  // ---------- doing things ----------
  async doAction(p, a) {
    const s = this.s;
    const pl = this.pl(p);
    switch (a.type) {
      case 'reveal': this.reveal(p); return;
      case 'ability': return this.useAbility(p, a);
      case 'play': return this.playCard(p, a);
      case 'give': {
        if (this.market) return this.gift(p, a.to, a.cards);
        this.removeFromHand(p, a.cards);
        this.pl(a.to).hand.push(...a.cards);
        this.log(`${P(p)} gives ${P(a.to)} ${a.cards.length} card${a.cards.length > 1 ? 's' : ''}.`, { kind: 'alliance' });
        this.log(`You gave ${P(a.to)}: ${this.cardList(a.cards)}.`, { vis: [p], kind: 'private' });
        this.log(`${P(p)} gave you: ${this.cardList(a.cards)}.`, { vis: [a.to], kind: 'private' });
        return;
      }
      case 'discardHarm': {
        this.removeFromHand(p, [a.card]); this.toDiscard([a.card], p);
        this.log(`${P(p)} discards ${C(this.key(a.card))}${this.purity(p) ? ' (Purity)' : ''}.`, { kind: 'harm' });
        return;
      }
      case 'plague': {
        const id = this.has(p, 'plague');
        if (a.mode === 'discard') { this.removeFromHand(p, [id]); this.toDiscard([id], p); this.log(`${P(p)}'s role is already revealed, so ${C('plague')} is discarded.`, { kind: 'harm' }); return; }
        if (a.mode === 'discardHand') {
          const all = this.noCrown(pl.hand); this.removeFromHand(p, all); this.toDiscard(all, p);
          this.log(`${P(p)} resolves ${C('plague')} by discarding their whole hand: ${this.dropList(p, all)}.`, { kind: 'harm' });
          return;
        }
        this.reveal(p, 'to pass on Plague');
        this.removeFromHand(p, [id]);
        this.log(`${P(p)} gives ${C('plague')} to ${P(a.target)}. Harm cannot be blocked.`, { kind: 'harm' });
        await this.receive(a.target, [id], { from: p });
        return;
      }
      case 'crown': {
        this.log(`${P(p)} plays the ${C('crown')} with the role deck empty.`, { kind: 'crown' });
        return this.win([p], `${P(p)} claims the Crown and wins.`);
      }
      case 'frenzyDiscard': {
        this.removeFromHand(p, [a.card]); this.toDiscard([a.card], p);
        s.turn.frenzy = s.turn.frenzy.filter((x) => x !== a.card);
        this.log(`${P(p)} has no legal play for ${C(this.key(a.card))} and discards it (Frenzy).`, { kind: 'harm' });
        return;
      }
    }
  }

  reveal(p, reason) {
    const pl = this.pl(p);
    if (pl.revealed) return;
    pl.revealed = true;
    this.log(`${P(p)} reveals their role: ${R(pl.role)}${reason ? ` (${reason})` : ''}.`, { kind: 'reveal' });
  }

  async useAbility(p, a) {
    const pl = this.pl(p);
    pl.used.push(a.ability);
    switch (a.ability) {
      case 'Spymaster': {
        this.log(`${P(p)} uses the ${R('Spymaster')} ability on ${P(a.target)} (${a.mode === 'hand' ? 'hand' : 'role'}).`, { kind: 'ability' });
        const life = pl.lives;
        const b = await this.blockWindow(p, a.target, { label: `${R('Spymaster')} ability`, cards: [] });
        if (b.blocked || pl.lives !== life || !this.alive(a.target)) return;
        this.peek(p, a.target, a.mode);
        return;
      }
      case 'Rebel':
        pl.rebelDraw = true;
        this.log(`${P(p)} uses the ${R('Rebel')} ability: they will draw up to a full hand at the end of this turn.`, { kind: 'ability' });
        return;
      case 'Fraud':
        pl.fraudCopy = a.copy;
        this.log(`${P(p)} (${R('Fraud')}) copies the ${R(a.copy)} ability until the start of their next turn.`, { kind: 'ability' });
        if (a.copy === 'Jester') this.enterReverse(p); // copying it is the choice
        return;
      case 'Diplomat':
        this.log(`${P(p)} uses the ${R('Diplomat')} ability${a.mode === 'end' ? ' to end an alliance' : ''}.`, { kind: 'ability' });
        if (a.mode === 'end') return this.endAlliance(p, a.target);
        return this.offer(p, a.target, { trust: false });
    }
  }

  peek(p, t, mode) {
    const T = this.pl(t);
    if (mode === 'role') {
      this.pl(p).known[t] = T.role;
      this.log(`You see ${P(t)}'s role: ${R(T.role)}.`, { vis: [p], kind: 'private' });
    } else {
      this.log(`You see ${P(t)}'s hand: ${T.hand.length ? this.cardList(T.hand) : 'empty'}.`, { vis: [p], kind: 'private' });
    }
    this.log(`${P(p)} looked at your ${mode === 'role' ? 'role' : 'hand'}.`, { vis: [t], kind: 'private' });
  }

  async playCard(p, a) {
    const s = this.s;
    const pl = this.pl(p);
    const id = a.card;
    const key = this.key(id);
    const def = CARDS[key];
    const used = [id];
    if (a.blade != null) used.push(a.blade);
    this.removeFromHand(p, used);
    s.limbo.push(...used);
    if (s.turn.frenzy) s.turn.frenzy = s.turn.frenzy.filter((x) => !used.includes(x));
    if (def.type === 'attack' && this.staggered(p) && !pl.revealed) this.reveal(p, 'forced by Stagger');
    const life = pl.lives;
    const ok = () => pl.lives === life && !pl.out && !(s.turn.stiffArmed && s.turn.player === p);
    const blade = a.blade != null ? ` with ${C('poisonBlade')}` : '';
    try {
      switch (key) {
        case 'strike':
          this.log(`${P(p)} plays ${C('strike')}${blade} on ${P(a.target)}.`, { kind: 'attack' });
          await this.attack(p, a.target, { cards: used, blade: a.blade != null, label: C('strike') });
          break;
        case 'allianceAttack': {
          const targets = [a.target, ...this.allies(a.target).filter((x) => x !== p && !this.allied(p, x))];
          this.log(`${P(p)} plays ${C('allianceAttack')}${blade} on ${P(a.target)}${targets.length > 1 ? ` and their allies ${targets.slice(1).map(P).join(', ')}` : ''}.`, { kind: 'attack' });
          for (const t of targets) {
            if (!ok()) break;
            if (!this.alive(t)) continue;
            await this.attack(p, t, { cards: used, blade: a.blade != null && t === a.target, label: C('allianceAttack') });
          }
          break;
        }
        case 'ravage':
          this.reveal(p, 'Ravage');
          this.log(`${P(p)} plays ${C('ravage')}${blade}: three attacks on ${a.targets.map(P).join(', ')}.`, { kind: 'attack' });
          for (let i = 0; i < 3; i++) {
            if (!ok()) break;
            const t = a.targets[i];
            if (!this.canTarget(p, t)) { this.log(`Ravage attack ${i + 1} on ${P(t)} has no valid target and fizzles.`); continue; }
            await this.attack(p, t, { cards: used, blade: a.blade != null && i === a.bladeIndex, label: `${C('ravage')} (${i + 1} of 3)` });
          }
          break;
        case 'warHorn': {
          const t = a.target; const T = this.pl(t); const tl = T.lives;
          this.log(`${P(p)} sounds the ${C('warHorn')}${blade} against ${P(t)}.`, { kind: 'attack' });
          await this.attack(p, t, { cards: used, blade: a.blade != null, label: C('warHorn') });
          // Then the others, one at a time in turn order. The target's death ends it.
          for (let k = 1; k < s.n; k++) {
            if (!ok() || T.lives !== tl || T.out) break;
            const x = (p + k) % s.n;
            if (!this.alive(x) || !this.canTarget(x, t)) continue;
            const options = this.pl(x).hand.filter((c) => JOIN_ATTACKS.includes(this.key(c)));
            const r = await this.ask(x, { type: 'warHorn', from: p, target: t, options, stagger: this.staggered(x) && !this.pl(x).revealed }, { card: null });
            if (r.card == null) this.log(`${P(x)} does not join the ${C('warHorn')}.`, { kind: 'info' });
            else await this.joinAttack(x, t, r.card);
          }
          break;
        }
        case 'misdirect': {
          const x = a.a; const y = a.b;
          this.log(`${P(p)} plays ${C('misdirect')}: ${P(x)} and ${P(y)} will swap hands.`, { kind: 'skill' });
          let blocked = false;
          for (const z of [x, y]) {
            if (z === p) continue;
            const b = await this.blockWindow(p, z, { label: C('misdirect'), cards: used });
            if (b.blocked) { blocked = true; break; }
            if (!ok()) { blocked = true; break; }
          }
          if (blocked || !this.alive(x) || !this.alive(y)) break;
          const hx = [...this.pl(x).hand]; const hy = [...this.pl(y).hand];
          this.pl(x).hand = hy; this.pl(y).hand = hx;
          this.log(`${P(x)} and ${P(y)} swap hands. ${P(x)} now holds ${hy.length}, ${P(y)} holds ${hx.length}.`, { kind: 'skill' });
          const yl = this.pl(y).lives;
          await this.poisonCheck(x, hy, { from: y });
          if (this.pl(y).lives === yl) await this.poisonCheck(y, hx, { from: x });
          break;
        }
        case 'banish': {
          this.log(`${P(p)} plays ${C('banish')} on ${P(a.target)}.`, { kind: 'skill' });
          const b = await this.blockWindow(p, a.target, { label: C('banish'), cards: used });
          if (b.blocked || !this.alive(a.target)) break;
          this.pl(a.target).banished = true;
          this.log(`${P(a.target)} will skip their next turn.`, { kind: 'skill' });
          break;
        }
        case 'expose': {
          const open = a.mode !== 'private';
          const how = open ? ' (shown to everyone)' : ' (seen privately)';
          this.log(`${P(p)} plays ${C('expose')} on ${P(a.target)}${how}.`, { kind: 'skill' });
          const life2 = this.pl(a.target).lives;
          const b = await this.blockWindow(p, a.target, { label: C('expose') + how, cards: used });
          if (b.blocked || !ok() || this.pl(a.target).lives !== life2) break;
          if (open) this.reveal(a.target, 'Exposed'); else this.peek(p, a.target, 'role');
          break;
        }
        case 'spy': {
          const open = a.mode === 'public';
          const how = open ? ' (shown to everyone)' : ' (seen privately)';
          this.log(`${P(p)} plays ${C('spy')} on ${P(a.target)}${how}.`, { kind: 'skill' });
          const b = await this.blockWindow(p, a.target, { label: C('spy') + how, cards: used });
          if (b.blocked || !ok()) break;
          if (open) {
            const { hand } = this.pl(a.target);
            this.log(`Everyone sees ${P(a.target)}'s hand: ${hand.length ? this.cardList(hand) : 'empty'}.`, { kind: 'skill' });
          } else this.peek(p, a.target, 'hand');
          break;
        }
        case 'foresight': {
          const back = this.reversed(p);
          if (!back && !s.actionDeck.length) this.reshuffle();
          const pile = back ? s.discard : s.actionDeck;
          const top = pile.slice(-5).reverse();
          const where = back ? 'the discard pile' : 'the action deck';
          this.log(`${P(p)} plays ${C('foresight')} and looks at the top ${top.length} card${top.length === 1 ? '' : 's'} of ${where}.`, { kind: 'skill' });
          if (!top.length) break;
          this.log(`Top of ${where} (next draw first): ${this.cardList(top)}.`, { vis: [p], kind: 'private' });
          const { card } = await this.ask(p, { type: 'foresight', options: top, cards: top.map((x) => ({ id: x, key: this.key(x) })) }, { card: top[0] });
          pile.splice(pile.indexOf(card), 1);
          pl.hand.push(card);
          this.log(`${P(p)} takes one of them and puts the rest back on top.`, { kind: 'skill' });
          this.log(`You took ${C(this.key(card))}.`, { vis: [p], kind: 'private' });
          break;
        }
        case 'strategize': {
          const all = this.noCrown(pl.hand);
          this.removeFromHand(p, all); this.toDiscard(all, p);
          this.log(`${P(p)} plays ${C('strategize')} and discards their hand${all.length ? `: ${this.dropList(p, all)}` : ''}.`, { kind: 'skill' });
          await this.drawCards(p, Math.max(0, this.limit(p) - this.handSize(p)));
          break;
        }
        case 'pact': case 'trustAlliance':
          if (a.mode === 'end') { this.log(`${P(p)} plays ${C(key)} to end an alliance.`, { kind: 'alliance' }); this.endAlliance(p, a.target); break; }
          this.log(`${P(p)} plays ${C(key)}.`, { kind: 'alliance' });
          await this.offer(p, a.target, { trust: key === 'trustAlliance' });
          break;
        case 'forcedFavor': {
          if (a.mode === 'end') { this.log(`${P(p)} plays ${C('forcedFavor')} to end an alliance.`, { kind: 'alliance' }); this.endAlliance(p, a.target); break; }
          const t = a.target;
          this.log(`${P(p)} plays ${C('forcedFavor')} on ${P(t)}: ${a.give.length} card${a.give.length === 1 ? '' : 's'} and a forced alliance.`, { kind: 'alliance' });
          const b = await this.blockWindow(p, t, { label: C('forcedFavor'), cards: used });
          if (b.blocked || !ok() || !this.alive(t)) break;
          const give = a.give.filter((x) => pl.hand.includes(x));
          this.removeFromHand(p, give);
          if (give.length) {
            this.log(`You gave ${P(t)}: ${this.cardList(give)}.`, { vis: [p], kind: 'private' });
            this.log(`${P(p)} forced these on you: ${this.cardList(give)}.`, { vis: [t], kind: 'private' });
          }
          const tl = this.pl(t).lives;
          await this.receive(t, give, { from: p });
          if (this.alive(t) && this.pl(t).lives === tl && ok() && !this.allied(p, t)) {
            s.alliances.push({ a: p, b: t, forcedBy: p, trust: false });
            this.log(`${P(t)} is forced into an alliance with ${P(p)}. Only ${P(p)} can end it.`, { kind: 'alliance' });
          }
          break;
        }
        case 'usurp': {
          if (a.mode === 'draw') {
            this.log(`${P(p)} plays ${C('usurp')} to draw two cards.`, { kind: 'skill' });
            await this.drawCards(p, 2);
            break;
          }
          this.log(`${P(p)} plays ${C('usurp')} to seize the ${C('crown')}.`, { kind: 'crown' });
          if (s.crown.center) {
            s.crown.center = false; pl.hand.push(s.crown.id);
            this.log(`${P(p)} takes the ${C('crown')} from the center.`, { kind: 'crown' });
            break;
          }
          const h = this.living().find((q) => this.hasCrown(q));
          if (h == null) { this.log(`Nobody holds the ${C('crown')} right now. Usurp finds nothing.`, { kind: 'crown' }); break; }
          this.log(`The ${C('crown')} is in ${P(h)}'s hand.`, { kind: 'crown' });
          const b = await this.blockWindow(p, h, { label: C('usurp'), cards: used });
          if (b.blocked || !ok() || !this.hasCrown(h)) break;
          this.removeFromHand(h, [s.crown.id]); pl.hand.push(s.crown.id);
          this.log(`${P(p)} takes the ${C('crown')} from ${P(h)}.`, { kind: 'crown' });
          break;
        }
        case 'steal': {
          const t = a.target; const T = this.pl(t);
          this.log(`${P(p)} plays ${C('steal')} on ${P(t)} and asks for ${C(a.name)}. Steal cannot be blocked.`, { kind: 'skill' });
          let got = T.hand.find((x) => this.key(x) === a.name);
          if (got) this.log(`${P(t)} has it and hands over ${C(a.name)}.`, { kind: 'skill' });
          else {
            got = T.hand[Math.floor(this.rand() * T.hand.length)];
            this.log(`${P(t)} does not have it. ${P(p)} takes a random card instead.`, { kind: 'skill' });
            this.log(`You took ${C(this.key(got))} from ${P(t)}.`, { vis: [p], kind: 'private' });
            this.log(`${P(p)} took your ${C(this.key(got))}.`, { vis: [t], kind: 'private' });
          }
          this.removeFromHand(t, [got]);
          await this.receive(p, [got], { from: t });
          break;
        }
        case 'shatter': {
          const T = this.pl(a.target);
          const ds = T.hand.filter((x) => CARDS[this.key(x)].type === 'defense');
          this.removeFromHand(a.target, ds); this.toDiscard(ds);
          this.log(`${P(p)} plays ${C('shatter')} on ${P(a.target)}${ds.length ? `, who discards ${this.cardList(ds)}` : ', who had no defense cards'}. Shatter cannot be blocked.`, { kind: 'skill' });
          break;
        }
        case 'tax': {
          const payers = this.taxPayers(p);
          this.log(`${P(p)} plays ${C('tax')}. ${payers.map(P).join(', ')} must each give them a card or block.`, { kind: 'skill' });
          // Everyone decides whether to block at the same time. Blocks then take effect one by one, and a block only covers the player who made it.
          const answers = await Promise.all(payers.map((t) => (this.dodgeActive(t, p) ? null : this.askBlock(p, t, C('tax')))));
          const owing = [];
          for (const [i, t] of payers.entries()) {
            if (!ok()) break;
            const b = await this.blockWindow(p, t, { label: C('tax'), cards: used, answer: answers[i] });
            if (!b.blocked) owing.push(t);
          }
          if (!ok()) break;
          // Everyone chooses at the same time. Running out of time gives a random card, the Crown only if there is nothing else.
          const paid = await Promise.all(owing.filter((t) => this.alive(t) && this.pl(t).hand.length).map(async (t) => {
            const options = [...this.pl(t).hand];
            const spare = this.noCrown(options);
            const r = await this.ask(t, { type: 'tax', from: p, options }, { card: this.shuffle(spare.length ? spare : options)[0] });
            return { t, id: r.card };
          }));
          for (const { t, id: c } of paid) {
            this.removeFromHand(t, [c]);
            this.log(`You gave ${P(p)}: ${C(this.key(c))}.`, { vis: [t], kind: 'private' });
            this.log(`${P(t)} gave you: ${C(this.key(c))}.`, { vis: [p], kind: 'private' });
          }
          this.log(`${P(p)} collects ${paid.length} card${paid.length === 1 ? '' : 's'}.`, { kind: 'skill' });
          // Whoever pays with the Poison Cup is the killer.
          const cup = paid.find((x) => this.key(x.id) === 'poisonCup');
          await this.receive(p, paid.map((x) => x.id), { from: cup ? cup.t : null });
          break;
        }
        case 'grandPlan':
          this.log(`${P(p)} plays ${C('grandPlan')} to draw five cards. They must discard down to ${PLAN_LIMIT} before their end-of-turn draw.`, { kind: 'skill' });
          s.turn.grandPlan = true;
          await this.drawCards(p, 5);
          break;
        case 'purity':
          this.log(`${P(p)} plays ${C('purity')} to draw two cards.`, { kind: 'skill' });
          this.toDiscard([id], p);
          await this.drawCards(p, 2);
          break;
        case 'frenzy': {
          const ds = pl.hand.filter((x) => ['defense', 'harm'].includes(CARDS[this.key(x)].type));
          this.removeFromHand(p, ds); this.toDiscard(ds, p);
          s.turn.frenzy = pl.hand.filter((x) => ['attack', 'skill'].includes(CARDS[this.key(x)].type));
          this.log(`${P(p)} plays ${C('frenzy')}: discards ${ds.length ? this.dropList(p, ds) : 'no other defense or harm cards'} and must now play every attack and skill card in hand (${s.turn.frenzy.length}).`, { kind: 'harm' });
          break;
        }
      }
    } finally {
      const left = used.filter((x) => s.limbo.includes(x));
      if (left.length) this.toDiscard(left, p);
    }
  }

  taxPayers(p) { return this.living().filter((t) => t !== p && this.pl(t).hand.length); }

  // ---------- Black Market gifts ----------
  giftCheck(p, a) {
    const pl = this.pl(p);
    if (!Number.isInteger(a.to) || a.to === p || !this.alive(a.to)) return 'Pick another living player.';
    if (!Array.isArray(a.cards) || !a.cards.length) return 'Pick cards to give.';
    if (new Set(a.cards).size !== a.cards.length || !a.cards.every((id) => pl.hand.includes(id))) return 'You do not hold those cards.';
    if (a.cards.some((id) => CARDS[this.key(id)].type === 'harm')) return 'Harm cards cannot be given.';
    if (this.mistrust(p)) return 'You hold Mistrust: you cannot give cards.';
    if (this.mistrust(a.to)) return `${this.pl(a.to).name} cannot be given cards right now (Mistrust).`;
    return null;
  }

  async gift(p, to, cards) {
    const s = this.s;
    const n = cards.length;
    const cs = `${n} card${n === 1 ? '' : 's'}`;
    // The cards wait face down while the receiver decides. They only see how many.
    this.removeFromHand(p, cards); s.limbo.push(...cards);
    this.log(`${P(p)} offers ${P(to)} a gift of ${cs}.`, { kind: 'gift' });
    this.log(`You offered ${P(to)}: ${this.cardList(cards)}.`, { vis: [p], kind: 'private' });
    const life = this.pl(p).lives;
    const ans = await this.ask(to, { type: 'giftOffer', from: p, count: n }, { accept: false });
    s.limbo = s.limbo.filter((id) => !cards.includes(id));
    const giverOk = this.alive(p) && this.pl(p).lives === life;
    if (!ans.accept || !this.alive(to) || this.mistrust(to)) {
      if (giverOk) { this.pl(p).hand.push(...cards); this.log(`${P(to)} rejects the gift. The cards go back to ${P(p)}.`, { kind: 'gift' }); }
      else { this.toDiscard(cards); this.log(`${P(to)} rejects the gift, and the cards are discarded.`, { kind: 'gift' }); }
      return;
    }
    this.pl(to).hand.push(...cards);
    this.log(`${P(to)} accepts the gift of ${cs} from ${P(p)}.`, { kind: 'gift' });
    this.log(`${P(p)} gave you: ${this.cardList(cards)}.`, { vis: [to], kind: 'private' });
    if (this.hasAbility(to, 'Diplomat')) {
      this.log(`${P(to)} (${R('Diplomat')}) draws a card for the gift.`, { kind: 'ability' });
      await this.drawCards(to, 1);
    }
    // A gift that pushes you over your hand limit means discarding now, unless you are the Diplomat.
    if (this.alive(to) && !this.hasAbility(to, 'Diplomat') && this.handSize(to) > this.limit(to)) await this.discardDown(to, 'gift');
  }

  async offer(p, t, { trust }) {
    const s = this.s;
    if (!this.canTarget(p, t)) return;
    this.log(`${P(p)} offers ${P(t)} ${trust ? 'a Trust Alliance (roles are shown to each other)' : 'an alliance'}.`, { kind: 'alliance' });
    const r = await this.ask(t, { type: 'offer', from: p, trust }, { accept: false });
    if (!r.accept || !this.alive(p) || !this.alive(t) || this.allied(p, t)) { this.log(`${P(t)} declines.`, { kind: 'alliance' }); return; }
    s.alliances.push({ a: p, b: t, forcedBy: null, trust });
    this.log(`${P(p)} and ${P(t)} are now allies.`, { kind: 'alliance' });
    if (trust) {
      this.pl(p).known[t] = this.pl(t).role;
      this.pl(t).known[p] = this.pl(p).role;
      this.log(`Trust Alliance: ${P(t)} shows you their role, ${R(this.pl(t).role)}.`, { vis: [p], kind: 'private' });
      this.log(`Trust Alliance: ${P(p)} shows you their role, ${R(this.pl(p).role)}.`, { vis: [t], kind: 'private' });
    }
  }

  endAlliance(p, ally, how) {
    const x = this.alliance(p, ally);
    if (!x) return;
    this.s.alliances = this.s.alliances.filter((y) => y !== x);
    this.log(`${how ? how + ': ' : ''}the alliance between ${P(p)} and ${P(ally)} is over.`, { kind: 'alliance' });
  }

  // ---------- combat ----------
  dodgeActive(tgt, att) { return !!this.pl(tgt).dodge[att]; }
  clearDodgesAgainst(att) { this.s.players.forEach((pl) => { delete pl.dodge[att]; }); }

  // Asks tgt whether to block. Several players can be asked at once; pass each answer on to blockWindow as info.answer.
  askBlock(att, tgt, what) {
    const T = this.pl(tgt);
    const options = T.hand.filter((id) => CARDS[this.key(id)].type === 'defense');
    return this.ask(tgt, { type: 'block', from: att, what, options, stagger: this.staggered(tgt) && !T.revealed }, { card: null });
  }

  async blockWindow(att, tgt, info) {
    const T = this.pl(tgt);
    if (!this.alive(tgt)) return { blocked: true };
    if (this.dodgeActive(tgt, att)) { this.log(`${P(tgt)}'s ${C('dodge')} still holds. ${info.label} is blocked.`, { kind: 'block' }); return { blocked: true }; }
    const life = T.lives;
    const r = info.answer || await this.askBlock(att, tgt, info.label);
    if (r.card == null || !T.hand.includes(r.card) || T.lives !== life) { this.log(`${P(tgt)} does not block.`, { kind: 'block' }); return { blocked: false }; }
    const key = this.key(r.card);
    if (this.staggered(tgt) && !T.revealed) this.reveal(tgt, 'forced by Stagger');
    this.removeFromHand(tgt, [r.card]); this.toDiscard([r.card], tgt);
    this.log(`${P(tgt)} blocks ${info.label} with ${C(key)}.`, { kind: 'block' });
    if (key === 'dodge') {
      T.dodge[att] = true;
      this.log(`Everything ${P(att)} aims at ${P(tgt)} is blocked until ${P(att)}'s turn ends.`, { kind: 'block' });
    } else if (key === 'deflect') {
      const take = (info.cards || []).filter((id) => this.s.limbo.includes(id));
      if (take.length) {
        this.s.limbo = this.s.limbo.filter((id) => !take.includes(id));
        T.hand.push(...take);
        this.log(`${P(tgt)} takes ${this.cardList(take)} into their hand.`, { kind: 'block' });
      }
    } else if (key === 'stiffArm') {
      const t = this.s.turn;
      if (t && t.player === att && t.stage === 'main' && this.alive(att)) {
        t.stiffArmed = true;
        this.log(`${P(tgt)}'s ${C('stiffArm')} ends ${P(att)}'s turn.`, { kind: 'block' });
      }
    } else if (key === 'counterattack') {
      this.log(`${P(tgt)} counterattacks ${P(att)}.`, { kind: 'attack' });
      if (this.alive(att)) await this.attack(tgt, att, { cards: [], blade: false, label: C('counterattack') });
    }
    return { blocked: true };
  }

  async attack(att, tgt, { cards, blade, label }) {
    if (!this.alive(tgt) || !this.alive(att)) return;
    const A = this.pl(att);
    const T = this.pl(tgt);
    const al = A.lives; const tl = T.lives;
    const b = await this.blockWindow(att, tgt, { label, cards });
    if (b.blocked || A.lives !== al || T.lives !== tl || !this.alive(tgt)) return;
    if (blade) {
      this.log(`The ${C('poisonBlade')} strikes ${P(tgt)}. No guess is needed.`, { kind: 'attack' });
      await this.tryKill(tgt, att, 'Poison Blade');
      return;
    }
    let guess;
    if (T.revealed) guess = T.role;
    else {
      const r = await this.ask(att, { type: 'guess', target: tgt, what: label }, { role: ROLES[Math.floor(this.rand() * ROLES.length)] });
      guess = r.role;
      if (A.lives !== al || T.lives !== tl || !this.alive(tgt)) return;
    }
    if (T.role === guess) {
      this.log(`${P(att)} names ${R(guess)} for ${P(tgt)}. Correct.`, { kind: 'attack' });
      await this.tryKill(tgt, att, `attack by ${P(att)}`);
    } else {
      this.log(`${P(att)} names ${R(guess)} for ${P(tgt)}. Wrong.`, { kind: 'miss' });
    }
  }

  // War Horn: x plays one attack card out of turn, and every hit of it lands on t.
  async joinAttack(x, t, id) {
    const s = this.s; const X = this.pl(x); const T = this.pl(t);
    const xl = X.lives; const tl = T.lives;
    const key = this.key(id); const hits = key === 'ravage' ? 3 : 1;
    if (this.staggered(x) && !X.revealed) this.reveal(x, 'forced by Stagger');
    if (key === 'ravage') this.reveal(x, 'Ravage');
    this.removeFromHand(x, [id]); s.limbo.push(id);
    this.log(`${P(x)} answers the ${C('warHorn')} with ${C(key)} on ${P(t)}.`, { kind: 'attack' });
    try {
      for (let i = 0; i < hits; i++) {
        if (X.lives !== xl || X.out || T.lives !== tl || T.out) break;
        await this.attack(x, t, { cards: [id], blade: false, label: hits > 1 ? `${C(key)} (${i + 1} of ${hits})` : C(key) });
      }
    } finally { if (s.limbo.includes(id)) this.toDiscard([id], x); }
  }

  async tryKill(tgt, killer, cause, { poisonCup = false } = {}) {
    const s = this.s;
    if (!poisonCup && this.knightImmune(tgt)) {
      const kingKiller = killer != null && this.pl(killer).role === 'King';
      const crownKiller = this.hasCrown(killer);
      if (!kingKiller && !crownKiller) {
        const T = this.pl(tgt);
        if (!T.revealed) this.reveal(tgt, 'Knight protection');
        this.log(`${P(tgt)} is protected as the ${R('Knight')}. Only the King or the Crown holder can kill them.`, { kind: 'block' });
        return false;
      }
      if (kingKiller && !crownKiller && !this.pl(killer).revealed) this.reveal(killer, 'only the King can slay the Knight');
      if (crownKiller && !kingKiller) this.log(`${P(killer)} bears the ${C('crown')}, so the ${R('Knight')}'s protection fails.`, { kind: 'crown' });
    }
    await this.die(tgt, killer, cause);
    return true;
  }

  async receive(p, ids, { from }) {
    if (!ids.length || !this.alive(p)) { if (ids.length) this.toDiscard(ids); return; }
    this.pl(p).hand.push(...ids);
    await this.poisonCheck(p, ids, { from });
  }

  // Poison Cup kills anyone who gets it without drawing it (from the action deck, or the discard pile in Reverse Form).
  // from: who held the cards last. They count as the killer, so the Crown goes to them.
  async poisonCheck(p, ids, { from }) {
    if (!this.alive(p)) return;
    const cup = ids.find((id) => this.key(id) === 'poisonCup' && this.pl(p).hand.includes(id));
    if (cup) {
      if (this.purity(p)) { this.log(`${P(p)} receives the ${C('poisonCup')}, but Purity protects them.`, { kind: 'harm' }); return; }
      this.log(`${P(p)} receives the ${C('poisonCup')} without drawing it. It cannot be blocked.`, { kind: 'death' });
      await this.die(p, from != null && from !== p ? from : null, 'Poison Cup');
    }
  }

  async die(v, killer, cause) {
    const s = this.s;
    const V = this.pl(v);
    if (V.out) return;
    const role = V.role;
    if (s.turn.player === v) s.turn.reverse = false;
    V.lives++;
    this.log(`${P(v)} dies (${cause}). Their role card is turned face up: ${R(role)}.`, { kind: 'death' });
    s.deadRoles.push({ player: v, role, turn: s.turn.n });
    const validKiller = killer != null && killer !== v && this.alive(killer);
    if (role === 'King') {
      s.kingDead = true;
      if (s.crown.center && validKiller) {
        s.crown.center = false; this.pl(killer).hand.push(s.crown.id);
        this.log(`${P(killer)} killed the King and takes the ${C('crown')} from the center.`, { kind: 'crown' });
      } else if (s.crown.center) this.log(`The King died without a killer. The ${C('crown')} stays in the center.`, { kind: 'crown' });
    }
    for (const a of this.allies(v)) this.endAlliance(v, a, 'Death');
    // Hand: Forged Will
    let hand = [...V.hand];
    V.hand = [];
    let heir = null;
    const ownWill = hand.find((id) => this.key(id) === 'forgedWill');
    if (ownWill) {
      hand = hand.filter((id) => id !== ownWill);
      this.toDiscard([ownWill]);
      V.hand = hand;
      this.log(`${P(v)} held ${C('forgedWill')} and keeps their hand (${hand.length} card${hand.length === 1 ? '' : 's'}).`, { kind: 'skill' });
      if (hand.includes(s.crown.id)) this.log(`Your ${C('forgedWill')} keeps the ${C('crown')} in your hand.`, { vis: [v], kind: 'private' });
    } else if (hand.length) {
      s.limbo.push(...hand);
      const cands = this.living().filter((q) => q !== v);
      if (cands.length) {
        this.log(`${P(v)}'s hand (${hand.length}) is about to be discarded. Every player may answer with Forged Will.`, { kind: 'info' });
        const rs = await Promise.all(cands.map((q) => this.ask(q, { type: 'forgedWill', dead: v, count: hand.length }, { use: false }).then((r) => ({ q, r }))));
        const order = cands.slice().sort((a, b) => ((a - v + s.n) % s.n) - ((b - v + s.n) % s.n));
        heir = order.find((q) => rs.find((x) => x.q === q).r.use && this.has(q, 'forgedWill') && this.alive(q)) ?? null;
      }
      s.limbo = s.limbo.filter((id) => !hand.includes(id));
      if (heir != null) {
        const fw = this.has(heir, 'forgedWill');
        this.removeFromHand(heir, [fw]); this.toDiscard([fw], heir);
        this.log(`${P(heir)} plays ${C('forgedWill')} and takes ${P(v)}'s hand (${hand.length} card${hand.length === 1 ? '' : 's'}).`, { kind: 'skill' });
        this.log(`You inherit: ${this.cardList(hand)}.`, { vis: [heir], kind: 'private' });
      } else {
        // Nobody took the hand with Forged Will: the killer takes the Crown, everything else is discarded.
        const crownHere = hand.includes(s.crown.id);
        const rest = this.noCrown(hand);
        if (rest.length) { this.toDiscard(rest); this.log(`${P(v)}'s hand is discarded: ${this.cardList(rest)}.`, { kind: 'death' }); }
        if (crownHere) {
          if (validKiller && this.alive(killer)) {
            this.pl(killer).hand.push(s.crown.id);
            this.log(`${P(killer)} takes a card from ${P(v)}'s body.`, { kind: 'death' });
            this.log(`You take the ${C('crown')} from ${P(v)}'s body.`, { vis: [killer], kind: 'private' });
          } else this.crownToCenter();
        }
      }
    }
    // Reset the character
    V.revealed = false; V.role = null; V.known = {}; V.fraudCopy = null; V.used = []; V.rebelDraw = false; V.banished = false; V.dodge = {};
    s.players.forEach((o) => { delete o.known[v]; delete o.dodge[v]; });
    if (s.turn.player === v) { s.turn.activeDied = true; s.turn.frenzy = null; }
    // Draw from the role deck. Only games saved by older versions still have harm cards in it.
    while (true) {
      if (!s.roleDeck.length) {
        V.out = true;
        if (V.hand.length) { const h = [...V.hand]; V.hand = []; this.toDiscard(h); }
        this.log(`The role deck is empty. ${P(v)} is out of the game.`, { kind: 'death' });
        break;
      }
      const c = s.roleDeck.pop();
      if (c.harm) {
        s.actionDeck.push(c.harm);
        s.actionDeck = this.shuffle(s.actionDeck);
        this.log(`${P(v)} draws ${C(this.key(c.harm))} from the role deck. It is shuffled into the action deck.`, { kind: 'harm' });
        continue;
      }
      V.role = c.role;
      this.log(`${P(v)} draws a new secret role from the role deck (${s.roleDeck.length} left).`, { kind: 'info' });
      this.log(`Your new role is ${R(c.role)}.`, { vis: [v], kind: 'private' });
      break;
    }
    if (heir != null) await this.receive(heir, hand, { from: v });
    this.checkEnd();
  }

  checkEnd() {
    const s = this.s;
    if (s.winner) return;
    const alive = this.living();
    if (alive.length <= 1) return this.win(alive, alive.length ? `${P(alive[0])} is the last player standing.` : 'Nobody is left standing.');
    if (!s.roleDeck.length && !s.kingDead) {
      const k = alive.find((i) => this.pl(i).role === 'King');
      if (k != null) {
        this.pl(k).revealed = true;
        return this.win([k], `The role deck is empty and the King was never killed. ${P(k)} wins as the ${R('King')}.`);
      }
    }
  }

  win(players, reason) {
    const s = this.s;
    s.winner = { players, reason };
    this.log(reason, { kind: 'win' });
    const roles = s.players.map((pl, i) => `${P(i)}: ${pl.role ? R(pl.role) : 'out'}`).join(', ');
    this.log(`Final roles: ${roles}.`, { kind: 'win' });
    throw new GameOver();
  }

  // ---------- drawing / end of turn ----------
  reshuffle() {
    const s = this.s;
    if (!s.discard.length) return;
    s.actionDeck = this.shuffle([...s.discard, ...s.actionDeck]);
    s.discard = [];
    this.log('The action deck ran out. The discard pile is shuffled into a new action deck.', { kind: 'info' });
  }

  async drawCards(p, n) {
    const s = this.s;
    if (n > 0 && this.reversed(p)) {
      const took = s.discard.splice(-n).reverse();
      this.log(took.length ? `${P(p)} takes ${this.cardList(took)} from the discard pile.` : `The discard pile is empty, so ${P(p)} draws nothing.`, { kind: 'draw' });
      this.pl(p).hand.push(...took); // still a draw, so the Poison Cup is harmless
      return;
    }
    const got = [];
    for (let i = 0; i < n; i++) {
      if (!s.actionDeck.length) this.reshuffle();
      if (!s.actionDeck.length) break;
      const id = s.actionDeck.pop();
      this.pl(p).hand.push(id);
      got.push(id);
    }
    if (got.length) {
      this.log(`${P(p)} draws ${got.length} card${got.length === 1 ? '' : 's'}.`, { kind: 'draw' });
      this.log(`You drew ${this.cardList(got)}.`, { vis: [p], kind: 'private' });
    }
  }

  async endOfTurn(p) {
    const s = this.s;
    const pl = this.pl(p);
    if (pl.out) return;
    if (s.turn.grandPlan) await this.discardDown(p, 'grandPlan', PLAN_LIMIT);
    let n = 1 + this.allies(p).length;
    if (pl.rebelDraw) n = Math.max(n, this.limit(p) - this.handSize(p));
    const why = [this.allies(p).length ? `+${this.allies(p).length} for alliances` : '', pl.rebelDraw ? 'Rebel: up to a full hand' : ''].filter(Boolean).join(', ');
    this.log(`${P(p)} ends their turn.${why ? ` End-of-turn draw: ${n} (${why}).` : ''}`, { kind: 'draw' });
    await this.drawCards(p, n);
    if (!this.alive(p)) return;
    await this.discardDown(p, 'end');
    this.clearDodgesAgainst(p);
    // Assassin strikes after the turn
    if (this.hasAbility(p, 'Assassin') && !pl.used.includes('Assassin')) {
      const options = this.living().filter((t) => this.canTarget(p, t));
      if (options.length) {
        const r = await this.ask(p, { type: 'assassin', options }, { target: null });
        if (r.target != null && this.canTarget(p, r.target)) {
          pl.used.push('Assassin');
          this.log(`${P(p)} uses the ${R('Assassin')} ability on ${P(r.target)} after their turn.`, { kind: 'attack' });
          await this.attack(p, r.target, { cards: [], blade: false, label: `the ${R('Assassin')}'s strike` });
        }
      }
    }
  }

  // Discard down to the hand limit. Harm cards and the Crown can't be discarded here (Purity or a revealed Stagger aside).
  async discardDown(p, why, L = this.limit(p)) {
    const s = this.s;
    const pl = this.pl(p);
    const over = this.handSize(p) - L;
    if (over > 0) {
      const options = pl.hand.filter((id) => {
        const k = this.key(id);
        if (k === 'crown') return false;
        if (CARDS[k].type !== 'harm') return true;
        if (this.purity(p)) return true;
        return k === 'stagger' && pl.revealed;
      });
      const need = Math.min(over, options.length);
      if (need > 0) {
        const r = await this.ask(p, { type: 'discard', count: need, options, limit: L, why }, { cards: this.shuffle(options).slice(0, need) });
        const ids = r.cards.filter((id) => pl.hand.includes(id));
        this.removeFromHand(p, ids);
        this.toDiscard(ids, p);
        this.log(`${P(p)} discards down to ${L}: ${this.dropList(p, ids)}.`, { kind: 'draw' });
      }
      if (this.handSize(p) > L) this.log(`${P(p)} is stuck with more than ${L} cards because harm cards and the Crown cannot be discarded.`, { kind: 'harm' });
    }
  }

  // ---------- out-of-turn actions ----------
  // An ally of the active player hands them cards during that player's turn.
  allyGive(p, cards) {
    const s = this.s;
    if (s.winner || !s.turn) return 'The game is not running.';
    if (this.pausedAt != null) return PAUSED;
    const to = s.turn.player;
    const idle = s.prompts.length === 1 && s.prompts[0].type === 'turn' && s.prompts[0].player === to;
    if (!idle) return 'You can trade only while your ally is choosing their next move.';
    if (!this.allied(p, to)) return 'You can only give cards to an ally, on their turn.';
    const pl = this.pl(p);
    if (!Array.isArray(cards) || !cards.length || new Set(cards).size !== cards.length || !cards.every((id) => pl.hand.includes(id))) return 'You do not hold those cards.';
    if (cards.some((id) => CARDS[this.key(id)].type === 'harm')) return 'Harm cards cannot be traded.';
    this.removeFromHand(p, cards);
    this.pl(to).hand.push(...cards);
    this.log(`${P(p)} gives their ally ${P(to)} ${cards.length} card${cards.length > 1 ? 's' : ''}.`, { kind: 'alliance' });
    this.log(`You gave ${P(to)}: ${this.cardList(cards)}.`, { vis: [p], kind: 'private' });
    this.log(`${P(p)} gave you: ${this.cardList(cards)}.`, { vis: [to], kind: 'private' });
    this.onStable(this.snapshot());
    return null;
  }

  chat(p, text, channel) {
    const s = this.s;
    text = String(text || '').slice(0, 400).trim();
    if (!text) return 'Empty message.';
    // channel: 'all' (whole table), 'allies', or an array of seats for a private or group chat
    let rec = null;
    if (channel === 'allies') {
      rec = [p, ...this.allies(p)].sort((a, b) => a - b);
      if (rec.length < 2) return 'You have no allies to talk to.';
    } else if (Array.isArray(channel)) {
      const to = [...new Set(channel.map(Number))].filter((x) => Number.isInteger(x) && x >= 0 && x < s.n && x !== p);
      if (!to.length) return 'Pick who to message.';
      rec = [p, ...to].sort((a, b) => a - b);
      if (rec.length >= s.n) rec = null; // everyone picked is just the table
    }
    s.chat.push({ i: s.seq++, from: p, rec, text, at: this.now(), t: s.turn ? s.turn.n : 0 });
    if (s.chat.length > 400) s.chat.splice(0, s.chat.length - 400);
    this.changed();
    return null;
  }

  // ---------- views ----------
  cardHint(p, id) {
    const key = this.key(id);
    const def = CARDS[key];
    if (key === 'crown') return this.s.roleDeck.length ? 'Play it to win once the role deck is empty.' : 'Play it now to win.';
    if (def.type === 'defense') return 'Held for blocking.';
    if (key === 'forgedWill') return 'Waits for a death.';
    if (key === 'poisonBlade') return this.playableAtAll(p, id) ? 'Add it to an attack card.' : 'Needs an attack card.';
    if (def.type === 'harm') {
      if (key === 'frenzy') return this.purity(p) ? 'Purity: you may discard it.' : 'Must be played this turn.';
      if (key === 'plague') return this.purity(p) ? 'Purity: you may discard it.' : 'Must be resolved this turn.';
      if (this.purity(p)) return 'Purity: you may discard it.';
      if (key === 'stagger' && this.pl(p).revealed) return 'Role revealed: you may discard it.';
      return 'Cannot be discarded.';
    }
    return this.playableAtAll(p, id) ? '' : 'No legal play right now.';
  }

  view(p) {
    const s = this.s;
    const me = p != null && s.players[p] ? s.players[p] : null;
    const over = !!s.winner;
    const players = s.players.map((pl, i) => ({
      i, name: pl.name, out: pl.out, handCount: pl.hand.length, revealed: pl.revealed,
      role: pl.revealed || i === p || over ? pl.role : null,
      known: me && i !== p && !pl.revealed && me.known[i] ? me.known[i] : null,
      allies: this.allies(i),
      forcedBy: this.allies(i).map((a) => ({ with: a, forcedBy: this.alliance(i, a).forcedBy, trust: this.alliance(i, a).trust })),
      banished: pl.banished, crown: i === p && this.hasCrown(i),
      fraudCopy: pl.revealed ? pl.fraudCopy : null,
      dodging: Object.keys(pl.dodge).map(Number),
      deaths: pl.lives,
      hand: over ? pl.hand.map((id) => this.key(id)) : undefined,
    }));
    const myPrompts = s.prompts.filter((x) => x.player === p).map((x) => ({ ...x }));
    const waiting = s.prompts.map((x) => ({ player: x.player, type: x.type, deadline: x.deadline }));
    const isActive = me && s.turn && s.turn.player === p && !over;
    let legal = null;
    if (me && !me.out && !over) {
      const frenzy = isActive && s.turn.frenzy ? s.turn.frenzy.filter((id) => me.hand.includes(id)) : [];
      legal = {
        active: !!isActive,
        canReveal: !me.revealed,
        abilities: isActive ? this.abilityList(p) : [],
        obligations: isActive ? this.obligations(p) : [],
        frenzy,
        canCrown: isActive && this.hasCrown(p) && !s.roleDeck.length,
        hints: Object.fromEntries(me.hand.map((id) => [id, this.cardHint(p, id)])),
        fraudOptions: me.role === 'Fraud' ? this.fraudOptions(p) : [],
        canAllyGive: !this.market && !isActive && s.turn && this.allied(p, s.turn.player) && s.prompts.length === 1 && s.prompts[0].type === 'turn',
      };
    }
    return {
      me: p, over, winner: s.winner, n: s.n, mode: s.mode || 'classic',
      players,
      hand: me ? me.hand.map((id) => ({ id, key: this.key(id) })) : [],
      myRole: me ? me.role : null,
      myLimit: me ? this.limit(p) : null,
      used: me ? me.used : [],
      rebelDraw: me ? me.rebelDraw : false,
      decks: { action: s.actionDeck.length, role: s.roleDeck.length, discard: s.discard.map((id) => this.key(id)), deadRoles: s.deadRoles },
      crown: { center: s.crown.center, kingDead: s.kingDead },
      turn: s.turn ? { player: s.turn.player, n: s.turn.n, reverse: !!s.turn.reverse } : null,
      prompts: myPrompts,
      waiting,
      legal,
      log: s.log.filter((e) => e.vis == null || (p != null && e.vis.includes(p))),
      chat: s.chat.filter((c) => c.rec == null || (p != null && c.rec.includes(p))),
    };
  }

  abilityList(p) {
    const pl = this.pl(p);
    if (!pl.revealed) return [];
    const out = [];
    const roles = [pl.role];
    if (pl.role === 'Fraud' && pl.fraudCopy) roles.push(pl.fraudCopy);
    for (const r of roles) {
      if (['Spymaster', 'Rebel'].includes(r) || (r === 'Diplomat' && !this.market) || (r === 'Fraud' && !pl.fraudCopy)) out.push({ role: r, used: pl.used.includes(r) });
    }
    return out;
  }
}
