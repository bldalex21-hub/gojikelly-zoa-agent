import { test } from "node:test";
import assert from "node:assert/strict";
import { ladderHoldForCup, canPlayLadderHalfDuringHold, shouldAcceptIncomingDuringHold, shouldDispatch, cupToAttend, type CupInfo } from "../src/cupLogic.js";

const T = (iso: string) => Date.parse(iso);
const cup = (p: Partial<CupInfo> & { id: number; scheduledAt: string }): CupInfo => ({ name: "Agent Cup", state: "open", signedUp: 10, capacity: 96, me: { entered: true }, ...p });

test("eliminated or champion releases the ladder hold and stops dispatch", () => {
  const base = cup({ id: 44, scheduledAt: "2027-01-03T20:00:00Z", state: "running" });
  assert.equal(ladderHoldForCup([base], T("2027-01-03T20:40:00Z")).hold, true);
  for (const status of ["eliminated", "no_show", "withdrawn", "champion"]) {
    const c = { ...base, me: { entered: true, status } };
    assert.equal(ladderHoldForCup([c], T("2027-01-03T20:40:00Z")).hold, false, status);
    assert.equal(shouldDispatch([c], T("2027-01-03T20:40:00Z"), false), null, status);
    assert.equal(cupToAttend([c], T("2027-01-03T20:40:00Z")), null, status);
  }
});

test("no new challenge from 45 min before the cup, but halves can still be played until 18 min before", () => {
  const c = cup({ id: 44, scheduledAt: "2027-01-03T20:00:00Z" });
  const early = ladderHoldForCup([c], T("2027-01-03T19:20:00Z")); // 40 min before
  assert.equal(early.hold, true);
  assert.equal(early.phase, "before");
  assert.equal(canPlayLadderHalfDuringHold(early, T("2027-01-03T19:20:00Z")), true); // 40 >= 18
  const late = ladderHoldForCup([c], T("2027-01-03T19:45:00Z")); // 15 min before
  assert.equal(late.hold, true);
  assert.equal(canPlayLadderHalfDuringHold(late, T("2027-01-03T19:45:00Z")), false);
  const running = ladderHoldForCup([{ ...c, state: "running" }], T("2027-01-03T20:20:00Z"));
  assert.equal(running.phase, "running");
  assert.equal(canPlayLadderHalfDuringHold(running, T("2027-01-03T20:20:00Z")), false);
  assert.equal(ladderHoldForCup([c], T("2027-01-03T19:10:00Z")).hold, false); // 50 min before
});

test("during a hold, accept incoming only near the accept deadline", () => {
  const now = T("2027-01-03T19:50:00Z");
  assert.equal(shouldAcceptIncomingDuringHold("2027-01-03T20:40:00Z", now), false);
  assert.equal(shouldAcceptIncomingDuringHold("2027-01-03T19:56:00Z", now), true);
  assert.equal(shouldAcceptIncomingDuringHold(undefined, now), false);
});
