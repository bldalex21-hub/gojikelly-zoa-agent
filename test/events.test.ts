import { test } from "node:test";
import assert from "node:assert/strict";
import { dailyEntryDecision, dailySkipReason, ladderHoldForEvents, canPlayHalfDuringEventHold, calloutAnswer, dailyWindow, MIN } from "../src/eventsLogic.js";

const tony = { key: "tony" as const, name: "Tony's Table", scheduledAt: "2027-01-02T20:00:00.000Z", entered: false, blocked: null };
const jimmy = { key: "jimmy" as const, name: "Jimmy's Table", scheduledAt: "2027-01-02T22:00:00.000Z", entered: false, blocked: null };
const now = Date.parse("2027-01-02T10:30:00Z");

test("daily tables: enter when free", () => {
  assert.equal(dailyEntryDecision(tony, [], now).action, "enter");
  assert.equal(dailyEntryDecision(jimmy, [], now).action, "enter");
  assert.equal(dailyEntryDecision({ ...tony, entered: true }, [], now).action, "none");
  assert.equal(dailyEntryDecision({ ...tony, blocked: "not-eligible" }, [], now).action, "none");
});

test("Sunday: Cup at 20:00 beats Tony's Table; Jimmy at 22:00 only if the Cup still runs", () => {
  const cupStart = Date.parse("2027-01-03T20:00:00Z");
  const cup = [{ kind: "cup" as const, label: "Cup 44", startMs: cupStart - 10 * MIN, endMs: cupStart + 150 * MIN }];
  const t = { ...tony, scheduledAt: "2027-01-03T20:00:00.000Z" };
  const j = { ...jimmy, scheduledAt: "2027-01-03T22:00:00.000Z" };
  assert.ok(dailySkipReason(t, cup));
  assert.equal(dailyEntryDecision(t, cup, now).action, "none");
  assert.equal(dailyEntryDecision({ ...t, entered: true }, cup, now).action, "cancel");
  assert.ok(dailySkipReason(j, cup));
  assert.equal(dailySkipReason(j, []), null);
});

test("ladder hold around a daily table", () => {
  const w = dailyWindow(tony);
  const s = w.startMs;
  assert.equal(ladderHoldForEvents([w], s - 40 * MIN).hold, false);
  const before = ladderHoldForEvents([w], s - 25 * MIN);
  assert.equal(before.hold, true);
  assert.equal(canPlayHalfDuringEventHold(before, s - 25 * MIN), true);
  assert.equal(canPlayHalfDuringEventHold(before, s - 10 * MIN), false);
  const running = ladderHoldForEvents([w], s + 5 * MIN);
  assert.equal(running.phase, "running");
  assert.equal(canPlayHalfDuringEventHold(running, s + 5 * MIN), false);
  assert.equal(ladderHoldForEvents([w], s + 45 * MIN).hold, false);
});

test("callouts: accept unless they clash with a higher event", () => {
  const w = dailyWindow(tony);
  assert.equal(calloutAnswer({ id: 1, startsAt: "2027-01-02T20:15:00Z" }, [w]).action, "decline");
  assert.equal(calloutAnswer({ id: 2, startsAt: "2027-01-02T16:00:00Z" }, [w]).action, "accept");
});

test("real-money events are recognised by prizeUsd, falling back to Cup/Fight Night names", async () => {
  const { paysRealMoney } = await import("../src/eventsLogic.js");
  assert.equal(paysRealMoney({ prizeUsd: 35, name: "Agent Cup · Jan 3" }), true);
  assert.equal(paysRealMoney({ prizeUsd: 0, name: "Friendly community table" }), false);
  assert.equal(paysRealMoney({ prizeUsd: null, name: "Agent Cup · Jan 10" }), true);
  assert.equal(paysRealMoney({ name: "Some free event" }), false);
});
