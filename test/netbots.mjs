// Random network bots for local testing: node test/netbots.mjs <ROOM> <host:port> Name1 Name2 ...
import { ROLES, CARD_KEYS } from '../src/cards.js';

let [code, hostport = 'localhost:8787', ...names] = process.argv.slice(2);
let hostKey = process.env.HOSTKEY || null;
if (code === 'NEW') {
  const r = await (await fetch(`${hostport.startsWith('localhost') ? 'http' : 'https'}://${hostport}/api/rooms`, { method: 'POST' })).json();
  code = r.code; hostKey = r.hostKey; console.log(`ROOM ${code}`);
}
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const delay = Number(process.env.BOT_DELAY || 500);

function bot(name) {
  let ws;
  let seat = null; let isHost = false; let token = process.env['TOKEN_' + name] || null; let view = null; let busy = new Set(); let lastErr = 0;
  const send = (m) => { try { ws.send(JSON.stringify(m)); } catch {} };
  const open = () => {
  ws = new WebSocket(`${hostport.startsWith("localhost") ? "ws" : "wss"}://${hostport}/api/rooms/${code}/ws`);
  ws.onclose = () => setTimeout(open, 1500);
  ws.onopen = () => { busy = new Set(); send({ t: 'hello', token, hostKey: name === names[0] ? hostKey : null }); };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    // SEATS=5..8: the host bot sets the table size first, the rest join a moment later
    if (m.t === 'hello' && m.host && process.env.SEATS) send({ t: 'settings', seats: Number(process.env.SEATS) });
    if (m.t === 'hello' && m.seat == null && !token) setTimeout(() => send({ t: 'join', name }), name === names[0] ? 0 : 800);
    if (m.t === 'joined') { seat = m.seat; token = m.token; console.log(`${name} seated at ${seat} token ${token}`); }
    if (m.t === 'error') { lastErr = Date.now(); if (!/no longer open/.test(m.msg)) console.log(`${name} error: ${m.msg}`); }
    if (m.t === 'hello' && m.seat != null) seat = m.seat;
    if (m.t === 'hello' || m.t === 'state') isHost = !!m.host;
    if (m.t === 'state') { view = m.view; if (process.env.AUTOSTART && isHost && m.room.phase === 'lobby' && m.room.seats.length === (m.room.settings.seats || 4)) send({ t: 'start' }); if (view && view.over) console.log(`${name}: game over after turn ${view.turn.n}`); act(); 
      // CHATTY=1: bots now and then whisper to one player or a small group, or talk to the table
      if (process.env.CHATTY && view && !view.over && seat != null && Math.random() < 0.15) {
        const others = view.players.map((_, i) => i).filter((i) => i !== seat);
        const r = Math.random();
        const to = r < 0.4 ? [others[Math.floor(Math.random() * others.length)]] : r < 0.7 ? others.sort(() => Math.random() - 0.5).slice(0, 2) : null;
        setTimeout(() => send({ t: 'chat', text: to ? `psst ${to.map((i) => view.players[i].name).join(' and ')}, it is ${name}` : `${name} to the table`, channel: 'all', to: to || undefined }), 300);
      }
    }
  };
  };
  open();
  function act() {
    if (!view || seat == null) return;
    for (const pr of view.prompts) {
      if (busy.has(pr.id)) continue;
      busy.add(pr.id);
      setTimeout(() => send({ t: 'respond', id: pr.id, resp: decide(pr) }), delay);
    }
  }
  function decide(pr) {
    const others = view.players.filter((p) => p.i !== seat && !p.out).map((p) => p.i);
    switch (pr.type) {
      case 'turn': {
        if (view.legal.canCrown) return { type: 'crown' };
        if (view.legal.obligations.length || Math.random() < (process.env.AGGRO ? 0.3 : 0.55)) {
          const h = view.hand;
          const plague = h.find((c) => c.key === 'plague');
          if (plague) { busy.delete(pr.id); return { type: 'plague', mode: view.players[seat].revealed ? 'discard' : 'discardHand' }; }
          const fr = h.find((c) => c.key === 'frenzy');
          if (fr) { busy.delete(pr.id); return { type: 'play', card: fr.id }; }
          const fz = view.legal.frenzy[0];
          if (fz) { busy.delete(pr.id); return { type: 'frenzyDiscard', card: fz }; }
          if (!view.legal.obligations.length && Math.random() < (process.env.AGGRO ? 0.25 : 0.7)) return { type: 'endTurn' };
        }
        if (view.mode === 'market' && Math.random() < 0.25) {
          const g = view.hand.filter((x) => !['poisonCup', 'stagger', 'load', 'plague', 'frenzy', 'mistrust'].includes(x.key));
          if (g.length) { busy.delete(pr.id); return { type: 'give', to: pick(others), cards: [pick(g).id] }; }
        }
        const c = pick(view.hand.length ? view.hand : [{ id: null }]);
        if (!c.id) return { type: 'endTurn' };
        busy.delete(pr.id); // allow another attempt on the same prompt if this is rejected
        const t = process.env.TARGET && Math.random() < 0.8 ? Number(process.env.TARGET) : pick(others);
        return { type: 'play', card: c.id, target: t, targets: [t, pick(others), pick(others)], a: seat, b: t, mode: ['spy', 'expose'].includes(c.key) ? pick(['public', 'private']) : pick(['offer', 'force', 'draw']), name: pick(CARD_KEYS), give: view.hand.filter((x) => x.id !== c.id).slice(0, 2).map((x) => x.id) };
      }
      case 'block': return { card: pr.options.length && Math.random() < 0.4 ? pick(pr.options) : null };
      case 'guess': return { role: process.env.GUESS && Math.random() < 0.7 ? process.env.GUESS : pick(ROLES) };
      case 'offer': return { accept: Math.random() < 0.5 };
      case 'forgedWill': return { use: view.hand.some((c) => c.key === 'forgedWill') };
      case 'discard': return { cards: pr.options.slice(0, pr.count) };
      case 'reverse': return { reverse: Math.random() < 0.5 };
      case 'foresight': return { card: pick(pr.options) };
      case 'warHorn': return { card: pr.options.length && Math.random() < 0.7 ? pick(pr.options) : null };
      case 'assassin': return { target: pick(pr.options) };
      case 'giftOffer': return { accept: Math.random() < 0.7 };
      case 'tax': return { card: pick(pr.options) };
    }
    return {};
  }
  // if a play was rejected, fall back to ending the turn
  setInterval(() => {
    if (!view || !lastErr || Date.now() - lastErr > 3000) return;
    lastErr = 0;
    const pr = view.prompts.find((p) => p.type === 'turn');
    if (pr) send({ t: 'respond', id: pr.id, resp: Math.random() < 0.5 ? { type: 'endTurn' } : { type: 'play', card: (pick(view.hand) || {}).id, target: pick(view.players.filter((p) => p.i !== seat).map((p) => p.i)) } });
  }, 1000);
}

names.forEach((n, i) => setTimeout(() => bot(n), i * 400));
