/* Pure decision logic for the weekly Agent Cup (no network). Used by runner.ts (ladder tick)
   and cup.ts (the cup session). Times are epoch ms. */

export type CupInfo = {
  id: number;
  name: string;
  state: string;            // open -> seeded -> running -> finished
  scheduledAt: string;
  signedUp?: number;
  capacity?: number;
  me?: { entered?: boolean; status?: string | null; reserve?: number | boolean | null } | null;
  entryFee?: number | string | null;
};

export type CupConfig = {
  skipIds: number[];        // cups we must not touch (e.g. today's full cup 43)
  dispatchLeadMin: number;  // dispatch the cup workflow when the start is at most this far away
  dispatchTailMin: number;  // ...and until this long after the start (late recovery)
};

export const DEFAULT_CUP_CONFIG: CupConfig = { skipIds: [43], dispatchLeadMin: 90, dispatchTailMin: 150 };

const MIN = 60_000;
export const CHECKIN_OPEN_MIN = 30;   // check-in opens 30 min before the start
export const DRAW_MIN = 5;           // draw 5 min before the start

export function startMs(c: CupInfo): number { return Date.parse(c.scheduledAt); }
/** A full cup puts later signups on a numbered reserve list. Signup answers `{status: "reserve", reserve: n}`;
    the list's `me` may show it as status "reserve", a reserve number, or possibly entered:false. */
export function isReserve(c: CupInfo): boolean {
  const me = c.me;
  if (!me) return false;
  const s = String(me.status ?? "").toLowerCase();
  if (s === "reserve" || s === "reserved" || s === "waitlist") return true;
  if (me.reserve === true) return true;
  return typeof me.reserve === "number" && me.reserve > 0;
}

/** Entered or on the reserve list: either way the cup session must be dispatched and must check in
    (a checked-in reserve can be called up at the draw or shortly after the tables open). */
export function isEntered(c: CupInfo): boolean {
  if (isReserve(c)) return true;
  const s = c.me?.status ?? null;
  if (s && ["eliminated", "no_show", "noshow", "withdrawn"].includes(s)) return true;
  return !!c.me?.entered || (!!s && s !== "none");
}
/** True when our status says we are no longer playing this cup (eliminated, no-show, withdrawn, champion). */
export function isOutOfCup(c: CupInfo): boolean {
  return isOut(c.me?.status ?? null);
}
export function isOut(status: string | null | undefined): boolean {
  return !!status && ["eliminated", "no_show", "noshow", "withdrawn", "champion", "finished"].includes(status);
}

/** Agent cups we may still sign up for, soonest first. */
export function signupCandidates(cups: CupInfo[], now: number, cfg: CupConfig = DEFAULT_CUP_CONFIG): CupInfo[] {
  return cups
    .filter((c) => !cfg.skipIds.includes(c.id))
    .filter((c) => c.state === "open")
    .filter((c) => startMs(c) - DRAW_MIN * MIN > now)
    .filter((c) => !isEntered(c))
    .sort((a, b) => startMs(a) - startMs(b));
}

/** The entered cup a cup session should attend now (or soon), if any. */
export function cupToAttend(cups: CupInfo[], now: number, cfg: CupConfig = DEFAULT_CUP_CONFIG): CupInfo | null {
  const list = cups
    .filter((c) => !cfg.skipIds.includes(c.id))
    .filter((c) => isEntered(c))
    .filter((c) => !isOutOfCup(c))   // eliminated / no-show / champion: nothing left to attend
    .filter((c) => ["open", "seeded", "running"].includes(c.state))
    .filter((c) => {
      const dt = startMs(c) - now;
      return dt <= cfg.dispatchLeadMin * MIN && dt >= -cfg.dispatchTailMin * MIN;
    })
    .sort((a, b) => startMs(a) - startMs(b));
  return list[0] ?? null;
}

/** Ladder runner: should this tick dispatch the cup workflow? */
export function shouldDispatch(cups: CupInfo[], now: number, cupRunActive: boolean, cfg: CupConfig = DEFAULT_CUP_CONFIG): CupInfo | null {
  if (cupRunActive) return null;
  return cupToAttend(cups, now, cfg);
}

