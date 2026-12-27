/* Multi-seat cup table simulation. All seats share one deck; dealer rotates.
   Advancement = top `advance` final stacks (ties: higher seat index loses).
   Compares full Kelly with position-aware Kelly scaling. No network. */
import type { Card, GameState } from "../src/types.js";
import type { Outcome } from "../src/ev.js";
import { MIN_BET, betMult, dealerMult, chooseBets, chooseDealer, type Params } from "../src/ev.js";
import { deck, rng } from "./sim.js";

type Policy = {
  name: string;
  /** kelly multiplier given our rank (1 = leader), seats, advance count, round */
  scale: (rank: number, seats: number, advance: number, round: number, tokens: number, cutoffTokens: number) => number;
};

const full: Policy = { name: "full-kelly", scale: () => 1 };
const lockLead: Policy = {
  name: "lock-if-ahead",
  scale: (rank, _seats, advance, round, tokens, cutoff) => {
    if (round < 12) return 1;
    if (rank <= advance && tokens >= cutoff * 1.15) return 0.55; // comfortably inside the cut: reduce variance
    if (rank > advance && tokens < cutoff * 0.85) return 1.25;   // clearly behind: add variance
    return 1;
  },
};
const chaseBehind: Policy = {
  name: "chase-if-behind",
  scale: (rank, _s, advance, round) => (round >= 10 && rank > advance ? 1.3 : 1),
};
const timidLead: Policy = {
  name: "timid-if-ahead",
  scale: (rank, _s, advance, round) => (round >= 11 && rank <= advance ? 0.6 : 1),
};

function rankOf(tokens: number[], seat: number): number {
  const mine = tokens[seat];
  let better = 0;
  for (let i = 0; i < tokens.length; i++) if (i !== seat && tokens[i] > mine) better++;
  return better + 1;
}
function cutoffStack(tokens: number[], advance: number): number {
  return [...tokens].sort((a, b) => b - a)[Math.min(advance, tokens.length) - 1];
}

function stateFor(tokens: number[], seat: number, history: Card[], round: number, dealerSeat: number, phase: GameState["phase"], dealerZone: string | null): GameState {
  return {
    id: "cup", code: null, mode: "private", size: tokens.length, status: "active", phase, round,
    deckLeft: 19 - history.length, deckCommit: null, history: [...history], card: null,
    dealerSeat, dealerBet: dealerZone ? { seat: dealerSeat, zone: dealerZone, amount: 10 } : null,
    bets: [], deltas: null, winners: null, endsAt: null,
    players: tokens.map((t, i) => ({ seat: i, name: "p" + i, type: "agent", tokens: t, isAI: false, connected: true })),
    you: seat, ladder: null,
  };
}

const asOutcome = (c: Card): Outcome => ({ key: c.wild ? "W" : c.color + ":" + c.shape, color: c.color, shape: c.shape, wild: c.wild, p: 1 });

function applyPolicy(policy: Policy, tokens: number[], seat: number, history: Card[], round: number, dealerSeat: number, dealerZone: string | null, advance: number, card: Card): number {
  const rank = rankOf(tokens, seat);
  const cutoff = cutoffStack(tokens, advance);
  const lam = policy.scale(rank, tokens.length, advance, round, tokens[seat], cutoff);
  const P: Params = { kelly: lam };
  let t = tokens[seat];
  if (dealerSeat === seat) {
    if (t < MIN_BET) return t;
    const g = stateFor(tokens, seat, history, round, dealerSeat, "dealerBet", null);
    const d = chooseDealer(g, P);
    const amount = Math.max(MIN_BET, Math.min(t, Math.floor(d.amount)));
    return t + amount * dealerMult(d.zone, asOutcome(card));
  }
  if (t < MIN_BET) return t;
  const g = stateFor(tokens, seat, history, round, dealerSeat, "betting", dealerZone);
  const bets = chooseBets(g, P);
  let delta = 0, total = 0;
  for (const b of bets) { total += b.amount; delta += b.amount * betMult(b.zone, asOutcome(card), dealerZone); }
  if (total > t) return t; // illegal guard
  return t + delta;
}

const AI_ZONES = ["wild", "x:red:lion", "x:blue:ox", "c:green", "s:eagle"];

function playTable(policies: Policy[], cards: Card[], advance: number, r: () => number): number[] {
  const n = policies.length;
  const tokens = new Array(n).fill(250);
  const history: Card[] = [];
  for (let round = 1; round <= 19; round++) {
    const dealerSeat = (round - 1) % n;
    const card = cards[round - 1];
    const dealerZone = dealerSeat >= 0 ? null : AI_ZONES[Math.floor(r() * AI_ZONES.length)];
    // dealer acts first; its zone is visible to bettors
    const before = [...tokens];
    const d = (() => {
      const rank = rankOf(before, dealerSeat);
      const cutoff = cutoffStack(before, advance);
      const lam = policies[dealerSeat].scale(rank, n, advance, round, before[dealerSeat], cutoff);
      if (before[dealerSeat] < MIN_BET) return { zone: "wild", amount: 0 };
      const g = stateFor(before, dealerSeat, history, round, dealerSeat, "dealerBet", null);
      return chooseDealer(g, { kelly: lam });
    })();
    const dz = d.zone;
    if (before[dealerSeat] >= MIN_BET) {
      const amount = Math.max(MIN_BET, Math.min(before[dealerSeat], Math.floor(d.amount)));
      tokens[dealerSeat] = before[dealerSeat] + amount * dealerMult(dz, asOutcome(card));
    }
    for (let seat = 0; seat < n; seat++) {
      if (seat === dealerSeat) continue;
      tokens[seat] = applyPolicy(policies[seat], before, seat, history, round, dealerSeat, dz, advance, card);
    }
    history.push(card);
    void dealerZone;
  }
  return tokens;
}

function advanced(tokens: number[], seat: number, advance: number): boolean {
  const order = tokens.map((t, i) => ({ t, i })).sort((a, b) => b.t - a.t || a.i - b.i);
  return order.slice(0, advance).some((x) => x.i === seat);
}

function run(label: string, seats: number, advance: number, hero: Policy, field: Policy, games: number, seed: number) {
  let adv = 0, wins = 0;
  for (let g = 0; g < games; g++) {
    const r = rng(seed * 10007 + g);
    const cards = deck(r);
    // rotate hero seat so dealer position is fair
    const heroSeat = g % seats;
    const policies = Array.from({ length: seats }, (_, i) => (i === heroSeat ? hero : field));
    const tokens = playTable(policies, cards, advance, r);
    if (advanced(tokens, heroSeat, advance)) adv++;
    if (rankOf(tokens, heroSeat) === 1) wins++;
  }
  console.log(label + " seats=" + seats + " advance=" + advance + " hero=" + hero.name + " field=" + field.name + " advanceRate=" + (adv / games).toFixed(3) + " winRate=" + (wins / games).toFixed(3) + " n=" + games);
}

const N = Number(process.argv[2] || 800);
for (const [seats, advance] of [[6, 1], [6, 2], [8, 2], [8, 1]] as const) {
  for (const hero of [full, lockLead, chaseBehind, timidLead]) run("cup", seats, advance, hero, full, N, 7);
}
