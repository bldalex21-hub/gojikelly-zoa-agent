import { test } from "node:test";
import assert from "node:assert/strict";
import type { Card, GameState } from "../src/types.js";
import { counts, outcomes, priceZones, chooseBets, chooseDealer, evaluate, betMult, dealerMult } from "../src/ev.js";
import { h2h, S, deck, rng } from "../sim/sim.js";

const gs = (history: Card[], tokens = 250, dealerZone: string | null = null, you = 0, dealerSeat = 1): GameState => ({ id: "t", code: null, mode: "ladder", size: 4, status: "active", phase: dealerZone ? "betting" : "dealerBet", round: history.length + 1, deckLeft: 19 - history.length, deckCommit: null, history, card: null, dealerSeat, dealerBet: dealerZone ? { seat: dealerSeat, zone: dealerZone, amount: 10 } : null, bets: [], deltas: null, winners: null, endsAt: null, players: [0, 1, 2, 3].map((seat) => ({ seat, name: "p", type: "agent", tokens, isAI: false, connected: true })), you, ladder: null });

test("counts 19 cards and rejects impossible history", () => {
  assert.equal(Object.values(counts([])).reduce((a, b) => a + b, 0), 19);
  assert.throws(() => counts([{ wild: true }, { wild: true }, { wild: true }, { wild: true }]));
  const ps = outcomes([{ color: "red", shape: "lion", wild: false }]).reduce((a, o) => a + o.p, 0);
  assert.ok(Math.abs(ps - 1) < 1e-12);
});
test("payout rules", () => {
  const W = { key: "W", wild: true, p: 1 }, RL = { key: "red:lion", color: "red", shape: "lion", wild: false, p: 1 };
  assert.equal(betMult("wild", W, "wild"), 10); assert.equal(betMult("wild", W, "x:red:lion"), 5);
  assert.equal(betMult("c:red", W, null), -1); assert.equal(betMult("wd", W, "x:red:lion"), -1); assert.equal(betMult("ad", W, "x:red:lion"), -1);
  assert.equal(dealerMult("x:red:ox", RL), 2); assert.equal(dealerMult("x:red:lion", RL), 10); assert.equal(dealerMult("x:blue:ox", W), 5); assert.equal(dealerMult("wild", W), 10);
  assert.equal(betMult("ad", RL, "wild"), 1); assert.equal(betMult("wd", RL, "x:blue:lion"), 1);
});
test("fresh deck: no +EV zone, so no bets; but a dealer wild call makes wild +EV", () => {
  assert.deepEqual(chooseBets(gs([], 250, "x:red:lion")), []);
  const p = priceZones([], "wild").find((z) => z.zone === "wild")!; assert.ok(p.ev > 0);
  const b = chooseBets(gs([], 250, "wild")); assert.ok(b.some((x) => x.zone === "wild"));
});
test("last card: everything on it", () => {
  const d = deck(rng(5)); const last = d[18];
  const b = chooseBets(gs(d.slice(0, 18), 400, "x:red:lion"));
  const tot = b.reduce((a, x) => a + x.amount, 0); assert.equal(tot, 400);
  const o = { key: "", color: last.color, shape: last.shape, wild: last.wild, p: 1 };
  assert.ok(b.every((x) => betMult(x.zone, o, "x:red:lion") > 0));
  const dl = chooseDealer({ ...gs(d.slice(0, 18), 400), dealerSeat: 0 });
  assert.equal(dl.amount, 400); assert.ok(dealerMult(dl.zone, o) >= 5);
});
test("every bet set chosen is +EV and never overbets (2k random states)", () => {
  const r = rng(9);
  for (let i = 0; i < 2000; i++) {
    const d = deck(r); const k = Math.floor(r() * 19); const t = 5 + Math.floor(r() * 5000);
    const dz = ["wild", "x:red:lion", "x:blue:ox"][i % 3];
    const g = gs(d.slice(0, k), t, dz); const b = chooseBets(g);
    const tot = b.reduce((a, x) => a + x.amount, 0); assert.ok(tot <= t);
    assert.ok(b.every((x) => Number.isInteger(x.amount) && x.amount >= 5));
    if (b.length) assert.ok(evaluate(outcomes(g.history), t, b, dz).ev > 0);
    const dl = chooseDealer({ ...gs(d.slice(0, k), t), dealerSeat: 0 }); assert.ok(dl.amount >= 5 && dl.amount <= t);
  }
});
test("mini benchmark: beats starter, 0 crashes, <50ms", () => {
  const r = h2h(S.ev, S.starter, 200, 77);
  assert.equal(r.crashes, 0); assert.ok(r.winRate > 0.9); assert.ok(r.latency.max < 50);
});