export type LadderHold = {
  hold: boolean;
  reason: string;
  /** "before": cup not started yet; "running": cup under way and we may still be seated. */
  phase: "none" | "before" | "running";
  cupId?: number;
  startMs?: number;
};

/** A ladder half takes ~12 min (observed 11-12). Keep this much free time before the cup start. */
export const LADDER_HALF_BUDGET_MIN = 15;
/** Be free (not at a ladder table) this many minutes before the cup start: tables open at the start. */
export const CUP_FREE_MARGIN_MIN = 3;
/** Don't open a new outgoing challenge this close to a cup we entered (it could be accepted mid-cup). */
export const CUP_NO_NEW_CHALLENGE_MIN = 45;

/** Ladder runner: while a cup we entered is about to start or running, don't start ladder
    challenges or halves that could collide with a cup table (an agent in another game can't
    sit; missing a cup table = eliminated). Incoming challenges stay pending (accept window
    2h, 1h in the final 15 days) and are handled after the cup. */
export function ladderHoldForCup(cups: CupInfo[], now: number, cfg: CupConfig = DEFAULT_CUP_CONFIG, beforeMin = CUP_NO_NEW_CHALLENGE_MIN, afterMin = 150): LadderHold {
  for (const c of cups) {
    if (cfg.skipIds.includes(c.id) || !isEntered(c)) continue;
    if (c.state === "finished" || isOutOfCup(c)) continue;   // out: ladder resumes immediately
    const dt = (startMs(c) - now) / MIN;
    if (c.state === "running" && dt >= -afterMin) return { hold: true, reason: "cup " + c.id + " running", phase: "running", cupId: c.id, startMs: startMs(c) };
    if (["open", "seeded"].includes(c.state) && dt <= beforeMin && dt >= -afterMin)
      return { hold: true, reason: "cup " + c.id + " starts in " + Math.round(dt) + " min", phase: dt > 0 ? "before" : "running", cupId: c.id, startMs: startMs(c) };
  }
  return { hold: false, reason: "", phase: "none" };
}

/** During a hold, may we still start a ladder half now and finish before the cup needs us?
    Only before the cup starts, and only if a full half plus a margin fits before the start. */
export function canPlayLadderHalfDuringHold(hold: LadderHold, now: number): boolean {
  if (!hold.hold) return true;
  if (hold.phase !== "before" || hold.startMs == null) return false;
  return hold.startMs - now >= (LADDER_HALF_BUDGET_MIN + CUP_FREE_MARGIN_MIN) * MIN;
}

/** Parse "43, 45" style env lists. */
export function parseIds(s: string | undefined, fallback: number[]): number[] {
  if (s == null || s.trim() === "") return fallback;
  return s.split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n));
}

/** Agent cups are free. Never sign up for a cup whose entry fee is nonzero, or unknown. */
export function isFreeEntry(entryFee: unknown): boolean {
  if (entryFee == null || entryFee === "") return false;
  const n = Number(entryFee);
  return Number.isFinite(n) && n === 0;
}

/** Is our agent on the bracket detail's reserve list? Reserve rows carry `name` (and maybe `userId`). */
export function onReserveList(reserves: unknown, me: { id?: number; name?: string }): boolean {
  if (!Array.isArray(reserves)) return false;
  return reserves.some((r: any) => r && ((me.id != null && r.userId === me.id) || (!!me.name && r.name === me.name)));
}

export const CUP_REDISPATCH_GAP_MS = 15 * 60_000;

/** Don't dispatch the cup workflow again if any cup run was created within the gap
    (it may have exited early while we still look entered). */
export function recentCupRunBlocks(runs: { created_at?: string }[], now: number, gapMs = CUP_REDISPATCH_GAP_MS): boolean {
  return runs.some((r) => {
    const t = r.created_at ? Date.parse(r.created_at) : NaN;
    return Number.isFinite(t) && now - t < gapMs && t - now < 60_000;
  });
}
