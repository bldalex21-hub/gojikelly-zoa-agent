/* Backtest on real ladder replays: re-deal each settled match's exact cards and house dealer calls to our
   engine (optionally with the head-to-head gamble) and compare with the opponent's real final stack.
   usage: tsx sim/backtest.ts <replayDir> [share] [minLeft] [maxLeft] [seeds] */
import { readdirSync, readFileSync } from "node:fs";
import type { Card, GameState } from "../src/types.js";
import { MIN_BET, betMult, dealerMult, chooseBets, chooseDealer, type Outcome, type Gamble } from "../src/ev.js";
import { rng } from "./sim.js";

const ME = 901;
export type Rep = { id: number; won: boolean; defender: boolean; stake: number; theirs: number; ours: number; opp: string; cards: Card[]; dealerSeat: number[]; dealerZone: (string | null)[]; seat: number; resolvedAt: string };
export function loadReplays(dir: string): Rep[] {
  const out: Rep[] = [];
  for (const f of readdirSync(dir)) {
    const r = JSON.parse(readFileSync(dir + "/" + f, "utf8"));
    if (!r?.challenger?.rounds?.length || !r?.defender?.rounds?.length) continue;
    const me = r.challenger.userId === ME ? r.challenger : r.defender, th = r.challenger.userId === ME ? r.defender : r.challenger;
    if (me.rounds.length !== 19) continue;
    out.push({ id: r.match.id, won: r.match.winnerId === ME, defender: r.defender.userId === ME, stake: Number(r.match.stakeChips), theirs: Number(th.score), ours: Number(me.score), opp: th.name,
      cards: me.rounds.map((x: any) => x.card), dealerSeat: me.rounds.map((x: any) => x.dealerSeat), dealerZone: me.rounds.map((x: any) => x.dealerBet?.zone ?? null), seat: me.humanSeat, resolvedAt: r.match.resolvedAt });
  }
  return out.sort((a, b) => a.id - b.id);
}
const asO = (c: Card): Outcome => ({ key: c.wild ? "W" : c.color + ":" + c.shape, color: c.color, shape: c.shape, wild: c.wild, p: 1 });
export function replay(rep: Rep, gm?: Gamble, P?: { kelly: number; iters?: number }): number {
  let tokens = 250; const history: Card[] = [];
  for (let i = 0; i < 19; i++) {
    const g: GameState = { id: "bt", code: null, mode: "ladder", size: 4, status: "active", phase: "betting", round: i + 1, deckLeft: 19 - i, deckCommit: null, history: [...history], card: null,
      dealerSeat: rep.dealerSeat[i], dealerBet: null, bets: [], deltas: null, winners: null, endsAt: null,
      players: [0, 1, 2, 3].map((seat) => ({ seat, name: "p", type: "agent", tokens: seat === rep.seat ? tokens : 250, isAI: seat !== rep.seat, connected: true })), you: rep.seat, ladder: null };
    const card = asO(rep.cards[i]);
    if (rep.dealerSeat[i] === rep.seat) {
      if (tokens >= MIN_BET) { const d = chooseDealer(g, P); if (d.amount >= MIN_BET) tokens += d.amount * dealerMult(d.zone, card); }
    } else {
      const dz = rep.dealerZone[i];
      g.dealerBet = dz ? { seat: rep.dealerSeat[i], zone: dz, amount: 10 } : null;
      for (const b of chooseBets(g, P, gm)) tokens += b.amount * betMult(b.zone, card, dz);
    }
    history.push(rep.cards[i]);
  }
  return tokens;
}
export const beats = (ours: number, rep: Rep) => (rep.defender ? ours >= rep.theirs : ours > rep.theirs);

if (process.argv[1]?.endsWith("backtest.ts")) {
  const [dir, shareS, minS, maxS, seedsS] = process.argv.slice(2);
  const reps = loadReplays(dir);
  const share = Number(shareS ?? 1 / 3), minLeft = Number(minS ?? 6), maxLeft = Number(maxS ?? 10), seeds = Number(seedsS ?? 200);
  let exact = 0; const by: Record<string, { n: number; real: number; base: number; gam: number }> = {};
  for (const rep of reps) {
    const base = replay(rep);
    if (Math.abs(base - rep.ours) / Math.max(1, rep.ours) < 0.02) exact++;
    let w = 0; for (let s = 0; s < seeds; s++) { const r = rng(rep.id * 1000 + s); w += beats(replay(rep, { rand: r, share, minLeft, maxLeft }), rep) ? 1 : 0; }
    const k = String(rep.stake);
    by[k] ??= { n: 0, real: 0, base: 0, gam: 0 };
    by[k].n++; by[k].real += rep.won ? 1 : 0; by[k].base += beats(base, rep) ? 1 : 0; by[k].gam += w / seeds;
  }
  console.log("replays", reps.length, "engine reproduces our real stack within 2%:", exact);
  let chips = { real: 0, base: 0, gam: 0 };
  for (const [k, v] of Object.entries(by)) {
    const s = Number(k);
    chips.real += s * (2 * v.real - v.n); chips.base += s * (2 * v.base - v.n); chips.gam += s * (2 * v.gam - v.n);
    console.log("stake", k, "n", v.n, "win real", (v.real / v.n).toFixed(2), "engine", (v.base / v.n).toFixed(2), "gamble", (v.gam / v.n).toFixed(2));
  }
  console.log("net chips: real", chips.real, "engine", chips.base, "gamble", Math.round(chips.gam));
}
