/* Exact counting + log-optimal (Kelly) portfolio engine for The Intuition Game. $0 LLM.
   Rules modelled (agent-docs §1): exact 10x, colour 2x, shape 2x, wild 5x (10x when dealer called wild),
   wd/ad 1x. A wild card beats every non-wild prediction (wd and ad both lose on a wild — see EDGE CASES).
   Dealer: exact 10x, same colour 2x, same shape 2x, any wild 5x (10x if dealer called wild). */
import type { Card, GameState } from "./types.js";
export const COLORS = ["blue", "green", "yellow", "red"] as const;
export const SHAPES = ["lion", "man", "ox", "eagle"] as const;
export const MIN_BET = 5;
export interface Outcome { key: string; color?: string; shape?: string; wild: boolean; p: number }

export function counts(history: Card[]) {
  const left: Record<string, number> = {};
  for (const c of COLORS) for (const s of SHAPES) left[c + ":" + s] = 1;
  left.W = 3;
  for (const c of history) { const k = c.wild ? "W" : c.color + ":" + c.shape; if ((left[k] ?? 0) <= 0) throw new Error("impossible history card " + k); left[k] -= 1; }
  return left;
}
export function outcomes(history: Card[]): Outcome[] {
  const left = counts(history);
  const n = Object.values(left).reduce((a, b) => a + b, 0);
  const out: Outcome[] = [];
  if (n === 0) return out;
  for (const [k, v] of Object.entries(left)) if (v > 0) {
    if (k === "W") out.push({ key: k, wild: true, p: v / n });
    else { const [color, shape] = k.split(":"); out.push({ key: k, color, shape, wild: false, p: v / n }); }
  }
  return out;
}
/** dealer's profit multiple (or -1) for its zone on an outcome */
export function dealerMult(zone: string, o: Outcome): number {
  if (o.wild) return zone === "wild" ? 10 : 5;
  if (zone === "wild") return -1;
  const [, c, s] = zone.split(":");
  if (c === o.color && s === o.shape) return 10;
  if (c === o.color || s === o.shape) return 2;
  return -1;
}
/** player's profit multiple (or -1) for a zone on an outcome, given the dealer's zone */
export function betMult(zone: string, o: Outcome, dealerZone: string | null): number {
  if (zone === "wild") return o.wild ? (dealerZone === "wild" ? 10 : 5) : -1;
  if (o.wild) return -1;
  if (zone.startsWith("x:")) { const [, c, s] = zone.split(":"); return c === o.color && s === o.shape ? 10 : -1; }
  if (zone.startsWith("c:")) return zone.slice(2) === o.color ? 2 : -1;
  if (zone.startsWith("s:")) return zone.slice(2) === o.shape ? 2 : -1;
  if (zone === "wd" || zone === "ad") {
    if (!dealerZone) return -1;
    const dm = dealerMult(dealerZone, o); const right = dm > 0;
    return (zone === "wd") === right ? 1 : -1;
  }
  throw new Error("unknown zone " + zone);
}
export function bettingZones(history: Card[], dealerZone: string | null) {
  const left = counts(history); const z: string[] = [];
  for (const c of COLORS) for (const s of SHAPES) if (left[c + ":" + s] > 0) z.push("x:" + c + ":" + s);
  for (const c of COLORS) z.push("c:" + c);
  for (const s of SHAPES) z.push("s:" + s);
  if (left.W > 0) z.push("wild");
  if (dealerZone) z.push("wd", "ad");
  return z;
}
/** exact p (win prob), b (net multiple) and EV per token for every zone */
export function priceZones(history: Card[], dealerZone: string | null) {
  const os = outcomes(history);
  return bettingZones(history, dealerZone).map((zone) => {
    let p = 0, b = 0;
    for (const o of os) { const m = betMult(zone, o, dealerZone); if (m > 0) { p += o.p; b = m; } }
    return { zone, p, b, ev: p * b - (1 - p) };
  }).sort((a, b) => b.ev - a.ev);
}

