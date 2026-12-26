// Default rulebook (V3). Players can edit the live copy in game; this is the seed text.
export const DEFAULT_RULEBOOK = `# CROWN | Rulebook V3

## Setup
1. Split the cards into two piles: **role cards** and the **action deck** (attack, skill, defense and harm cards).
2. Place the **Crown** face up in the center of the table. It belongs to no deck.
3. Take the **King** out of the role cards and show it to everyone, so everyone knows a King is in play.
4. Draw more role cards until there is one per player (King included). Shuffle them and deal one face down to each player.
5. Add **three extra role cards** (three different roles, never the King) to the role cards that are left and shuffle them. This is the **role deck**.
6. Shuffle the action deck, harm cards included, and deal **three action cards** to each player. The dealer moves first and play goes clockwise.

**Players:** 4 to 8. The host sets the number of seats in the lobby. With more than 4 players, add extra copies of the role cards (never a second King), scaling up so that at **8 players there are two of every role except the King**. At 5 to 7 players, add about 2 random extra roles per extra player. The three extra roles for the role deck come on top of that. The action deck stays the same at every table size. Two players can hold the same role, though with 4 players everyone starts with a different one.

**Hidden information:** nobody sees your hand or your role but you. Once your role is revealed it stays face up until that character dies or the game ends. Hand sizes, deck sizes and the discard pile are public.

**Talking:** anyone can talk at any time. Chat to the whole table, privately to one player, or to a small group. Only the players in a private chat can see it, and nobody else is told that it happened. Anything said in chat is talk, never a binding promise.

## Your turn
On your turn you may, in any order and as often as you like (all optional):
- Trade cards and talk with your allies.
- Reveal your role and use its ability (active abilities once per turn).
- Play as many action cards as you want.

At the end of your turn (mandatory):
1. Draw 1 card from the action deck, plus 1 more for every alliance you have.
2. Discard down to your **hand limit** (5). You may go over the limit mid-turn, as long as you come back down here.

**Harm cards can never be discarded in this discard step.** Each harm card has its own way out (see its text), or another card has to remove it.

If the action deck runs out, shuffle the discard pile to form a new action deck.

## Attacks
An attack targets one player. The target may **block before the attack takes effect**, so a blocked attack never gets a guess. If it is not blocked, the attacker names a role. If the guess is right, the target dies. If the target's role is already revealed, the guess is automatic.

## Blocking
Defense cards cancel any card or ability aimed at you **before it takes effect**, not just attacks. Cards marked "cannot be blocked" and all harm cards cannot be blocked. You always get the chance to respond (even with no defense cards) so nobody can read your hand from a pause. Each response window lasts 120 seconds and then passes automatically.

## Taking a break
The host can **pause** the game at any time. Every timer stops and nobody can make a move, but chat stays open. When the host resumes, each open decision has exactly the time it had left.

## Alliances
Some skill and role cards create an alliance between two players. For each alliance you draw an extra card at the end of your turn, and you cannot harm or be harmed by your ally. Alliances are made and broken only with cards and abilities. An alliance ends when either ally dies.

## The Crown
The Crown sits face up in the center at the start of the game. It belongs to no deck. Once someone takes it, it is **a card held face down in their hand**: nobody is told who has it. It moves like any other card.
- **Kill the King and you take the Crown** into your hand. If the **Poison Cup** kills the King, or whoever holds the Crown, the killer is the player who held the Poison Cup last. If there is no killer left in the game, the Crown stays in the center.
- **Steal** can take it: name the Crown, or get it as the random card.
- **Misdirect** swaps it along with the rest of the hand.
- **Spy** and the Spymaster can see it in a hand.
- **Usurp** takes it once the King is dead, from the center or from whoever is holding it (the holder may block).
- **Forged Will:** if you die holding the Crown and your own Forged Will, you keep your hand, Crown included. If another player plays Forged Will when you die, they take your hand, Crown included.
- **If nobody takes the hand with Forged Will, your killer takes the Crown.** If there is no killer, it returns to the center.
- The Crown cannot be discarded (not by Strategize, Plague, Frenzy or the end-of-turn discard). If it puts you over your hand limit, discard other cards instead.
- The Crown **can be given away**: trade it to an ally, hand it over with Forced Favor, or pay a Tax with it. It counts toward your hand limit like any card.
- Whoever holds the Crown can kill the Knight.
- Once the role deck is empty, the Crown holder can **play the Crown on their turn to win**.
- **If the King has not been killed when the role deck runs out, the King wins immediately.** No Crown needed.

## Death
When you die, discard your role card face up and discard your whole hand (including harm cards; the Crown goes to your killer instead, see The Crown). Then draw a new role from the role deck. If the role deck is empty, you are out of the game. Your new role is secret, you start with no cards, and all of your alliances end. If you die during your own turn, your turn skips straight to the end-of-turn draw.

## Ending the game
- The role deck runs out and the King was never killed: **the King wins.**
- The role deck is empty and the Crown holder plays the Crown on their turn: **the Crown holder wins.**
- Everyone but one player is out: **that player wins.**

## Stealing and swapping
Any card you gain during your turn can be played that same turn.

# Cards

## Roles (8)
Reveal your role to use its ability. Active abilities can be used once per turn. Static abilities are always on once revealed.
- **Assassin** (active): After your turn ends, attack a player.
- **King** (static): If the King is never killed before the role deck runs out, you win.
- **Rebel** (active): Draw up to a full hand at the end of this turn.
- **Knight** (static): Cannot be killed by anyone but the King or the Crown holder (Poison Cup still kills). This works even while hidden: if a correct guess would kill you, you are revealed and survive.
- **Spymaster** (active): Look at another player's hand or role card.
- **Fraud** (active): Copy the ability of any revealed role until the start of your next turn.
- **Jester** (active): At the start of your turn, if you are already revealed, choose whether to enter **Reverse Form** for that whole turn. In Reverse Form:
  - Everything you draw comes from the top of the discard pile, and Foresight looks at the discard pile. If it is empty, you draw nothing.
  - Every card you play or discard goes face down on top of the action deck. Cards other players use still go to the discard pile.
  - Taking the Poison Cup from the discard pile counts as drawing it, so it does not kill you.
  - It ends with your turn, or when you die. A Fraud who copies the Jester enters Reverse Form for the rest of that turn.
- **Diplomat** (active + static): Once during your turn, offer an alliance or end one of your alliances without a card (a forced alliance can still only be ended by the player who forced it). The Diplomat and all of their allies get +1 hand limit.

## Harm cards (5)
Harm cards cannot be blocked and cannot be discarded in the discard step. They are shuffled into the action deck from the start, so you can be dealt or draw one at any time.
- **Poison Cup:** If you receive this card any way other than drawing it, you die. A Jester in Reverse Form draws from the discard pile, so that is safe too. Whoever held it last is your killer, even if you stole it from them. It cannot be blocked and it kills the Knight.
- **Stagger:** You cannot play attack or defense cards without revealing your role. Once your role is revealed you may discard Stagger freely.
- **Load:** You can hold no more than two other cards (hand limit 3).
- **Plague:** (Must be played during your turn.) Either discard your entire hand, or reveal your role and give Plague to another player. If your role is already revealed, just discard Plague.
- **Frenzy:** (Must be played during your turn.) Discard all your defense and harm cards (Frenzy included), then play every attack and skill card in your hand. Cards with no legal play are discarded.

**The action deck has 34 cards** in Classic: 6 attack, 18 skill, 5 defense and 5 harm. In Black Market it has 32 (the alliance cards come out, Stiff Arm and Mistrust go in). It is the same size at every table.

## Attack cards (6)
- **Strike (x2):** Attack another player.
- **Poison Blade:** Pair with one attack card. That attack kills without a guess. It can still be blocked, and it cannot kill the Knight.
- **Alliance Attack:** Attack a player and each of their allies (one attack each).
- **Ravage:** Reveal your role, then make 3 attacks. You may spread them across several players. A Deflect takes the card but does not stop the attacks that are left.
- **War Horn:** Attack a player. Afterward, in turn order, every other player may play 1 attack card out of turn against that same player.
  - Every hit lands on that player: all 3 attacks of a Ravage, and an Alliance Attack does not spread to their allies. Poison Blade can be added to your own attack, but not to theirs.
  - As soon as the target dies, everything stops: no attacks are left over and nobody else can join.
  - Blocking your attack does not stop the others from joining. A Stiff Arm, or a Counterattack that kills you, does.
  - Allies of the target cannot join.

## Skill cards (18)
- **Misdirect (x2):** Two players swap hands, or you swap hands with another player.
- **Banish:** Another player skips their next turn (including their draw).
- **Expose:** Learn another player's role. Choose when you play it: reveal the role to everyone, or see it privately. Seen privately, it stays hidden from the rest of the table.
- **Spy:** Look at another player's hand. Choose when you play it: show the hand to everyone, or see it privately.
- **Foresight:** Look at the top 5 cards of the action deck. Take 1 into your hand and put the rest back on top in the same order. This counts as drawing it, so taking the Poison Cup is safe.
- **Forged Will:** When another player dies, play this to take their hand. If you die holding this card, you keep your hand (Forged Will is used up).
- **Strategize:** Discard your hand and draw up to a full hand.
- **Pact:** Offer an alliance to another player, or end one of your alliances.
- **Forced Favor:** Give a player two cards from your hand and force them into an alliance only you can end. Or end one of your alliances.
- **Trust Alliance:** Offer an alliance. If accepted, you show each other your roles. Or end one of your alliances.
- **Usurp:** Steal the Crown (only once the King is dead), or draw two cards.
- **Steal (x2):** Name a card and ask a player for it. If they have it, they must give it to you. If not, take a random card from their hand. Cannot be blocked.
- **Shatter:** Another player discards all their defense cards. Cannot be blocked.
- **Tax:** Every other player must give you a card of their choice, all at the same time. Each of them may block, which only spares the player who blocked. A Stiff Arm, or a Counterattack that kills you, ends the Tax before anyone pays. Any card will do, the Crown and harm cards included, so a Poison Cup kills you and whoever paid with it is your killer. Allies pay too. Players with no cards pay nothing.
- **Grand Plan:** Draw five cards from the action deck. You can play them this turn, but at the end of it you must discard down to 3 cards **before** your end-of-turn draw. Harm cards and the Crown count toward the 3 but still cannot be discarded.
- **Purity:** Play it to discard it and draw two cards. While it is in your hand you are unaffected by harm cards (Poison Cup cannot kill you, Load and Stagger do nothing, Plague and Frenzy are not forced) and you may discard harm cards.

## Defense cards (5)
Play when a card or ability is aimed at you, before it takes effect.
- **Guard (x2):** Block it.
- **Dodge:** Block it, and everything else that player aims at you until their turn ends.
- **Counterattack:** Block it, then attack that player.
- **Deflect:** Block it, and take the card they used against you.

## Black Market mode
This is the mode every new room starts in. The host can switch between **Black Market** and Classic in the lobby before the game starts. Everything above applies, with these changes:
- **No alliances.** Pact, Forced Favor, Trust Alliance and Alliance Attack are taken out of the deck. You draw 1 card at the end of your turn.
- **Gifts.** At any time during your turn you can give one or more cards to any other player. Harm cards cannot be given (the Crown can). The receiver sees only how many cards are offered and may **reject** the gift, which sends the cards back. Only once they accept do they see the cards.
- **Over the limit.** If an accepted gift puts the receiver over their hand limit, they discard down right away (harm cards and the Crown still cannot be discarded). The revealed Diplomat is the exception.
- **Diplomat** changes: no active ability. While revealed, whenever you accept a gift you draw one more card from the action deck, and you only discard down to your hand limit at the end of your own turn.

New cards (Black Market only):
- **Stiff Arm** (defense): Block a player's card and end their turn. If you Stiff Arm something played outside its owner's turn (a Counterattack, the Assassin), it is simply blocked.
- **Mistrust** (harm): While you hold it you cannot give cards or be given cards. Steal, Tax, Misdirect, Forged Will and Deflect still work. Purity cancels it.

## Table rulings
- Allies cannot target each other with harmful cards or abilities. Alliance Attack skips your own allies.
- Harm cards cannot be traded between allies. The Crown can.
- Hands, private Spy and Expose results, Tax payments, Foresight and Steal's random card are private to the players involved. Everyone sees that the action happened.
- When anyone dies, every player is given the chance to play Forged Will, so a pause never gives away who holds it.
- If a hidden King kills a Knight, the King is revealed as proof.
`;
