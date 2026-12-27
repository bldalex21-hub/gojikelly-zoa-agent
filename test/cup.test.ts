import { test } from "node:test";
import assert from "node:assert/strict";
import { signupCandidates, shouldDispatch, cupToAttend, ladderHoldForCup, parseIds, isEntered, DEFAULT_CUP_CONFIG, type CupInfo } from "../src/cupLogic.js";

const T = (iso: string) => Date.parse(iso);
const cup = (p: Partial<CupInfo> & { id: number; scheduledAt: string }): CupInfo => ({ name: "Agent Cup", state: "open", signedUp: 10, capacity: 96, me: { entered: false }, ...p });

test("signup: upcoming open cups not entered, skipping cup 43 and started cups", () => {
  const now = T("2026-12-27T12:00:00Z");
  const cups = [
    cup({ id: 43, scheduledAt: "2026-12-27T20:00:00Z", signedUp: 96 }),
    cup({ id: 44, scheduledAt: "2027-01-03T20:00:00Z" }),
    cup({ id: 45, scheduledAt: "2027-01-10T20:00:00Z", me: { entered: true } }),
    cup({ id: 41, scheduledAt: "2026-12-20T20:00:00Z", state: "finished" }),
  ];
  assert.deepEqual(signupCandidates(cups, now).map((c) => c.id), [44]);
});

test("signup stops after the draw (5 min before start)", () => {
  const c = cup({ id: 44, scheduledAt: "2027-01-03T20:00:00Z" });
  assert.equal(signupCandidates([c], T("2027-01-03T19:54:00Z")).length, 1);
  assert.equal(signupCandidates([c], T("2027-01-03T19:56:00Z")).length, 0);
});

test("dispatch only when entered, within lead window, and no cup run active", () => {
  const c = cup({ id: 44, scheduledAt: "2027-01-03T20:00:00Z", me: { entered: true } });
  assert.equal(shouldDispatch([c], T("2027-01-03T18:00:00Z"), false), null);          // 120 min before
  assert.equal(shouldDispatch([c], T("2027-01-03T18:37:00Z"), false)?.id, 44);        // 83 min before (Sunday 20:37 EET tick)
  assert.equal(shouldDispatch([c], T("2027-01-03T19:07:00Z"), false)?.id, 44);        // 53 min before, before check-in opens
  assert.equal(shouldDispatch([c], T("2027-01-03T19:07:00Z"), true), null);           // already running
  assert.equal(shouldDispatch([c], T("2027-01-03T21:00:00Z"), false)?.id, 44);        // running late recovery
  assert.equal(shouldDispatch([c], T("2027-01-03T23:00:00Z"), false), null);          // too late
  const notEntered = cup({ id: 44, scheduledAt: "2027-01-03T20:00:00Z" });
  assert.equal(shouldDispatch([notEntered], T("2027-01-03T19:07:00Z"), false), null);
});

test("today's cup 43 is never attended even if entered", () => {
  const c = cup({ id: 43, scheduledAt: "2026-12-27T20:00:00Z", me: { entered: true } });
  assert.equal(cupToAttend([c], T("2026-12-27T19:00:00Z")), null);
  assert.equal(ladderHoldForCup([c], T("2026-12-27T19:50:00Z")).hold, false);
});

test("dispatch timing covers the existing Sunday ticks before check-in opens", () => {
  // cron-job.org ticks at :07 and :37 EET = :07 and :37 UTC in winter
  const start = T("2027-01-03T20:00:00Z");
  const ticks = ["2027-01-03T18:07:00Z", "2027-01-03T18:37:00Z", "2027-01-03T19:07:00Z", "2027-01-03T19:37:00Z"].map(T);
  const c = cup({ id: 44, scheduledAt: "2027-01-03T20:00:00Z", me: { entered: true } });
  const dispatched = ticks.filter((t) => shouldDispatch([c], t, false));
  assert.ok(dispatched.length >= 2);
  // at least one dispatch happens before check-in opens (start - 30 min)
  assert.ok(dispatched.some((t) => t <= start - 30 * 60_000));
});

test("ladder hold around our cup", () => {
  const c = cup({ id: 44, scheduledAt: "2027-01-03T20:00:00Z", me: { entered: true } });
  assert.equal(ladderHoldForCup([c], T("2027-01-03T19:30:00Z")).hold, true); // hold now starts 45 min before, so no new challenge is opened shortly before a cup
  assert.equal(ladderHoldForCup([c], T("2027-01-03T19:37:00Z")).hold, true);
  assert.equal(ladderHoldForCup([{ ...c, state: "running" }], T("2027-01-03T20:40:00Z")).hold, true);
  assert.equal(ladderHoldForCup([{ ...c, state: "running" }], T("2027-01-03T22:30:00Z")).hold, true); // tail is 150 min unless we are already out
  assert.equal(ladderHoldForCup([{ ...c, state: "running" }], T("2027-01-03T22:31:00Z")).hold, false);
  assert.equal(ladderHoldForCup([{ ...c, state: "finished" }], T("2027-01-03T20:40:00Z")).hold, false);
  assert.equal(ladderHoldForCup([{ ...c, me: { entered: false } }], T("2027-01-03T19:50:00Z")).hold, false);
});

test("reserve status counts as entered; parseIds", () => {
  assert.equal(isEntered(cup({ id: 1, scheduledAt: "2027-01-03T20:00:00Z", me: { entered: false, status: "reserve" } })), true);
  assert.deepEqual(parseIds(undefined, [43]), [43]);
  assert.deepEqual(parseIds("43, 50", [43]), [43, 50]);
  assert.deepEqual(parseIds("", DEFAULT_CUP_CONFIG.skipIds), [43]);
});