/** log-optimal portfolio over overlapping zones (Cover's multiplicative update). Returns fractions of wealth per zone. */
export function kellyPortfolio(os: Outcome[], zones: string[], dealerZone: string | null, iters = 400) {
  const R = zones.map((z) => os.map((o) => { const m = betMult(z, o, dealerZone); return m > 0 ? m + 1 : 0; }));
  const A = zones.length + 1; // last = cash
  const f = new Array(A).fill(1 / A);
  const W = new Array(os.length).fill(0);
  for (let it = 0; it < iters; it++) {
    for (let o = 0; o < os.length; o++) { let w = f[A - 1]; for (let j = 0; j < zones.length; j++) w += f[j] * R[j][o]; W[o] = w; }
    for (let j = 0; j < A; j++) { let g = 0; for (let o = 0; o < os.length; o++) g += os[o].p * (j === A - 1 ? 1 : R[j][o]) / W[o]; f[j] *= g; }
    const s = f.reduce((a, b) => a + b, 0); for (let j = 0; j < A; j++) f[j] /= s;
  }
  return { fractions: Object.fromEntries(zones.map((z, j) => [z, f[j]])), cash: f[A - 1] };
}
/** expected log growth and EV of a concrete set of bets */
export function evaluate(os: Outcome[], tokens: number, bets: { zone: string; amount: number }[], dealerZone: string | null) {
  let elog = 0, ev = 0;
  for (const o of os) {
    let d = 0; for (const b of bets) d += b.amount * betMult(b.zone, o, dealerZone);
    ev += o.p * d; const w = tokens + d; elog += o.p * (w > 0 ? Math.log(w / tokens) : -1e9);
  }
  return { elog, ev };
}

export interface Params { kelly: number; iters?: number }
export const DEFAULT_PARAMS: Params = { kelly: 1 };

/** betting phase: our bets for the round */
export function chooseBets(g: GameState, P: Params = DEFAULT_PARAMS, gm?: Gamble): { zone: string; amount: number }[] {
  const kb = kellyBets(g, P);
  return gm ? applyGamble(g, kb, gm) : kb;
}

function kellyBets(g: GameState, P: Params): { zone: string; amount: number }[] {
  const tokens = g.players[g.you!].tokens;
  if (tokens < MIN_BET) return [];
  const os = outcomes(g.history);
  if (!os.length) return [];
  const dz = g.dealerBet?.zone ?? null;
  const zones = bettingZones(g.history, dz);
  const { fractions } = kellyPortfolio(os, zones, dz, P.iters ?? 400);
  const certain = os.length === 1;
  const lam = certain ? 1 : P.kelly;
  let bets = Object.entries(fractions).map(([zone, f]) => ({ zone, amount: Math.floor(lam * f * tokens) })).filter((b) => b.amount >= MIN_BET);
  // rounding can push the total over the stack: trim the largest
  let total = bets.reduce((a, b) => a + b.amount, 0);
  while (total > tokens && bets.length) { bets.sort((a, b) => b.amount - a.amount); bets[0].amount -= total - tokens; total = tokens; bets = bets.filter((b) => b.amount >= MIN_BET); total = bets.reduce((a, b) => a + b.amount, 0); }
  // survival guard: rounding may drop a covering bet; never leave an outcome that wipes the stack
  const floor = Math.max(2 * MIN_BET, 0.02 * tokens);
  const worst = (bs: { zone: string; amount: number }[]) => Math.min(...os.map((o) => tokens + bs.reduce((d, b) => d + b.amount * betMult(b.zone, o, dz), 0)));
  for (let k = 0; k < 8 && bets.length && worst(bets) < floor; k++) bets = bets.map((b) => ({ ...b, amount: Math.floor(b.amount / 2) })).filter((b) => b.amount >= MIN_BET);
  // only keep a set that is strictly +EV and +log-growth
  const e = evaluate(os, tokens, bets, dz);
  if (!(e.ev > 0 && e.elog > 0)) {
    // fall back to the single best +EV zone at Kelly size if one exists
    const best = priceZones(g.history, dz)[0];
    if (!best || best.ev <= 0) return [];
    const f = (best.p * best.b - (1 - best.p)) / best.b;
    const amount = Math.min(best.p >= 1 ? tokens : Math.floor(0.98 * tokens), Math.floor(lam * f * tokens));
    return amount >= MIN_BET ? [{ zone: best.zone, amount }] : [];
  }
  return bets.sort((a, b) => b.amount - a.amount);
}

/** Sealed-deal head-to-head: both agents play the same 19 cards and only "my final stack > theirs" counts,
    not the size of the stack. Many top agents play the same exact-count Kelly we do and beat it by dropping
    one or two cards from their late all-in cover (if the dropped card misses, they finish ~10-25% above a
    plain Kelly bettor; replays Dec 30: SkylightEdge, DeepCount, Natsuki, Blackstag, BritisEmpire).
    The answer is a fair gamble once per match (Bell & Cover 1980): in the first all-in round with
    minLeft..maxLeft cards left, leave a random set of cards (total probability ~share) uncovered and spread the
    whole stack over the rest in proportion to their odds. The expected stack is unchanged; with probability
    1-share we finish 1/(1-share) times above a plain Kelly line, otherwise we lose that match. */
export interface Gamble { rand: () => number; share: number; minLeft: number; maxLeft: number; rounds?: number; used?: number; notes?: string[]; keep?: number }
/** Backtest on our 285 real ladder replays (sim/backtest.ts, sim/sweep.ts, Dec 30): dropping exactly one card
    (share 0) in the first all-in round with 4..7 cards left lifted the win rate against opponents in the top 30%
    of chip standings from 0.33 to 0.67 (and from 0.64 to 0.68 for the 70-90th percentile); against weaker
    agents plain Kelly is better (0.76 vs 0.70), so the runner only gambles against strong opponents. */
