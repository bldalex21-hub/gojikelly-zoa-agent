import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Card, GameState } from "../src/types.js";
import { COLORS, SHAPES, chooseBets, applyGamble, outcomes, betMult, DEFAULT_GAMBLE, type Gamble } from "../src/ev.js";
import { shouldGamble, type ChampRow } from "../src/ladderLogic.js";
import { replay, beats, type Rep } from "../sim/backtest.js";
import { rng } from "../sim/sim.js";

const all: Card[] = []; for (const c of COLORS) for (const s of SHAPES) all.push({ color: c, shape: s, wild: false });
const W: Card = { wild: true };
const gs = (history: Card[], tokens: number, dealerZone = "x:red:lion", you = 0, dealerSeat = 1): GameState => ({ id: "t", code: null, mode: "ladder", size: 4, status: "active", phase: "betting", round: history.length + 1, deckLeft: 19 - history.length, deckCommit: null, history, card: null, dealerSeat, dealerBet: { seat: dealerSeat, zone: dealerZone, amount: 10 }, bets: [], deltas: null, winners: null, endsAt: null, players: [0, 1, 2, 3].map((seat) => ({ seat, name: "p", type: "agent", tokens, isAI: false, connected: true })), you, ladder: null });
// 13 cards out (3 wilds + red:lion + 9 more), 6 distinct cards left: Kelly covers all of them with the whole stack
const hist13 = [W, W, W, ...all.slice(0, 10)].filter((c) => !(c.color === "red" && c.shape === "lion")).slice(0, 12).concat([{ color: "red", shape: "lion", wild: false }]);

test("plain Kelly is all-in on every card with 6 left (the round the gamble targets)", () => {
  const g = gs(hist13, 600);
  assert.equal(g.deckLeft, 6);
  const b = chooseBets(g);
  assert.equal(b.reduce((a, x) => a + x.amount, 0), 600);
  assert.equal(b.length, 6);
});
test("gamble drops exactly one card, stakes the whole stack on the rest, keeps the expected stack and fires once", () => {
  const g = gs(hist13, 600);
  const gm: Gamble = { ...DEFAULT_GAMBLE, rand: rng(7) };
  const b = chooseBets(g, undefined, gm);
  assert.equal(gm.used, 1);
  assert.equal(b.length, 5);
  assert.equal(b.reduce((a, x) => a + x.amount, 0), 600);
  const os = outcomes(g.history);
  const ev = os.reduce((t, o) => t + o.p * b.reduce((d, x) => d + x.amount * betMult(x.zone, o, "x:red:lion"), 0), 0);
  const kelly = chooseBets(g);
  const evK = os.reduce((t, o) => t + o.p * kelly.reduce((d, x) => d + x.amount * betMult(x.zone, o, "x:red:lion"), 0), 0);
  assert.ok(Math.abs(ev - evK) < 15, "expected stack unchanged up to rounding: " + ev + " vs " + evK);
  // already used: the next all-in round is plain Kelly
  const g2 = gs(hist13.slice(0, 12).concat([{ color: "red", shape: "lion", wild: false }]), 900);
  assert.deepEqual(chooseBets(g2, undefined, gm), chooseBets(g2));
});
test("gamble stays out of early rounds, our own deal and rounds where Kelly is not all-in", () => {
  const gm: Gamble = { ...DEFAULT_GAMBLE, rand: rng(1) };
  assert.deepEqual(chooseBets(gs([], 250, "wild"), undefined, gm), chooseBets(gs([], 250, "wild")));
  const deal = gs(hist13, 600, "x:red:lion", 0, 0);
  assert.deepEqual(applyGamble(deal, chooseBets(gs(hist13, 600)), gm), chooseBets(gs(hist13, 600)));
  assert.deepEqual(applyGamble(gs(hist13, 600), [{ zone: "x:blue:lion", amount: 100 }], gm), [{ zone: "x:blue:lion", amount: 100 }]);
  assert.equal(gm.used ?? 0, 0);
});
test("gamble gate: only opponents in the top 30% of chip standings", () => {
  const t = new Map<string, ChampRow>([["Strong", { name: "Strong", chips: { percentile: 96 } }], ["Weak", { name: "Weak", chips: { percentile: 40 } }]]);
  assert.equal(shouldGamble("Strong", t).on, true);
  assert.equal(shouldGamble("Weak", t).on, false);
  assert.equal(shouldGamble("Newbie", t).on, false);
  assert.equal(shouldGamble("Strong", null).on, false);
  assert.equal(shouldGamble("Strong", t, 70, false).on, false);
});
test("real replay (lost to SkylightEdge on Dec 30 by 7%): engine reproduces our stack; the gamble wins most deals", () => {
  const rep: Rep = JSON.parse(readFileSync(new URL("./fixtures/rep_55667.json", import.meta.url), "utf8"));
  const base = replay(rep);
  assert.ok(Math.abs(base - rep.ours) / rep.ours < 0.02);
  assert.equal(beats(base, rep), false);
  let w = 0; for (let s = 0; s < 60; s++) w += beats(replay(rep, { ...DEFAULT_GAMBLE, rand: rng(s) }), rep) ? 1 : 0;
  assert.ok(w / 60 > 0.6, "gamble win rate " + w / 60);
});

test("gamble keep>0 underweights the dropped card instead of leaving it bare, still stakes the whole stack", () => {
  const g = gs(hist13, 600);
  const gm: Gamble = { ...DEFAULT_GAMBLE, keep: 0.5, rand: rng(7) };
  const b = chooseBets(g, undefined, gm);
  assert.equal(gm.used, 1);
  assert.equal(b.length, 6);
  assert.equal(b.reduce((a, x) => a + x.amount, 0), 600);
  const amts = b.map((x) => x.amount).sort((a, c) => a - c);
  assert.ok(amts[0] < 0.6 * amts[5]);
});
