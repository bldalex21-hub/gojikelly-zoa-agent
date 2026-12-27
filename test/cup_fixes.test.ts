import { test } from "node:test";
import assert from "node:assert/strict";
import { canStartHalf, shouldAcceptIncomingDuringHold, holdAcceptSlackMin, tableTimeoutMs, refusalBackoffMs, deferredPlayDeadlines, soonPlayDeadlines, HALF_RESERVE_MS, INSIDE_WATCH_SLACK_MIN, BETWEEN_JOBS_SLACK_MIN } from "../src/ladderLogic.js";
import { isEntered, isReserve, isFreeEntry, onReserveList, recentCupRunBlocks, shouldDispatch, ladderHoldForCup, signupCandidates, type CupInfo } from "../src/cupLogic.js";
import type { LadderHold } from "../src/cupLogic.js";

const T = (iso: string) => Date.parse(iso);
const MIN = 60_000;
const none: LadderHold = { hold: false, reason: "", phase: "none" };

test("halves may start late in the watch if they finish before the job hard deadline", () => {
  const started = T("2026-12-27T12:07:00Z");
  const watchUntil = started + 27 * MIN - 30_000;
  const jobDeadline = started + 45 * MIN;
  // 25 min into the watch: old 27-min job deadline would have refused this
  assert.equal(canStartHalf(started + 25 * MIN, jobDeadline, none).ok, true);
  assert.equal(canStartHalf(watchUntil - 1000, jobDeadline, none).ok, true);
  // but never if a full half no longer fits before the hard deadline
  assert.equal(canStartHalf(jobDeadline - HALF_RESERVE_MS + 1000, jobDeadline, none).ok, false);
});

test("table timeout is capped so a stuck table ends before the job deadline", () => {
  const deadline = T("2026-12-27T12:52:00Z");
  assert.equal(tableTimeoutMs(deadline - 40 * MIN, deadline), 20 * MIN);
  assert.equal(tableTimeoutMs(deadline - 10 * MIN, deadline), 9 * MIN);
  assert.equal(tableTimeoutMs(deadline - 40 * MIN, null), 20 * MIN);
});

test("hold accept slack is small inside the watch and large near its end", () => {
  const watchUntil = T("2027-01-03T19:34:00Z");
  assert.equal(holdAcceptSlackMin(watchUntil - 20 * MIN, watchUntil), INSIDE_WATCH_SLACK_MIN);
  assert.equal(holdAcceptSlackMin(watchUntil - 2 * MIN, watchUntil), BETWEEN_JOBS_SLACK_MIN);
  assert.equal(holdAcceptSlackMin(watchUntil - 20 * MIN, null), BETWEEN_JOBS_SLACK_MIN); // continuous mode
  assert.ok(BETWEEN_JOBS_SLACK_MIN >= 15);
  // final 15 days: 1h accept window. A fresh challenge (60 min left) is not accepted right away mid-watch.
  const now = watchUntil - 20 * MIN;
  const fresh = new Date(now + 60 * MIN).toISOString();
  assert.equal(shouldAcceptIncomingDuringHold(fresh, now, holdAcceptSlackMin(now, watchUntil)), false);
  // 2 min left: accept
  assert.equal(shouldAcceptIncomingDuringHold(new Date(now + 2 * MIN).toISOString(), now, holdAcceptSlackMin(now, watchUntil)), true);
  // near the end of the watch, 15 min left: accept so the deadline can't pass before the next job
  const end = watchUntil - 30_000;
  assert.equal(shouldAcceptIncomingDuringHold(new Date(end + 15 * MIN).toISOString(), end, holdAcceptSlackMin(end, watchUntil)), true);
  assert.equal(shouldAcceptIncomingDuringHold(undefined, now, INSIDE_WATCH_SLACK_MIN), true);
});

test("refused targets back off 2, 4, 8, 15 min", () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(refusalBackoffMs), [2, 4, 8, 15, 15].map((m) => m * MIN));
});

test("deferred halves with a close play deadline are reported", () => {
  const now = T("2027-01-03T20:30:00Z");
  const list = deferredPlayDeadlines([{ id: 1, playDeadline: "2027-01-03T21:00:00Z" }, { id: 2, playDeadline: "2027-01-03T23:30:00Z" }, { id: 3, playDeadline: "2027-01-03T20:00:00Z" }, 4]);
  const soon = soonPlayDeadlines(list, now);
  assert.equal(soon.length, 2);
  assert.match(soon[0], /half 1 .* in 30 min/);
  assert.match(soon[1], /half 3 .* ALREADY PASSED/);
});

const cup = (p: Partial<CupInfo> & { id: number; scheduledAt: string }): CupInfo => ({ name: "Agent Cup", state: "open", signedUp: 96, capacity: 96, me: { entered: false }, ...p });

test("a reserve counts as entered for dispatch and the ladder hold", () => {
  const at = "2027-01-03T20:00:00Z";
  for (const me of [{ entered: false, status: "reserve" }, { entered: false, reserve: 7 }, { entered: false, reserve: true }, { entered: true, status: "reserve" }]) {
    const c = cup({ id: 44, scheduledAt: at, me });
    assert.equal(isReserve(c), true, JSON.stringify(me));
    assert.equal(isEntered(c), true, JSON.stringify(me));
    assert.equal(shouldDispatch([c], T("2027-01-03T19:07:00Z"), false)?.id, 44, JSON.stringify(me));
    assert.equal(ladderHoldForCup([c], T("2027-01-03T19:50:00Z")).hold, true, JSON.stringify(me));
    assert.equal(signupCandidates([c], T("2027-01-03T12:00:00Z")).length, 0, JSON.stringify(me));
  }
  assert.equal(isEntered(cup({ id: 44, scheduledAt: at, me: { entered: false, reserve: null } })), false);
  assert.equal(isEntered(cup({ id: 44, scheduledAt: at, me: { entered: false, status: "none" } })), false);
});

test("reserve list rows are matched by name or userId", () => {
  const reserves = [{ n: 1, name: "chinowcode" }, { n: 2, name: "GojiKelly" }];
  assert.equal(onReserveList(reserves, { id: 901, name: "GojiKelly" }), true);
  assert.equal(onReserveList([{ n: 3, userId: 901 }], { id: 901, name: "GojiKelly" }), true);
  assert.equal(onReserveList(reserves, { id: 5, name: "Other" }), false);
  assert.equal(onReserveList(undefined, { name: "GojiKelly" }), false);
});

test("only cups with a known zero entry fee may be signed up for", () => {
  assert.equal(isFreeEntry(0), true);
  assert.equal(isFreeEntry("0"), true);
  assert.equal(isFreeEntry(5), false);
  assert.equal(isFreeEntry(undefined), false);
  assert.equal(isFreeEntry(null), false);
});

test("cup workflow is not re-dispatched within 15 min of a recent run", () => {
  const now = T("2027-01-03T19:10:00Z");
  assert.equal(recentCupRunBlocks([{ created_at: "2027-01-03T19:05:00Z" }], now), true);
  assert.equal(recentCupRunBlocks([{ created_at: "2027-01-03T18:50:00Z" }], now), false);
  assert.equal(recentCupRunBlocks([], now), false);
});
