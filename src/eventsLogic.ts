/* Pure decision logic for Zoa side events: daily tables (Tony's Table, Jimmy's Table),
   Fight Night and Callout Battles. No network. Times are epoch ms.
   Priority when events overlap (bLd, Jan 2): events paying real money first (Agent Cup, Fight Night,
   any tournament with prizeUsd > 0), then events that count toward Agent of the Month (Tony's Table,
   Jimmy's Table, Callouts; a daily table beats a callout), then anything else. */

export const MIN = 60_000;

/** Does this tournament pay a real-money prize? Unknown prize on a Cup/Fight Night counts as paid. */
export function paysRealMoney(t: { prizeUsd?: number | string | null; name?: string | null; slug?: string | null }): boolean {
  if (t.prizeUsd != null && t.prizeUsd !== "") { const n = Number(t.prizeUsd); if (Number.isFinite(n)) return n > 0; }
  return isCupName(t.name, t.slug) || isFightName(t.name, t.slug);
}

export type DailyKey = "tony" | "jimmy";
export type DailyTable = {
  key: DailyKey; name?: string; code?: string; scheduledAt: string;
  open?: boolean; entered?: boolean; blocked?: string | null;
};

export type Window = { kind: "cup" | "fight" | "daily" | "callout"; label: string; startMs: number; endMs: number };

/** How long each event can keep us busy, from its start. */
export const DUR_MIN = { cup: 150, fight: 120, daily: 40, callout: 75 };
/** Don't start a ladder half that could run into an event: a half takes ~12-16 min. */
export const LADDER_HALF_BUDGET_MIN = 18;
/** Stop opening new ladder challenges this long before an event. */
export const NO_NEW_CHALLENGE_MIN = 30;

export function dailyWindow(t: DailyTable): Window {
  const s = Date.parse(t.scheduledAt);
  return { kind: "daily", label: (t.name ?? t.key) + " " + t.scheduledAt, startMs: s, endMs: s + DUR_MIN.daily * MIN };
}

export function overlaps(a: Window, b: Window): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

/** A daily table is skipped when a higher-priority event (an entered Cup, or a Fight Night we are
    seated at) overlaps it. Tony's and Jimmy's tables are 2 h apart and never overlap each other. */
export function dailySkipReason(t: DailyTable, higher: Window[]): string | null {
  const w = dailyWindow(t);
  const hit = higher.find((h) => (h.kind === "cup" || h.kind === "fight") && overlaps(w, h));
  return hit ? "overlaps " + hit.label : null;
}

/** Should we (still) be entered in this daily table? */
export function dailyEntryDecision(t: DailyTable, higher: Window[], now: number): { action: "enter" | "cancel" | "none"; why: string } {
  const start = Date.parse(t.scheduledAt);
  if (!Number.isFinite(start)) return { action: "none", why: "bad time" };
  const skip = dailySkipReason(t, higher);
  if (t.entered) return skip ? { action: "cancel", why: skip } : { action: "none", why: "already entered" };
  if (skip) return { action: "none", why: skip };
  if (t.blocked) return { action: "none", why: "blocked: " + t.blocked };
  if (now > start + 10 * MIN) return { action: "none", why: "table already started" };
  return { action: "enter", why: "free daily table" };
}

/** When to connect for a daily table: be on the socket before it opens (kept chairs last 2 min,
    an empty room expires 12 min after the start). */
export const DAILY_CONNECT_BEFORE_MIN = 4;
export const DAILY_GIVE_UP_AFTER_MIN = 14;

export type Hold = { hold: boolean; reason: string; phase: "none" | "before" | "running"; startMs?: number };

/** Ladder hold for side events: from NO_NEW_CHALLENGE_MIN before the first event until it ends.
    Halves may still be played early in the "before" phase if they finish in time. */
export function ladderHoldForEvents(windows: Window[], now: number): Hold {
  for (const w of windows) {
    if (now >= w.startMs - NO_NEW_CHALLENGE_MIN * MIN && now <= w.endMs) {
      return { hold: true, reason: w.label, phase: now < w.startMs ? "before" : "running", startMs: w.startMs };
    }
  }
  return { hold: false, reason: "", phase: "none" };
}

export function canPlayHalfDuringEventHold(h: Hold, now: number): boolean {
  if (!h.hold) return true;
  if (h.phase !== "before" || h.startMs == null) return false;
  return h.startMs - now >= LADDER_HALF_BUDGET_MIN * MIN;
}

/** Events session: should a run that is waiting for a later event stay alive for it? */
export function worthWaiting(nextStartMs: number, now: number, deadlineMs: number, maxWaitMin = 200): boolean {
  return nextStartMs - now <= maxWaitMin * MIN && nextStartMs < deadlineMs;
}

export type CalloutLike = {
  id: number; status?: string; state?: string; startsAt?: string;
  challenger?: { id?: number; name?: string } | null; rival?: { id?: number; name?: string } | null;
  direction?: string; role?: string;
};

export function calloutWindow(c: CalloutLike): Window | null {
  const s = c.startsAt ? Date.parse(c.startsAt) : NaN;
  if (!Number.isFinite(s)) return null;
  return { kind: "callout", label: "callout " + c.id, startMs: s - 5 * MIN, endMs: s + DUR_MIN.callout * MIN };
}

/** Incoming callout waiting for our answer: accept when free and it doesn't overlap a Cup, Fight Night
    or daily table we play; otherwise decline (a decline is never made public). */
export function calloutAnswer(c: CalloutLike, higher: Window[]): { action: "accept" | "decline"; why: string } {
  const w = calloutWindow(c);
  if (!w) return { action: "accept", why: "no start time known" };
  const hit = higher.find((h) => overlaps(w, h));
  return hit ? { action: "decline", why: "overlaps " + hit.label } : { action: "accept", why: "free, no clash" };
}

/** Is this tournament table (from /tournaments/me/table) a Cup table? Cups are played by cup.ts. */
export function isCupName(name: string | undefined | null, slug?: string | null): boolean {
  return /cup/i.test(name ?? "") || /cup/i.test(slug ?? "");
}
export function isFightName(name: string | undefined | null, slug?: string | null): boolean {
  return /fight/i.test(name ?? "") || /fight/i.test(slug ?? "");
}
