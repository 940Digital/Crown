// Card and role definitions for CROWN. Shared by the server engine and the browser client.

export const ROLES = ['Assassin', 'King', 'Rebel', 'Knight', 'Spymaster', 'Fraud', 'Jester', 'Diplomat'];

export const ROLE_INFO = {
  Assassin: { kind: 'active', text: 'After your turn ends, attack a player. (Once per turn, while revealed.)' },
  King: { kind: 'static', text: 'If the King is never killed before the role deck runs out, you win.' },
  Rebel: { kind: 'active', text: 'Draw up to a full hand at the end of this turn. (Once per turn, while revealed.)' },
  Knight: { kind: 'static', text: 'Cannot be killed by anyone but the King or the Crown holder. Poison Cup still kills. Works even while hidden.' },
  Spymaster: { kind: 'active', text: "Look at another player's hand or role card. (Once per turn, while revealed.)" },
  Fraud: { kind: 'active', text: 'Copy the ability of any revealed role until the start of your next turn. (Once per turn.)' },
  Jester: { kind: 'active', text: 'At the start of your turn, you may enter Reverse Form until it ends: draw from the discard pile, and put the cards you play or discard on top of the deck.' },
  Diplomat: { kind: 'active', text: 'Offer or end an alliance once per turn without a card. While revealed, you and all your allies get +1 hand limit.',
    market: { kind: 'static', text: 'While revealed: whenever someone gives you cards, draw one more from the deck. You only discard down to your hand limit at the end of your own turn.' } },
};

// Game modes. The host picks one in the lobby before the game starts.
export const MODES = {
  market: { name: 'Black Market', text: 'No alliances. On your turn you can offer cards to anyone, face down.' },
  classic: { name: 'Classic', text: 'The original rules: alliances, Pact, Trust Alliance and Forced Favor.' },
};
export const DEFAULT_MODE = 'market';
const CLASSIC_ONLY = ['pact', 'forcedFavor', 'trustAlliance', 'allianceAttack'];
const MARKET_ONLY = ['stiffArm', 'mistrust'];
export const inMode = (key, mode) => (mode === 'market' ? !CLASSIC_ONLY.includes(key) : !MARKET_ONLY.includes(key));

// type: attack | skill | defense | harm
export const CARDS = {
  strike: { name: 'Strike', type: 'attack', count: 2, text: 'Attack another player.' },
  poisonBlade: { name: 'Poison Blade', type: 'attack', count: 1, text: 'Pair with one attack card. That attack kills without a guess. Can be blocked. Cannot kill the Knight.' },
  allianceAttack: { name: 'Alliance Attack', type: 'attack', count: 1, text: 'Attack a player and each of their allies.' },
  ravage: { name: 'Ravage', type: 'attack', count: 1, text: 'Reveal your role, then make 3 attacks, spread however you like.' },
  warHorn: { name: 'War Horn', type: 'attack', count: 1, text: 'Attack a player. Then every other player may play 1 attack card against them.' },

  misdirect: { name: 'Misdirect', type: 'skill', count: 2, text: 'Two players swap hands, or you swap hands with another player.' },
  banish: { name: 'Banish', type: 'skill', count: 1, text: 'Another player skips their next turn.' },
  expose: { name: 'Expose', type: 'skill', count: 1, text: "Learn another player's role: reveal it to everyone, or see it privately." },
  spy: { name: 'Spy', type: 'skill', count: 1, text: "Look at another player's hand: show it to everyone, or see it privately." },
  foresight: { name: 'Foresight', type: 'skill', count: 1, text: 'Look at the top 5 cards. Take 1 and put the rest back on top.' },
  forgedWill: { name: 'Forged Will', type: 'skill', count: 1, text: 'When another player dies, play this to take their hand. If you die holding it, you keep your hand.' },
  strategize: { name: 'Strategize', type: 'skill', count: 1, text: 'Discard your hand and draw up to a full hand.' },
  pact: { name: 'Pact', type: 'skill', count: 1, text: 'Offer an alliance to another player, or end one of your alliances.' },
  forcedFavor: { name: 'Forced Favor', type: 'skill', count: 1, text: 'Give a player two cards and force them into an alliance only you can end. Or end one of your alliances.' },
  trustAlliance: { name: 'Trust Alliance', type: 'skill', count: 1, text: 'Offer an alliance. If accepted, you show each other your roles. Or end one of your alliances.' },
  usurp: { name: 'Usurp', type: 'skill', count: 1, text: 'Steal the Crown (only once the King is dead), or draw two cards.' },
  steal: { name: 'Steal', type: 'skill', count: 2, text: 'Name a card and ask a player for it. If they do not have it, take a random card. Cannot be blocked.' },
  shatter: { name: 'Shatter', type: 'skill', count: 1, text: 'Another player discards all their defense cards. Cannot be blocked.' },
  tax: { name: 'Tax', type: 'skill', count: 1, text: 'Every other player must give you a card of their choice.' },
  grandPlan: { name: 'Grand Plan', type: 'skill', count: 1, text: 'Draw five cards. You can play them this turn, but must discard down to 3 cards before your end-of-turn draw.' },
  purity: { name: 'Purity', type: 'skill', count: 1, text: 'Discard to draw two cards. While held, harm cards cannot affect you and you may discard them.' },

  guard: { name: 'Guard', type: 'defense', count: 2, text: 'Block a card or ability aimed at you.' },
  dodge: { name: 'Dodge', type: 'defense', count: 1, text: 'Block it, and everything that player aims at you until their turn ends.' },
  counterattack: { name: 'Counterattack', type: 'defense', count: 1, text: 'Block it, then attack that player.' },
  deflect: { name: 'Deflect', type: 'defense', count: 1, text: 'Block it and take the card they used against you.' },
  stiffArm: { name: 'Stiff Arm', type: 'defense', count: 1, text: "Block a player's card and end their turn." },

  // The Crown is not in any deck. It starts face up in the center and, once taken, is held face down in a hand like any card.
  crown: { name: 'Crown', type: 'crown', count: 0, text: 'Kill the King to take it. Hidden in your hand. If you die holding it, your killer takes it. Once the role deck is empty, play it to win.' },

  poisonCup: { name: 'Poison Cup', type: 'harm', count: 1, text: 'If you receive this any way other than drawing it from the action deck, you die. Kills the Knight.' },
  stagger: { name: 'Stagger', type: 'harm', count: 1, text: 'You cannot play attack or defense cards without revealing your role. Discard freely once revealed.' },
  load: { name: 'Load', type: 'harm', count: 1, text: 'You can hold no more than two other cards (hand limit 3).' },
  plague: { name: 'Plague', type: 'harm', count: 1, text: 'Must be played on your turn: discard your whole hand, or reveal your role and give Plague away. If already revealed, just discard it.' },
  mistrust: { name: 'Mistrust', type: 'harm', count: 1, text: 'You cannot give cards or be given cards.' },
  frenzy: { name: 'Frenzy', type: 'harm', count: 1, text: 'Must be played on your turn: discard all defense and harm cards, then play every attack and skill card you hold.' },
};

export const CARD_KEYS = Object.keys(CARDS);
export const ACTION_KEYS = CARD_KEYS.filter((k) => !['harm', 'crown'].includes(CARDS[k].type));
export const HARM_KEYS = CARD_KEYS.filter((k) => CARDS[k].type === 'harm');

export const cardText = (key) => (CARDS[key] ? CARDS[key].text : '');
export const roleInfo = (role, mode) => (mode === 'market' && ROLE_INFO[role] && ROLE_INFO[role].market) || ROLE_INFO[role];
