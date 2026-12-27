/* Pure ladder-runner decisions (no network): job time budget, defence deadlines during a cup
   hold, and pacing of the 20 daily challenges. Times are epoch ms. */
import { canPlayLadderHalfDuringHold, type LadderHold } from "./cupLogic.js";

const MIN = 60_000;

/** A ladder half takes ~11.5 min (observed). Reserve this much before starting one. */
export const HALF_RESERVE_MS = 15 * MIN;

/** May we start a ladder half now?
    - once jobs: only if a full half fits before the job deadline (the workflow kills the job at its timeout);
    - cup hold: only if the hold allows a half that finishes before the cup needs us.
    Call before every half, not once per cycle: earlier halves take ~12 min each. */
export function canStartHalf(now: number, jobDeadline: number | null, hold: LadderHold, reserveMs = HALF_RESERVE_MS): { ok: boolean; why: string } {
  if (jobDeadline != null && jobDeadline - now < reserveMs) return { ok: false, why: "job ends in " + Math.round((jobDeadline - now) / MIN) + " min" };
  if (!canPlayLadderHalfDuringHold(hold, now)) return { ok: false, why: "cup hold (" + hold.reason + ")" };
  return { ok: true, why: "" };
}

/** Largest gap between two ladder checks. Jobs are triggered every 30 min and stay alive most of
    that interval, so consecutive checks are ~20 s apart inside a job and a few minutes apart between
    jobs. A whole missed trigger makes the gap ~60 min; cover that too. */
export const MAX_CHECK_GAP_MIN = 65;

/** During a cup hold, accept a pending incoming challenge only when its accept deadline is close.
    The slack must exceed the gap between checks, otherwise the deadline can pass between two checks
    (2 misses in 7 days drop a tier). An unknown deadline is treated as urgent: accept. */
export function shouldAcceptIncomingDuringHold(expiresAt: string | null | undefined, now: number, slackMin = MAX_CHECK_GAP_MIN): boolean {
  if (!expiresAt) return true;
  const t = Date.parse(expiresAt);
  if (!Number.isFinite(t)) return true;
  return t - now <= slackMin * MIN;
}

/** Find the accept deadline of an incoming challenge: prefer /ladder/status (incoming[].expiresAt),
    fall back to the /ladder/matches entry. */
export function incomingDeadline(id: number, statusIncoming: { id: number; expiresAt?: string | null }[] | undefined, fallback?: string | null): string | undefined {
  const s = (statusIncoming ?? []).find((x) => x.id === id);
  return s?.expiresAt ?? fallback ?? undefined;
}

export type PaceInput = {
  now: number;
  usedToday: number;        // challenges issued today (server count)
  cap: number;              // daily cap (20)
  bestClimb: number;        // rungs gained if we beat the best open target (myRank - targetRank)
  reach: number;            // rungs above us that are in reach (for "big climb" threshold)
};

/** Challenges we may have issued by `now`, spread over the UTC day, with a small burst allowance.
    Linear release: at 00:00 UTC ~3 allowed, by 12:00 ~13, from ~21:00 the full cap, so nothing is
    hoarded at the end of the day. */
export function paceAllowance(now: number, cap = 20, burst = 3): number {
  const d = new Date(now);
  const frac = (d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds()) / 86400;
  return Math.min(cap, Math.floor(cap * frac) + burst);
}

/** Ahead of pace, spend a challenge only on a big climb (top quarter of the reach, at least 5 rungs). */
export function paceAllows(p: PaceInput): { ok: boolean; allowance: number; bigClimb: number } {
  const allowance = paceAllowance(p.now, p.cap);
  const bigClimb = Math.max(5, Math.ceil(p.reach * 0.25));
  if (p.usedToday < allowance) return { ok: true, allowance, bigClimb };
  return { ok: p.bestClimb >= bigClimb, allowance, bigClimb };
}