/*  Re-checked Jan 2 on 104 live matches vs strong opponents (sim/recent.ts): plain 0.42, this config 0.58;
    windows 4-5/5-6/6-7/3-5, two drops, dropping ~30%, and keep 0.15-0.5 all 0.50-0.61 (within noise), so unchanged. */
export const DEFAULT_GAMBLE = { share: 0, minLeft: 4, maxLeft: 7, rounds: 1 };
export function applyGamble(g: GameState, bets: { zone: string; amount: number }[], gm: Gamble): { zone: string; amount: number }[] {
  if ((gm.used ?? 0) >= (gm.rounds ?? 1) || g.dealerSeat === g.you) return bets;
  if (g.deckLeft < gm.minLeft || g.deckLeft > gm.maxLeft) return bets;
  const tokens = g.players[g.you!].tokens;
  const os = outcomes(g.history);
  if (os.length < 3 || tokens < 3 * MIN_BET) return bets;
  const total = bets.reduce((a, b) => a + b.amount, 0);
  if (total < 0.95 * tokens) return bets;                                   // Kelly is not all-in yet
  if (!bets.every((b) => b.zone === "wild" || b.zone.startsWith("x:"))) return bets; // only a pure card cover
  const dz = g.dealerBet?.zone ?? null;
  if (!os.every((o) => bets.some((b) => betMult(b.zone, o, dz) > 0))) return bets;   // every card must be covered
  const order = [...os];
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(gm.rand() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  const drop = new Set<string>(); let q = 0;
  // drop cards until their total probability is nearest to share (always at least one), keep at least two covered
  for (const o of order) if ((drop.size === 0 || q + o.p / 2 <= gm.share + 1e-9) && drop.size < os.length - 2) { drop.add(o.key); q += o.p; }
  if (!drop.size) return bets;
  // keep: fraction of its fair share left on each dropped card (0 = uncovered; >0 softens the bust)
  const k = Math.max(0, Math.min(1, gm.keep ?? 0));
  const Z = 1 - q + k * q;
  const zoneOf = (o: Outcome) => (o.wild ? "wild" : "x:" + o.color + ":" + o.shape);
  const out = os.map((o) => ({ zone: zoneOf(o), amount: Math.floor((tokens * o.p * (drop.has(o.key) ? k : 1)) / Z) })).filter((b) => b.amount > 0);
  const used = out.reduce((a, b) => a + b.amount, 0);
  out.sort((a, b) => b.amount - a.amount);
  if (out.length) out[0].amount += tokens - used;
  if (out.some((b) => b.amount < MIN_BET)) return bets;
  gm.used = (gm.used ?? 0) + 1;
  (gm.notes ??= []).push("gamble at " + g.deckLeft + " left: " + (k > 0 ? "underweighted x" + k + " " : "dropped ") + [...drop].join(",") + " (p=" + q.toFixed(3) + ")");
  return out;
}

/** dealer phase: the single mandatory prediction maximising expected log stack */
export function chooseDealer(g: GameState, P: Params = DEFAULT_PARAMS): { zone: string; amount: number } {
  const tokens = g.players[g.you!].tokens;
  const os = outcomes(g.history);
  const cands = ["wild"]; for (const c of COLORS) for (const s of SHAPES) cands.push("x:" + c + ":" + s);
  const minA = Math.min(MIN_BET, tokens);
  let best = { zone: "wild", amount: minA, score: -Infinity, ev: 0 };
  for (const zone of cands) {
    let pEv = 0; for (const o of os) pEv += o.p * dealerMult(zone, o);
    // E log is concave in the stake: ternary search on fraction t in [min, 1]
    const score = (a: number) => { let s = 0; for (const o of os) { const w = tokens + a * dealerMult(zone, o); s += o.p * (w > 0 ? Math.log(w) : -1e9); } return s; };
    let lo = minA, hi = tokens;
    for (let i = 0; i < 60 && hi - lo > 0.5; i++) { const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3; if (score(m1) < score(m2)) lo = m1; else hi = m2; }
    let a = Math.floor((lo + hi) / 2);
    const certain = os.length === 1;
    a = Math.max(minA, Math.min(tokens, Math.floor(certain ? a : minA + (a - minA) * P.kelly)));
    if (score(tokens) >= score(a)) a = tokens;
    const sc = score(a);
    if (sc > best.score + 1e-12 || (Math.abs(sc - best.score) <= 1e-12 && pEv > best.ev)) best = { zone, amount: a, score: sc, ev: pEv };
  }
  return { zone: best.zone, amount: best.amount };
}
