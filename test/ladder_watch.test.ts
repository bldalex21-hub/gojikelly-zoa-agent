import { test } from "node:test";
import assert from "node:assert/strict";
import { canStartHalf, shouldAcceptIncomingDuringHold, incomingDeadline, paceAllowance, paceAllows, HALF_RESERVE_MS, MAX_CHECK_GAP_MIN } from "../src/ladderLogic.js";
import type { LadderHold } from "../src/cupLogic.js";

const T = (iso: string) => Date.parse(iso);
const none: LadderHold = { hold: false, reason: "", phase: "none" };

test("never start a half that cannot finish before the job ends", () => {
  const deadline = T("2026-12-27T12:34:00Z");
  assert.equal(canStartHalf(deadline - HALF_RESERVE_MS - 1000, deadline, none).ok, true);
  assert.equal(canStartHalf(deadline - 10 * 60_000, deadline, none).ok, false);
  assert.equal(canStartHalf(deadline - 60_000, null, none).ok, true); // continuous mode: no job limit
});

test("cup hold is re-checked per half: before-phase allows halves only while one fits before the cup", () => {
  const hold: LadderHold = { hold: true, reason: "cup 44", phase: "before", cupId: 44, startMs: T("2027-01-03T20:00:00Z") };
  assert.equal(canStartHalf(T("2027-01-03T19:20:00Z"), null, hold).ok, true);
  assert.equal(canStartHalf(T("2027-01-03T19:45:00Z"), null, hold).ok, false);
  const running: LadderHold = { ...hold, phase: "running" };
  assert.equal(canStartHalf(T("2027-01-03T19:20:00Z"), null, running).ok, false);
});

test("during a hold, accept incoming when the deadline is within a slack larger than the check gap", () => {
  const now = T("2027-01-03T19:50:00Z");
  assert.ok(MAX_CHECK_GAP_MIN > 60);
  assert.equal(shouldAcceptIncomingDuringHold("2027-01-03T21:30:00Z", now), false); // 100 min left
  assert.equal(shouldAcceptIncomingDuringHold("2027-01-03T20:40:00Z", now), true);  // 50 min left: old 8-min slack said no
  assert.equal(shouldAcceptIncomingDuringHold(undefined, now), true);              // unknown deadline: don't risk a miss
  assert.equal(shouldAcceptIncomingDuringHold("garbage", now), true);
});

test("accept deadline comes from /ladder/status when present", () => {
  const st = [{ id: 7, expiresAt: "2027-01-03T20:10:00Z" }];
  assert.equal(incomingDeadline(7, st, "2027-01-03T21:00:00Z"), "2027-01-03T20:10:00Z");
  assert.equal(incomingDeadline(8, st, "2027-01-03T21:00:00Z"), "2027-01-03T21:00:00Z");
  assert.equal(incomingDeadline(8, undefined, undefined), undefined);
});

test("daily challenges are paced but not hoarded", () => {
  assert.equal(paceAllowance(T("2026-12-27T00:10:00Z")), 3);
  assert.ok(paceAllowance(T("2026-12-27T12:00:00Z")) >= 12 && paceAllowance(T("2026-12-27T12:00:00Z")) <= 13);
  assert.equal(paceAllowance(T("2026-12-27T22:00:00Z")), 20);
  // early day, already used 3, weak target (climb 2): hold
  assert.equal(paceAllows({ now: T("2026-12-27T00:30:00Z"), usedToday: 3, cap: 20, bestClimb: 2, reach: 78 }).ok, false);
  // early day, big climb: spend
  assert.equal(paceAllows({ now: T("2026-12-27T00:30:00Z"), usedToday: 3, cap: 20, bestClimb: 30, reach: 78 }).ok, true);
  // behind pace: spend even on a small climb
  assert.equal(paceAllows({ now: T("2026-12-27T15:00:00Z"), usedToday: 3, cap: 20, bestClimb: 2, reach: 78 }).ok, true);
  // end of day: everything released
  assert.equal(paceAllows({ now: T("2026-12-27T23:00:00Z"), usedToday: 19, cap: 20, bestClimb: 1, reach: 78 }).ok, true);
});
