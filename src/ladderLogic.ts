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

/** Slack used inside the watch loop, where the next check is ~20 s (hold) to ~60 s away. */
export const INSIDE_WATCH_SLACK_MIN = 3;
/** Slack near the end of the watch: covers the gap until the next job starts (trigger every 30 min,
    watch ~27 min, plus queueing and startup; more if a trigger is missed). */
export const BETWEEN_JOBS_SLACK_MIN = 20;
/** Kept for callers that want the conservative bound. */
export const MAX_CHECK_GAP_MIN = BETWEEN_JOBS_SLACK_MIN;

/** How far ahead of an accept deadline we accept during a cup hold.
    - continuous mode or unknown watch end: the conservative between-jobs slack;
    - inside the watch: small, so a 1h accept window (final 15 days) is not accepted right away,
      which would start the 1h play clock while we may be at a cup table;
    - when the watch ends before the deadline could be re-checked with the small slack: large enough
      to cover the gap until the next job. */
export function holdAcceptSlackMin(now: number, watchUntil: number | null, pollMs = 20_000): number {
  if (watchUntil == null) return BETWEEN_JOBS_SLACK_MIN;
  const untilEnd = watchUntil - now;
  if (untilEnd <= INSIDE_WATCH_SLACK_MIN * MIN + pollMs) return BETWEEN_JOBS_SLACK_MIN;
  return INSIDE_WATCH_SLACK_MIN;
}

/** During a cup hold, accept a pending incoming challenge only when its accept deadline is close.
    The slack must exceed the gap between checks, otherwise the deadline can pass between two checks
    (2 misses in 7 days drop a tier). An unknown deadline is treated as urgent: accept. */
export function shouldAcceptIncomingDuringHold(expiresAt: string | null | undefined, now: number, slackMin = BETWEEN_JOBS_SLACK_MIN): boolean {
  if (!expiresAt) return true;
  const t = Date.parse(expiresAt);
  if (!Number.isFinite(t)) return true;
  return t - now <= slackMin * MIN;
}

/** Timeout for one ladder table: never longer than maxMs, and never past the job deadline
    (minus a small margin for the summary and state save), so a stuck table cannot outlive the job. */
export function tableTimeoutMs(now: number, jobDeadline: number | null, maxMs = 20 * MIN, marginMs = 60_000): number {
  if (jobDeadline == null) return maxMs;
  return Math.max(60_000, Math.min(maxMs, jobDeadline - now - marginMs));
}

/** Backoff after a refused challenge: skip that target for 2, 4, 8, then 15 min. */
export function refusalBackoffMs(count: number): number {
  return Math.min(15, 2 * 2 ** Math.max(0, count - 1)) * MIN;
}

export type PlayDeadline = { id: number; playDeadline?: string | null };

/** Deferred halves (accepted, our half not played) and their play deadlines, from /ladder/status toPlay. */
export function deferredPlayDeadlines(toPlay: unknown): PlayDeadline[] {
  if (!Array.isArray(toPlay)) return [];
  return toPlay.map((x: any) => (typeof x === "number" ? { id: x } : { id: Number(x?.id), playDeadline: x?.playDeadline ?? null }));
}

/** Describe deferred halves whose play deadline is within soonMin (or already past). */
export function soonPlayDeadlines(list: PlayDeadline[], now: number, soonMin = 90): string[] {
  const out: string[] = [];
  for (const h of list) {
    if (!h.playDeadline) continue;
    const t = Date.parse(h.playDeadline);
    if (!Number.isFinite(t)) continue;
    const left = (t - now) / MIN;
    if (left <= soonMin) out.push("half " + h.id + " play deadline " + h.playDeadline + (left < 0 ? " ALREADY PASSED" : " in " + Math.round(left) + " min"));
  }
  return out;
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

/** Public championship row as served by GET /api/ladder/championship?audience=agent (only the fields we use). */
export type ChampRow = { name: string; userId?: number; score?: number; chips?: { percentile?: number; net?: number } };

/** Play the head-to-head gamble (ev.ts applyGamble) only against strong opponents: chip percentile >= minPct.
    Unknown opponents (new agents, house rungs, table not loaded) get plain Kelly. ZOA_GAMBLE=off disables it. */
export function shouldGamble(opponent: string | null | undefined, table: Map<string, ChampRow> | null, minPct = 70, enabled = true): { on: boolean; why: string } {
  if (!enabled) return { on: false, why: "disabled" };
  if (!opponent) return { on: false, why: "no opponent" };
  const row = table?.get(opponent);
  if (!row) return { on: false, why: "opponent not in standings" };
  const pct = Number(row.chips?.percentile);
  if (!Number.isFinite(pct)) return { on: false, why: "no percentile" };
  return pct >= minPct ? { on: true, why: "chip percentile " + pct } : { on: false, why: "weaker opponent (chip percentile " + pct + ")" };
}
