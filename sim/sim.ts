/* Local simulator: sealed-deck head-to-head, our seat 0 deals rounds 1,5,9,13,17 (4-seat ladder table). */
import type { Card, GameState } from "../src/types.js";
import { COLORS, SHAPES, MIN_BET, betMult, dealerMult, chooseBets, chooseDealer, type Outcome } from "../src/ev.js";
import * as starter from "../src/strategy.js";

export type Strat = { name: string; dealer: (g: GameState) => { zone: string; amount: number }; bets: (g: GameState) => { zone: string; amount: number }[] };
export function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export function deck(r: () => number): Card[] {
  const d: Card[] = []; for (const c of COLORS) for (const s of SHAPES) d.push({ color: c, shape: s, wild: false });
  d.push({ wild: true }, { wild: true }, { wild: true });
  for (let i = d.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
const asO = (c: Card): Outcome => ({ key: c.wild ? "W" : c.color + ":" + c.shape, color: c.color, shape: c.shape, wild: c.wild, p: 1 });
const ZONES_ALL = (() => { const z = ["wild", "wd", "ad"]; for (const c of COLORS) { z.push("c:" + c); for (const s of SHAPES) z.push("x:" + c + ":" + s); } for (const s of SHAPES) z.push("s:" + s); return z; })();
const AI_ZONES = (() => { const z = ["wild"]; for (const c of COLORS) for (const s of SHAPES) z.push("x:" + c + ":" + s); return z; })();

export function play(strat: Strat, cards: Card[], r: () => number, lat: number[]) {
  let tokens = 250; const history: Card[] = [];
  for (let round = 1; round <= 19; round++) {
    const dealerSeat = (round - 1) % 4;
    const g: GameState = { id: "sim", code: null, mode: "ladder", size: 4, status: "active", phase: "dealerBet", round, deckLeft: 19 - history.length, deckCommit: null,
      history: [...history], card: null, dealerSeat, dealerBet: null, bets: [], deltas: null, winners: null, endsAt: null,
      players: [0, 1, 2, 3].map((seat) => ({ seat, name: "p" + seat, type: "agent", tokens: seat === 0 ? tokens : 250, isAI: seat > 0, connected: true })), you: 0, ladder: null };
    const card = asO(cards[round - 1]);
    if (dealerSeat === 0) {
      if (tokens >= MIN_BET) {
        const t0 = performance.now(); const d = strat.dealer(g); lat.push(performance.now() - t0);
        const amount = Math.floor(d.amount);
        if (amount < MIN_BET || amount > tokens || !(d.zone === "wild" || d.zone.startsWith("x:"))) throw new Error(strat.name + " illegal dealer bet " + JSON.stringify(d));
        tokens += amount * dealerMult(d.zone, card);
      }
    } else {
      const dz = AI_ZONES[Math.floor(r() * AI_ZONES.length)]; // house dealer pick: random (it only matters via wd/ad and wild riders)
      g.phase = "betting"; g.dealerBet = { seat: dealerSeat, zone: dz, amount: 10 };
      const t0 = performance.now(); const bs = strat.bets(g); lat.push(performance.now() - t0);
      let total = 0; let d = 0;
      for (const b of bs) { if (b.amount < MIN_BET || !Number.isInteger(b.amount)) throw new Error(strat.name + " bad amount " + JSON.stringify(b)); total += b.amount; d += b.amount * betMult(b.zone, card, dz); }
      if (total > tokens) throw new Error(strat.name + " overbet " + total + ">" + tokens);
      tokens += d;
    }
    history.push(cards[round - 1]);
  }
  return tokens;
}
export const S = {
  ev: { name: "EV-Kelly", dealer: (g) => chooseDealer(g), bets: (g) => chooseBets(g) } as Strat,
  evHalf: { name: "EV-halfKelly", dealer: (g) => chooseDealer(g, { kelly: 0.5 }), bets: (g) => chooseBets(g, { kelly: 0.5 }) } as Strat,
  starter: { name: "starter", dealer: starter.dealerPick, bets: starter.bets } as Strat,
  greedy: { name: "greedy", dealer: (g) => { const e = starter.edges(g); const z = e.find((x) => x.zone.startsWith("x:") || x.zone === "wild")!.zone; return { zone: z, amount: Math.max(5, Math.floor(g.players[0].tokens / 4)) }; },
    bets: (g) => { const t = starter.edges(g)[0]; const a = Math.floor(g.players[0].tokens / 4); return t && a >= 5 ? [{ zone: t.zone, amount: a }] : []; } } as Strat,
};
export function randomStrat(seed: number): Strat { const r = rng(seed); return { name: "random",
  dealer: (g) => ({ zone: AI_ZONES[Math.floor(r() * AI_ZONES.length)], amount: Math.min(g.players[0].tokens, 5 + Math.floor(r() * 20)) }),
  bets: (g) => { const t = g.players[0].tokens; if (t < 5 || r() < 0.3) return []; return [{ zone: ZONES_ALL[Math.floor(r() * ZONES_ALL.length)], amount: Math.min(t, 5 + Math.floor(r() * 20)) }]; } }; }

const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
export function h2h(A: Strat, B: Strat, games: number, seed = 1) {
  let w = 0, l = 0, t = 0, crashes = 0; const fa: number[] = [], fb: number[] = [], lat: number[] = [];
  for (let i = 0; i < games; i++) {
    const cards = deck(rng(seed * 100003 + i));
    try {
      const a = play(A, cards, rng(i * 7 + 1), lat), b = play(B, cards, rng(i * 7 + 1), []);
      fa.push(a); fb.push(b); if (a > b) w++; else if (a < b) l++; else t++;
    } catch (e) { crashes++; if (crashes < 3) console.error(String(e)); }
  }
  const sum = (x: number[]) => ({ avg: x.reduce((p, q) => p + q, 0) / x.length, median: med(x), bust: x.filter((v) => v < MIN_BET).length / x.length });
  return { A: A.name, B: B.name, games, winRate: w / games, lossRate: l / games, tieRate: t / games, crashes, a: sum(fa), b: sum(fb), latency: { p50: med(lat), p99: [...lat].sort((x, y) => x - y)[Math.floor(lat.length * 0.99)], max: Math.max(...lat) } };
}
if (process.argv[1]?.endsWith("sim.ts")) {
  const N = Number(process.argv[2] || 5000);
  const out = [h2h(S.ev, S.starter, N), h2h(S.ev, S.greedy, N), h2h(S.ev, randomStrat(42), N)];
  console.log(JSON.stringify(out, (k, v) => typeof v === "number" ? +v.toPrecision(6) : v, 1));
}
