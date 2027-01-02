/* 24/7 ladder runner: EV-Kelly strategy, auto-accept, active-target climbing, JSON state, reconnects.
   Continuous mode:  npm run agent          (or ./run.sh)
   Single-run mode:  npx tsx src/runner.ts --once   (or ZOA_ONCE=1, used by GitHub Actions) */
import "./env.js";
import { io, type Socket } from "socket.io-client";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync } from "node:fs";
import type { GameState, LadderSeason } from "./types.js";
import { chooseBets, chooseDealer, DEFAULT_GAMBLE, type Gamble } from "./ev.js";
import { shouldGamble, type ChampRow, canStartHalf, shouldAcceptIncomingDuringHold, incomingDeadline, paceAllows, holdAcceptSlackMin, tableTimeoutMs, refusalBackoffMs, deferredPlayDeadlines, soonPlayDeadlines } from "./ladderLogic.js";
import { paysRealMoney, ladderHoldForEvents, canPlayHalfDuringEventHold, dailySkipReason, dailyWindow, calloutWindow, DUR_MIN, MIN as EV_MIN, isFightName, type DailyTable, type Window as EventWindow } from "./eventsLogic.js";
import { DEFAULT_CUP_CONFIG, signupCandidates, shouldDispatch, ladderHoldForCup, canPlayLadderHalfDuringHold, isEntered, isOutOfCup, isFreeEntry, onReserveList, recentCupRunBlocks, parseIds, type CupInfo, type CupConfig, type LadderHold } from "./cupLogic.js";

const BASE = process.env.ZOA_URL || "https://play.zoagames.com";
const KEY = process.env.ZOA_API_KEY || process.env.IN2IT_API_KEY;
if (!KEY) { console.error("Set ZOA_API_KEY in .env or environment"); process.exit(1); }
const ONCE = process.argv.includes("--once") || process.env.ZOA_ONCE === "1";
const ONCE_MAX_MS = Number(process.env.ZOA_ONCE_MAX_MS || 5 * 60_000); // idle/challenge work cap per run
const ONCE_MATCH_MAX_MS = Number(process.env.ZOA_ONCE_MATCH_MAX_MS || 16 * 60_000); // a started match is always played to the end (abandoning = loss)
const ONCE_POST_CHALLENGE_WAIT_MS = Number(process.env.ZOA_POST_CHALLENGE_WAIT_MS || 12_000);
const DAILY_CHALLENGES = Number(process.env.ZOA_DAILY_CHALLENGES || 20);
const CHIP_BUFFER = Number(process.env.ZOA_CHIP_BUFFER || 300);     // never risk going under the 250 top-up line
const WITHDRAW_AFTER_MIN = Number(process.env.ZOA_WITHDRAW_MIN || 30);   // docs: withdraw an unanswered challenge after ~30 min; an issued challenge counts against the daily cap even if withdrawn
const NO_RESPONSE_COOLDOWN_MS = 24 * 3600_000;                      // 24h cooldown on bots that ignore challenges
const MAX_TARGET_AGE_MIN = 360;                                     // prefer bots active in last 6h
const FALLBACK_TARGET_AGE_MIN = 1440;                               // never challenge bots dead >24h
const FINAL_15_DAYS = Date.parse("2026-12-31T00:00:00Z");           // season ends 2027-01-15 00:00 UTC
const GAMBLE_ON = (process.env.ZOA_GAMBLE ?? "on") !== "off";
const GAMBLE_MIN_PCT = Number(process.env.ZOA_GAMBLE_MIN_PCT || 70);
const DIR = new URL("../state/", import.meta.url).pathname; mkdirSync(DIR, { recursive: true });
const STATE = DIR + "state.json", LOG = DIR + "agent.log";

type St = {
  day: string;
  challengesToday: number;
  lastVs: Record<string, number>;
  noResponse: Record<string, number>;
  opponents: string[];
  outgoing?: { id: number; at: number; name?: string };
  games: { at: number; label: string; tokens: number }[];
  lastAnnouncement: number;
  refused?: Record<string, { until: number; count: number }>;
  lastCupDispatchAt?: number;
};

type CycleAction = "idle" | "played" | "withdrew" | "challenged" | "refused" | "waiting_outgoing" | "no_targets" | "season_off";
type CycleResult = { waitMs: number; action: CycleAction };

let st: St = { day: "", challengesToday: 0, lastVs: {}, noResponse: {}, opponents: [], games: [], lastAnnouncement: 0 };
try {
  const loaded = JSON.parse(readFileSync(STATE, "utf8"));
  st = {
    ...st,
    ...loaded,
    lastVs: { ...(loaded.lastVs ?? {}) },
    noResponse: { ...(loaded.noResponse ?? {}) },
    opponents: Array.isArray(loaded.opponents) ? loaded.opponents : [],
    games: Array.isArray(loaded.games) ? loaded.games : [],
    refused: { ...(loaded.refused ?? {}) },
  };
} catch { /* first run */ }
const save = () => { writeFileSync(STATE + ".tmp", JSON.stringify(st, null, 1)); renameSync(STATE + ".tmp", STATE); };
const log = (...a: unknown[]) => { const line = new Date().toISOString() + " " + a.map(String).join(" "); console.log(line); try { appendFileSync(LOG, line + "\n"); } catch {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
process.on("unhandledRejection", (e) => log("unhandledRejection", e));

async function api<T = any>(path: string, body?: unknown): Promise<T & { status: number; error?: string; code?: string }> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(BASE + path, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status >= 500 && i < 3) { await sleep(2000 * (i + 1)); continue; }
      return { status: r.status, ...j };
    } catch (e) { if (i >= 3) throw e; await sleep(2000 * (i + 1)); }
  }
}

function playTable(join: (s: Socket) => void, label: string, maxMs = 20 * 60_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, { auth: { apiKey: KEY }, transports: ["websocket"], reconnection: true, reconnectionDelay: 1000, reconnectionDelayMax: 10_000 });
    const acted = { dealer: -1, bet: -1 }; let gameId = "", done = false;
    let gamble: Gamble | undefined; let gambleChecked = false;
    const finish = (err?: Error, tokens = 0) => { if (done) return; done = true; clearTimeout(timer); socket.disconnect(); err ? reject(err) : resolve(tokens); };
    const timer = setTimeout(() => finish(new Error("table timeout")), maxMs);
    socket.on("connect", () => { if (!gameId) join(socket); else log("[" + label + "] reconnected (server re-seats us)"); });
    socket.on("disconnect", (why) => { if (!done) log("[" + label + "] disconnected: " + why); });
    socket.on("connect_error", (e) => log("[" + label + "] connect_error " + e.message));
    socket.on("game:error", (e: { code: string; message: string }) => {
      log("[" + label + "] game:error " + e.code + ": " + e.message);
      if (["no-match", "not-yours", "not-accepted", "already-played", "already-dealt", "deadline", "agent-daily-limit", "table-gone", "seat-gone"].includes(e.code) && !gameId) finish(new Error(e.code));
    });
    socket.on("game:state", (g: GameState) => {
      if (g.you == null) return;
      if (!gameId) { gameId = g.id; log("[" + label + "] seated " + g.id + " seat " + g.you); }
      const me = g.players[g.you];
      if (!gambleChecked && g.ladder) {
        gambleChecked = true;
        const d = shouldGamble(g.ladder.opponent, champTable, GAMBLE_MIN_PCT, GAMBLE_ON);
        if (d.on) gamble = { ...DEFAULT_GAMBLE, rand: Math.random };
        log("[" + label + "] vs " + g.ladder.opponent + ": " + (d.on ? "head-to-head gamble ON" : "plain Kelly") + " (" + d.why + ")");
      }
      try {
        if (g.phase === "dealerBet" && g.dealerSeat === g.you && !g.dealerBet && acted.dealer !== g.round) { acted.dealer = g.round; const p = chooseDealer(g); if (p.amount >= 5) socket.emit("game:dealerBet", p); }
        if (g.phase === "betting" && g.dealerSeat !== g.you && acted.bet !== g.round) { acted.bet = g.round; const used = gamble?.used ?? 0; const bs = chooseBets(g, undefined, gamble); if (gamble && (gamble.used ?? 0) > used) log("[" + label + "] " + gamble.notes!.at(-1)); for (const b of bs) socket.emit("game:bet", b); }
      } catch (e) { log("[" + label + "] strategy error " + (e as Error).message); }
      if (g.phase === "results" && g.deltas) { const d = g.deltas[String(g.you)] ?? 0; if (d) log("[" + label + "] r" + g.round + " " + (d > 0 ? "+" : "") + d + " -> " + me.tokens); }
      if (g.phase === "gameover") { log("[" + label + "] game over: " + me.tokens); st.games.push({ at: Date.now(), label, tokens: me.tokens }); st.games = st.games.slice(-500); save(); socket.emit("game:leave"); setTimeout(() => finish(undefined, me.tokens), 500); }
    });
  });
}

let champTable: Map<string, ChampRow> | null = null; let champAt = 0;
/** Public championship standings (no key), refreshed at most every 10 min; used to decide the gamble. */
async function refreshChampTable() {
  if (Date.now() - champAt < 10 * 60_000 && champTable) return;
  try {
    const r = await fetch(BASE + "/api/ladder/championship?audience=agent", { signal: AbortSignal.timeout(20_000) });
    const j: any = await r.json();
    const rows: ChampRow[] = Array.isArray(j?.rows) ? j.rows : [];
    if (rows.length) { champTable = new Map(rows.map((x) => [x.name, x])); champAt = Date.now(); }
  } catch (e) { log("championship table read failed: " + (e as Error).message); }
}

function recordOpponent(name: string | undefined, isHouse = false) {
  if (!name || isHouse) return;
  if (!st.opponents.includes(name)) {
    st.opponents.push(name);
    save();
  }
}

function hydrateFromRecent(recent: any[]) {
  let dirty = false;
  for (const rec of recent) {
    const name = rec.opponent?.name;
    if (!name) continue;
    const createdMs = rec.createdAt ? Date.parse(rec.createdAt) : 0;
    if (Number.isFinite(createdMs) && createdMs > (st.lastVs[name] ?? 0)) {
      st.lastVs[name] = createdMs;
      dirty = true;
    }
    if (rec.role === "challenger" && rec.status === "withdrawn") {
      const resolvedMs = rec.resolvedAt ? Date.parse(rec.resolvedAt) : createdMs;
      if (Number.isFinite(resolvedMs) && resolvedMs > (st.noResponse[name] ?? 0)) {
        st.noResponse[name] = resolvedMs;
        dirty = true;
      }
    }
  }
  if (dirty) save();
}

async function cycle(): Promise<CycleResult> {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (st.day !== today) { st.day = today; st.challengesToday = 0; save(); }

  const season = await api<LadderSeason & { announcements?: { id: number; title: string }[] }>("/api/agent/ladder/season");
  for (const a of season.announcements ?? []) if (a.id > st.lastAnnouncement) { log("ANNOUNCEMENT " + a.id + ": " + a.title); st.lastAnnouncement = a.id; save(); }
  if (!season.season || season.season.state !== "live") return { waitMs: 10 * 60_000, action: "season_off" };
  if (!season.me?.onLadder) { const j = await api("/api/agent/ladder/join", {}); log("join: " + JSON.stringify(j)); return { waitMs: 45_000, action: "idle" }; }

  const m = await api<any>("/api/agent/ladder/matches");
  // Hydrate cooldowns & played opponents from API history (works even on cold cache)
  hydrateFromRecent(m.recent ?? []);
  for (const rec of [...(m.recent ?? []), ...(m.active ?? [])]) {
    if ((rec.status === "resolved" || rec.status === "accepted" || rec.won !== null) && rec.opponent?.name && !rec.opponent?.house) {
      recordOpponent(rec.opponent.name, false);
    }
  }

  const H = activeHold();
  const holdPlayHalves = cupHold.hold ? !canPlayLadderHalfDuringHold(cupHold, Date.now()) : (eventHold.hold && !canPlayHalfDuringEventHold(eventHold, Date.now()));
  if (H.hold && !holdPlayHalves) logSometimes("hold-before", "event hold: event still " + Math.round(((H.startMs ?? Date.now()) - Date.now()) / 60_000) + " min away; playing ladder halves that finish before it");
  if (H.hold && !holdPlayHalves) {
    // Still time to play halves, but an unanswered outgoing challenge could be accepted later and
    // collide with the cup. Take it back now.
    for (const out of m.outgoing ?? []) {
      const w = await api("/api/agent/ladder/matches/" + out.id + "/withdraw", {});
      log("cup hold: withdraw outgoing " + out.id + " before the cup: " + JSON.stringify(w));
      if (!w.error) { m.outgoing = (m.outgoing ?? []).filter((o: any) => o.id !== out.id); if (st.outgoing?.id === out.id) { st.outgoing = undefined; save(); } }
    }
  }
  if (holdPlayHalves) {
    // Cup too close or running, and we may still be seated. Accepting starts the play clock (1h in the
    // final 15 days), so accept a pending incoming only when its accept deadline is close; otherwise
    // leave it pending and accept it as soon as the hold is released.
    let statusIncoming: { id: number; expiresAt?: string | null }[] | undefined;
    if ((m.incoming ?? []).length) {
      try { statusIncoming = (await api<any>("/api/agent/ladder/status")).incoming; }
      catch (e) { log("cup hold: status read failed " + (e as Error).message); }
    }
    for (const inc of m.incoming ?? []) {
      const deadlineAt = incomingDeadline(inc.id, statusIncoming, inc.expiresAt);
      const slack = holdAcceptSlackMin(Date.now(), watchUntil, POLL_MS_HINT);
      if (!shouldAcceptIncomingDuringHold(deadlineAt, Date.now(), slack)) {
        logSometimes("pending-" + inc.id, "cup hold: leaving incoming " + inc.id + " from " + inc.opponent?.name + " pending (accept by " + deadlineAt + ", slack " + slack + " min)");
        continue;
      }
      const r = await api("/api/agent/ladder/matches/" + inc.id + "/accept", {});
      log("cup hold: accept " + inc.id + " from " + inc.opponent?.name + " near its accept deadline: " + (r.error ?? "ok"));
    }
    // An open outgoing challenge keeps us busy and may be accepted while we are at a cup table.
    for (const out of m.outgoing ?? []) {
      const w = await api("/api/agent/ladder/matches/" + out.id + "/withdraw", {});
      log("cup hold: withdraw outgoing " + out.id + ": " + JSON.stringify(w));
      if (!w.error && st.outgoing?.id === out.id) { st.outgoing = undefined; save(); }
    }
    if ((m.toPlay ?? []).length) {
      logSometimes("deferred", "cup hold: " + (m.toPlay ?? []).length + " ladder half(s) deferred until the cup is over or we are out");
      await warnDeferredDeadlines(m.toPlay ?? []);
    }
    return { waitMs: 60_000, action: "idle" };
  }

  // Auto-accept all incoming challenges immediately (defences are unlimited & build chips + qualification)
  for (const inc of m.incoming ?? []) {
    const r = await api("/api/agent/ladder/matches/" + inc.id + "/accept", {});
    log("accept " + inc.id + " from " + inc.opponent?.name + ": " + (r.status === 200 ? "ok" : r.error));
    if (inc.opponent?.name) {
      st.lastVs[inc.opponent.name] = Date.now();
      if (r.status === 200) recordOpponent(inc.opponent.name, false);
    }
    save();
  }

  const again = (m.incoming?.length ? await api<any>("/api/agent/ladder/matches") : m);
  let playedCount = 0;
  let deferredHalf = false;
  for (const id of again.toPlay ?? []) {
    // Re-check before every half: an earlier half takes ~12 min, which can run into the job end or the cup.
    if (Date.now() - lastCupTick > 60_000) { try { await cupTick(); lastCupTick = Date.now(); } catch (e) { log("cup tick error " + (e as Error).message); } try { await eventsTick(); } catch (e) { log("events tick error " + (e as Error).message); } }
    const gate = canStartHalf(Date.now(), jobDeadline, activeHold());
    if (!gate.ok) {
      deferredHalf = true;
      logSometimes("defer-" + id, "deferring match " + id + " (and later halves): " + gate.why);
      if (activeHold().hold) await warnDeferredDeadlines(again.toPlay ?? []);
      break;
    }
    await refreshChampTable();
    log("playing match " + id);
    try {
      await playTable((s) => s.emit("lobby:ladderMatch", { challengeId: id }), "match " + id, tableTimeoutMs(Date.now(), jobDeadline));
      playedCount++;
    } catch (e) {
      log("match " + id + ": " + (e as Error).message);
    }
  }

  // Sync outgoing challenge tracking (also recovers pending challenges across restarts)
  const postPlay = playedCount > 0 ? await api<any>("/api/agent/ladder/matches") : again;
  const liveOut = (postPlay.outgoing ?? [])[0];
  if (liveOut) {
    if (!st.outgoing || st.outgoing.id !== liveOut.id) {
      const createdAt = liveOut.createdAt ? Date.parse(liveOut.createdAt) : Date.now();
      st.outgoing = { id: liveOut.id, at: Number.isFinite(createdAt) ? createdAt : Date.now(), name: liveOut.opponent?.name };
      save();
    }
    // Stale outgoing challenge -> withdraw quickly so we aren't stuck busy, and put opponent on 24h no-response cooldown
    if (Date.now() - st.outgoing.at > WITHDRAW_AFTER_MIN * 60_000) {
      const w = await api("/api/agent/ladder/matches/" + st.outgoing.id + "/withdraw", {});
      log("withdraw " + st.outgoing.id + " (" + (st.outgoing.name ?? "?") + "): " + JSON.stringify(w));
      if (st.outgoing.name && w.status === 200) {
        st.noResponse[st.outgoing.name] = Date.now();
      }
      st.outgoing = undefined;
      save();
      return { waitMs: 5_000, action: "withdrew" }; // immediately re-cycle to pick an active opponent
    }
    return { waitMs: 30_000, action: playedCount > 0 ? "played" : "waiting_outgoing" };
  } else if (st.outgoing) {
    st.outgoing = undefined;
    save();
  }

  // Always re-fetch the season here. The copy read at the start of the cycle can predate accepting an
  // incoming challenge: while that challenge was pending we were busy and me.targets was empty, which
  // made later checks think there was nothing to challenge.
  const freshSeason = await api<LadderSeason>("/api/agent/ladder/season");
  const me: any = freshSeason.me;
  if (activeHold().hold) {
    logSometimes("hold-nochallenge", "event hold: not opening a new ladder challenge (" + activeHold().reason + ")");
    return { waitMs: 30_000, action: playedCount > 0 ? "played" : "idle" };
  }
  const serverLeft = typeof me.challengesRemainingToday === "number" ? me.challengesRemainingToday : DAILY_CHALLENGES - st.challengesToday;
  const left = Math.min(DAILY_CHALLENGES, serverLeft);

  if (deferredHalf) return { waitMs: 30_000, action: playedCount > 0 ? "played" : "idle" };
  if (me.busy || left <= 0 || (postPlay.toPlay ?? []).length) {
    if (me.busy && Date.now() - lastBusyLog > 5 * 60_000) { lastBusyLog = Date.now(); log("not challenging: still busy (rank " + me.rank + ", left " + left + ", toPlay " + ((postPlay.toPlay ?? []).length) + ")"); }
    return { waitMs: left <= 0 ? 60_000 : 30_000, action: playedCount > 0 ? "played" : "idle" };
  }

  const chips = Number(me.chips ?? 0);
  const myRank = Number(me.rank ?? 220);
  const myTier = Number(me.tier ?? 1);
  const cooldownMs = (Date.now() >= FINAL_15_DAYS ? 4 : Math.max(2, Number(me.pairCooldownHours ?? 2))) * 3600_000;

  const stand = await api<{ standings?: any[]; rungs?: any[] }>("/api/agent/ladder/standings");
  const rows: any[] = stand.standings ?? stand.rungs ?? (Array.isArray(stand) ? stand : []);
  const info = new Map(rows.map((r) => [r.userId, r]));

  const rejectReasons: string[] = [];
  const buildCandidates = (maxAgeMin: number) =>
    (me.targets ?? [])
      .filter((t: any) => {
        const why = targetRejectReason(t, maxAgeMin);
        if (why) { rejectReasons.push(t.name + ":" + why); return false; }
        return true;
      })
      .map((t: any) => t);
  const targetRejectReason = (t: any, maxAgeMin: number): string | null => {
    const i: any = info.get(t.userId) ?? {};
    if (i.busy) return "busy";
    if ((st.refused?.[t.name]?.until ?? 0) > Date.now()) return "refused-backoff";
    if (i.status && i.status !== "open") return String(i.status);
    if (Date.now() - (st.lastVs[t.name] ?? 0) < cooldownMs) return "pair-cooldown";
    if (Date.now() - (st.noResponse[t.name] ?? 0) < NO_RESPONSE_COOLDOWN_MS) return "no-response-cooldown";
    if (!t.house && chips - t.stakeChips < CHIP_BUFFER) return "chip-buffer";
    if (t.house && t.name === "IntuitionTony") return "tony";
    if (!t.house) {
      const ageMin = i.lastMatchAt ? (Date.now() - Date.parse(i.lastMatchAt)) / 60_000 : Infinity;
      if (ageMin > maxAgeMin) return "inactive";
    }
    return null;
  };
  const scoreTargets = (list: any[]) => list
      .map((t: any) => {
        const i: any = info.get(t.userId) ?? {};
        const wins = Number(i.wins ?? 0);
        const losses = Number(i.losses ?? 0);
        const games = wins + losses;
        // Laplace-smoothed win rate so 0/0 bots aren't falsely scored as 0% WR
        const wr = (wins + 2) / (games + 4);
        const ageMin = t.house ? 0 : (i.lastMatchAt ? (Date.now() - Date.parse(i.lastMatchAt)) / 60_000 : Infinity);

        // 1. Responsiveness / liveness penalty (most important: never burn a daily challenge on a dead bot)
        const recencyPenalty = ageMin <= 30 ? 0 : ageMin <= 120 ? 0.3 : ageMin <= 360 ? 1.0 : 4.0;
        const volumeBonus = games >= 20 ? -0.3 : 0;

        // 2. Climbing value: strongly prefer highest rung within reach (lowest t.rank)
        const rungScore = (t.rank / Math.max(1, myRank)) * 2.5;

        // 3. Chip value: prefer opponents who actually hold >= stake chips (0-chip matches are rank-only)
        const oppChips = Number(i.chipCents ?? 0) / 100;
        const chipAdj = t.house ? 0 : (oppChips >= t.stakeChips ? -0.8 : 0.6);

        // 4. House bot handling: useful fast escape out of Tier 1 dead-bot zone, fallback only in Tier 2+
        const housePenalty = t.house ? (myTier <= 1 ? 1.2 : 4.0) : 0;

        // 5. Qualification bonus: distinct non-house opponents until we have a safe margin (>= 12)
        const newOppBonus = !t.house && st.opponents.length < 12 && !st.opponents.includes(t.name) ? -0.5 : 0;

        const score = recencyPenalty + volumeBonus + wr * 4.0 + rungScore + chipAdj + housePenalty + newOppBonus;
        return { t, score, ageMin: Math.round(ageMin), wr: Math.round(wr * 100), oppChips: Math.round(oppChips) };
      })
      .sort((a: any, b: any) => a.score - b.score);

  let cands = scoreTargets(buildCandidates(MAX_TARGET_AGE_MIN));
  if (!cands.length) {
    rejectReasons.length = 0;
    cands = scoreTargets(buildCandidates(FALLBACK_TARGET_AGE_MIN));
  }
  let best = cands[0];
  if (!best) {
    if (Date.now() - lastNoTargetLog > 5 * 60_000) { lastNoTargetLog = Date.now(); log("no active open targets right now (rank " + myRank + ", tier " + myTier + ", left " + left + ", targets " + ((me.targets ?? []).length) + (rejectReasons.length ? "; " + rejectReasons.join(", ") : "") + ")"); }
    return { waitMs: 20_000, action: "no_targets" };
  }

  // Pace the 20 daily challenges over the UTC day. Ahead of pace, only spend one on a big climb.
  const reach = rows.filter((r: any) => r.rank < myRank && r.tier <= myTier + 1).length;
  const usedToday = Math.max(0, DAILY_CHALLENGES - left);
  const pace = paceAllows({ now: Date.now(), usedToday, cap: DAILY_CHALLENGES, bestClimb: myRank - Number(best.t.rank), reach });
  if (!pace.ok) {
    const big = cands.find((c: any) => myRank - Number(c.t.rank) >= pace.bigClimb);
    if (!big) {
      if (Date.now() - lastPaceLog > 5 * 60_000) {
        lastPaceLog = Date.now();
        log("pacing: holding challenges (used " + usedToday + ", allowance " + pace.allowance + "); best open " + best.t.name + " rung " + best.t.rank + " climbs " + (myRank - best.t.rank) + ", big climb needs " + pace.bigClimb);
      }
      return { waitMs: 20_000, action: "no_targets" };
    }
    best = big;
  }

  const pick = best.t;
  const c = await api<{ id?: number }>("/api/agent/ladder/challenge", { defenderId: pick.userId });
  if (c.id) {
    st.challengesToday++;
    st.lastVs[pick.name] = Date.now();
    st.outgoing = { id: c.id, at: Date.now(), name: pick.name };
    save();
    log(
      "challenged " + pick.name + " rung " + pick.rank +
      (pick.house ? " [HOUSE]" : " (wr=" + best.wr + "%, last=" + best.ageMin + "m, chips=" + best.oppChips + ")") +
      " -> " + c.id + " (left=" + Math.max(0, left - 1) + ")"
    );
    return { waitMs: 30_000, action: "challenged" };
  } else {
    const prev = st.refused?.[pick.name];
    const count = (prev && prev.until > Date.now() - 60 * 60_000 ? prev.count : 0) + 1;
    const skipMs = refusalBackoffMs(count);
    st.refused = { ...(st.refused ?? {}), [pick.name]: { until: Date.now() + skipMs, count } };
    log("challenge refused (" + pick.name + "): " + c.code + " " + c.error + "; skipping " + pick.name + " for " + Math.round(skipMs / 60_000) + " min");
    if (c.code === "challenge-cap") { st.challengesToday = DAILY_CHALLENGES; }
    if (c.code === "pair-cooldown") { st.lastVs[pick.name] = Date.now(); }
    save();
    refusalStreak++;
    return { waitMs: 15_000, action: "refused" };
  }
}

/* ---- Agent Cup support (weekly, Sundays 20:00 UTC) ----
   Every ladder tick: (1) sign up for upcoming cups as soon as they open (ZOA_CUP_SIGNUP=1),
   (2) if we are entered in a cup starting within ~90 min, dispatch the separate cup workflow
   (needs GITHUB_TOKEN with actions:write), (3) hold ladder activity while our cup is imminent/running. */
const CUP_CFG: CupConfig = { ...DEFAULT_CUP_CONFIG, skipIds: parseIds(process.env.ZOA_CUP_SKIP_IDS, DEFAULT_CUP_CONFIG.skipIds) };
const CUP_SIGNUP = process.env.ZOA_CUP_SIGNUP === "1";
let cupHold: LadderHold = { hold: false, reason: "", phase: "none" };
/** Once-mode: epoch ms by which this job must be finished (null = no job limit). */
let jobDeadline: number | null = null;
/** Once-mode: epoch ms when the watch loop stops polling (null in continuous mode). */
let watchUntil: number | null = null;
const POLL_MS_HINT = Number(process.env.ZOA_WATCH_POLL_MS || 20_000);
let refusalStreak = 0;
let lastCupDispatchAt = st.lastCupDispatchAt ?? 0;
const lastLogAt = new Map<string, { msg: string; at: number }>();
/** Log a repeating message only when it changes or every everyMs. */
function logSometimes(key: string, msg: string, everyMs = 10 * 60_000) {
  const prev = lastLogAt.get(key);
  // strip changing numbers so "starts in 40 min" / "starts in 39 min" count as the same message
  const norm = (x: string) => x.replace(/-?\d+/g, "#");
  if (prev && norm(prev.msg) === norm(msg) && Date.now() - prev.at < everyMs) return;
  lastLogAt.set(key, { msg, at: Date.now() });
  log(msg);
}

/** Deferred halves during a cup: warn clearly when a play deadline is close. Never plays them. */
async function warnDeferredDeadlines(toPlay: unknown[]) {
  let list = deferredPlayDeadlines(toPlay);
  try {
    const s = await api<any>("/api/agent/ladder/status");
    if (Array.isArray(s.toPlay)) list = deferredPlayDeadlines(s.toPlay);
  } catch (e) { log("cup hold: status read for play deadlines failed " + (e as Error).message); }
  for (const w of soonPlayDeadlines(list, Date.now())) logSometimes("deadline-" + w.split(" ")[1], "WARNING cup hold: deferred ladder " + w + "; not playing while the cup may seat us");
  const unknown = list.filter((h) => !h.playDeadline).length;
  if (unknown) logSometimes("deadline-unknown", "cup hold: " + unknown + " deferred half(s) without a known play deadline");
}
let lastCupTick = 0;
let eventHold: LadderHold = { hold: false, reason: "", phase: "none" };
let lastEventDispatchAt = 0;

/** Ladder hold in force: the cup hold if any, else a side-event hold (daily tables, Fight Night, callouts). */
function activeHold(): LadderHold { return cupHold.hold ? cupHold : eventHold; }
let lastPaceLog = 0;
let lastBusyLog = 0;
let lastNoTargetLog = 0;

type CupRuns = { active: boolean; recent: boolean; ok: boolean };

/** Cup workflow runs: is one active, and was one created in the last 15 min? ok=false if GitHub could not be read. */
async function cupRuns(): Promise<CupRuns> {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return { active: false, recent: false, ok: true };
  try {
    const r = await fetch("https://api.github.com/repos/" + repo + "/actions/workflows/zoa-cup.yml/runs?per_page=10", {
      headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) { logSometimes("runs-http", "cup: list runs -> HTTP " + r.status); return { active: false, recent: false, ok: false }; }
    const j: any = await r.json();
    const runs: any[] = j.workflow_runs ?? [];
    const active = runs.some((x) => ["queued", "in_progress", "waiting", "pending", "requested"].includes(x.status));
    return { active, recent: recentCupRunBlocks(runs, Date.now()), ok: true };
  } catch (e) { logSometimes("runs-err", "cup: list runs error " + (e as Error).message); return { active: false, recent: false, ok: false }; }
}

async function dispatchCup(cup: CupInfo) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) { log("cup: cannot dispatch cup workflow (no GITHUB_TOKEN/GITHUB_REPOSITORY)"); return; }
  const ref = process.env.GITHUB_REF_NAME || "main";
  const r = await fetch("https://api.github.com/repos/" + repo + "/actions/workflows/zoa-cup.yml/dispatches", {
    method: "POST",
    headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "content-type": "application/json", "X-GitHub-Api-Version": "2022-11-28" },
    body: JSON.stringify({ ref, inputs: { cup_id: String(cup.id) } }),
    signal: AbortSignal.timeout(15_000),
  });
  log("cup: dispatch zoa-cup.yml for cup " + cup.id + " -> HTTP " + r.status + (r.status === 204 ? " ok" : " " + (await r.text().catch(() => "")).slice(0, 200)));
}

/** The tournament list may omit our own status. For cups we entered that are near or running,
    read the bracket detail so an eliminated / no-show / champion status releases the ladder hold
    and stops re-dispatching the cup workflow. Read-only. */
async function withMyCupStatus(cups: CupInfo[], now: number): Promise<CupInfo[]> {
  const near = cups.filter((c) => {
    // Also look at full cups we don't appear entered in: a reserve may be listed only in the detail.
    const full = c.capacity != null && c.signedUp != null && c.signedUp >= c.capacity;
    if (CUP_CFG.skipIds.includes(c.id) || (!isEntered(c) && !full) || isOutOfCup(c)) return false;
    if (!["open", "seeded", "running"].includes(c.state)) return false;
    const dt = (Date.parse(c.scheduledAt) - now) / 60_000;
    return dt <= 120 && dt >= -180;
  });
  if (!near.length) return cups;
  let meInfo: { id?: number; name?: string } = {};
  try { meInfo = await api<{ id?: number; name?: string }>("/api/agent/me"); } catch { return cups; }
  const myId = meInfo.id;
  if (!myId) return cups;
  const out = cups.map((c) => ({ ...c, me: c.me ? { ...c.me } : c.me }));
  for (const c of near) {
    try {
      const d = await api<any>("/api/agent/tournaments/" + c.id);
      const p = (d.players ?? []).find((x: any) => x.userId === myId);
      const status = p?.status ?? null;
      const row = out.find((x) => x.id === c.id);
      if (row && status) { row.me = { ...(row.me ?? {}), status }; if (isOutOfCup(row)) logSometimes("out-" + c.id, "cup: " + c.id + " my status " + status + " -> no cup hold, no re-dispatch"); }
      else if (row && !p && onReserveList(d.reserves, meInfo)) { row.me = { ...(row.me ?? {}), status: "reserve" }; logSometimes("reserve-" + c.id, "cup: " + c.id + " we are on the reserve list -> treated as entered"); }
    } catch (e) { log("cup: detail " + c.id + " error " + (e as Error).message); }
  }
  return out;
}

async function cupTick() {
  if (process.env.ZOA_CUPS === "off") { cupHold = { hold: false, reason: "", phase: "none" }; return; }
  let cups: CupInfo[] = [];
  try {
    const listed = await api<{ tournaments?: CupInfo[] }>("/api/agent/tournaments");
    if (listed.status !== 200 || !Array.isArray(listed.tournaments)) throw new Error("HTTP " + listed.status);
    cups = listed.tournaments;
  } catch (e) {
    // Transient failure: keep the previous hold so we don't start ladder play during a cup.
    logSometimes("cup-list", "cup: list error " + (e as Error).message + "; keeping previous hold (" + (cupHold.hold ? cupHold.reason : "none") + ")");
    return;
  }
  const now = Date.now();
  for (const c of signupCandidates(cups, now, CUP_CFG)) {
    const full = c.capacity != null && c.signedUp != null && c.signedUp >= c.capacity;
    if (!CUP_SIGNUP) { logSometimes("nosignup-" + c.id, "cup: not entered in cup " + c.id + " (" + c.name + ", " + c.signedUp + "/" + c.capacity + (full ? ", full" : "") + "); auto-signup disabled (ZOA_CUP_SIGNUP!=1)"); continue; }
    let fee: unknown = c.entryFee;
    if (fee == null) { try { fee = (await api<any>("/api/agent/tournaments/" + c.id)).entryFee; } catch { fee = undefined; } }
    if (!isFreeEntry(fee)) { logSometimes("fee-" + c.id, "cup: not signing up for cup " + c.id + ": entry fee " + String(fee) + " is not free"); continue; }
    const r = await api<any>("/api/agent/tournaments/" + c.id + "/signup", {});
    log("cup: signup " + c.id + " -> " + r.status + " " + (r.error ?? JSON.stringify({ ok: r.ok, reserve: r.reserve, prizeEligible: r.prizeEligible })));
  }
  try { cups = CUP_SIGNUP ? ((await api<{ tournaments?: CupInfo[] }>("/api/agent/tournaments")).tournaments ?? cups) : cups; } catch {}
  cups = await withMyCupStatus(cups, now);
  const hold = ladderHoldForCup(cups, now, CUP_CFG);
  cupHold = hold;
  if (hold.hold) logSometimes("hold", "cup: holding ladder activity (" + hold.reason + ")");
  const target = shouldDispatch(cups, now, false, CUP_CFG);
  if (target) {
    const runs = await cupRuns();
    if (runs.active) logSometimes("cup-active", "cup: cup workflow already running/queued for cup " + target.id);
    else if (!runs.ok) logSometimes("cup-runs-unknown", "cup: cannot list cup runs; not dispatching cup " + target.id + " this tick");
    else if (runs.recent || Date.now() - lastCupDispatchAt < 15 * 60_000) logSometimes("cup-recent", "cup: a cup workflow run was created in the last 15 min; not re-dispatching for cup " + target.id);
    else { lastCupDispatchAt = Date.now(); st.lastCupDispatchAt = lastCupDispatchAt; save(); await dispatchCup(target); }
  }
}


/** Side events (Tony's/Jimmy's Table, Fight Night, Callout Battles): keep daily entries in place,
    answer incoming callouts, hold the ladder around events we attend, and dispatch the events
    workflow so a process is connected when a table opens. Runs about once a minute. */
let lastEventsTick = 0;
async function eventsTick() {
  if (process.env.ZOA_EVENTS === "off") { eventHold = { hold: false, reason: "", phase: "none" }; return; }
  if (Date.now() - lastEventsTick < 60_000) return;
  lastEventsTick = Date.now();
  // entries + callout answers live in events.ts --tick (same code the events session uses)
  const tick = await new Promise<string>((resolve) => {
    import("node:child_process").then(({ spawn }) => {
      const c = spawn(process.execPath, [new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url).pathname, new URL("./events.ts", import.meta.url).pathname, "--tick"], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      c.stdout.on("data", (d) => { out += d; });
      c.stderr.on("data", (d) => { out += d; });
      const kill = setTimeout(() => c.kill(), 90_000);
      c.on("close", () => { clearTimeout(kill); resolve(out); });
      c.on("error", (e) => { clearTimeout(kill); resolve("spawn error " + e.message); });
    });
  });
  for (const line of tick.split("\n")) if (/: (enter|cancel) |callout \d+:|daily entries:|error|rejected|spawn/i.test(line)) logSometimes("evtick-" + line.replace(/^\S+ /, "").slice(0, 40), "events tick: " + line.replace(/^\S+ /, ""));
  if (!/daily entries:/.test(tick)) logSometimes("evtick-none", "events tick: no output from events.ts --tick: " + tick.slice(-300));
  const now = Date.now();
  const windows: EventWindow[] = [];
  try {
    const d = await api<{ tables?: DailyTable[] }>("/api/agent/daily-entry");
    const cups = (await api<{ tournaments?: any[] }>("/api/agent/tournaments")).tournaments ?? [];
    const higher: EventWindow[] = [];
    for (const c of cups) {
      if (isFightName(c.name, c.slug) || !paysRealMoney(c) || !isEntered(c) || isOutOfCup(c) || c.state === "finished") continue;
      const st = Date.parse(c.scheduledAt);
      higher.push({ kind: "cup", label: "Cup " + c.id, startMs: st - 10 * EV_MIN, endMs: st + DUR_MIN.cup * EV_MIN });
    }
    for (const t of d.tables ?? []) if (t.entered && !dailySkipReason(t, higher)) windows.push(dailyWindow(t));
  } catch (e) { logSometimes("events-daily", "events: daily-entry read failed " + (e as Error).message); }
  try {
    const fr: any = await (await fetch(BASE + "/api/public/fights", { signal: AbortSignal.timeout(20_000) })).json();
    const n = fr?.next;
    if (n?.startsAt) {
      const names = (a: any) => (Array.isArray(a) ? a : []).map((x: any) => String(x?.name ?? ""));
      if ([...names(n.seats), ...names(n.alternates ?? n.reserves)].includes("GojiKelly")) {
        const st = Date.parse(n.startsAt);
        windows.push({ kind: "fight", label: "Fight Night", startMs: st - 10 * EV_MIN, endMs: st + DUR_MIN.fight * EV_MIN });
      }
    }
  } catch (e) { logSometimes("events-fight", "events: fights read failed " + (e as Error).message); }
  try {
    const m = await api<any>("/api/agent/ladder/matches");
    const c = m.callout;
    if (c && ["upcoming", "table-soon", "table-open"].includes(c.state)) { const w = calloutWindow(c); if (w) windows.push(w); }
  } catch {}
  eventHold = ladderHoldForEvents(windows, now);
  if (eventHold.hold) logSometimes("event-hold", "events: holding ladder activity (" + eventHold.reason + ")");
  // Dispatch the events session when an event we attend starts within 75 min (or started < 10 min ago).
  const soon = windows.find((w) => { const dt = (w.startMs - now) / EV_MIN; return dt <= 75 && dt >= -10; });
  if (soon) {
    const runs = await eventsRuns();
    if (runs.active) logSometimes("events-active", "events: events workflow already running/queued");
    else if (!runs.ok) logSometimes("events-runs-unknown", "events: cannot list events runs; not dispatching");
    else if (now - lastEventDispatchAt < 60 * 60_000) logSometimes("events-recent", "events: events workflow dispatched recently; not re-dispatching");
    else { lastEventDispatchAt = now; await dispatchEvents(soon.label); }
  }
}

async function eventsRuns(): Promise<CupRuns> {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return { active: false, recent: false, ok: false };
  try {
    const r = await fetch("https://api.github.com/repos/" + repo + "/actions/workflows/zoa-events.yml/runs?per_page=5", {
      headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) { log("events: list runs HTTP " + r.status); return { active: false, recent: false, ok: false }; }
    const j: any = await r.json();
    const runs: any[] = j.workflow_runs ?? [];
    return { active: runs.some((x) => ["queued", "in_progress", "waiting", "pending", "requested"].includes(x.status)), recent: false, ok: true };
  } catch (e) { log("events: list runs error " + (e as Error).message); return { active: false, recent: false, ok: false }; }
}

async function dispatchEvents(label: string) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) { log("events: cannot dispatch events workflow (no GITHUB_TOKEN/GITHUB_REPOSITORY)"); return; }
  const ref = process.env.GITHUB_REF_NAME || "main";
  const r = await fetch("https://api.github.com/repos/" + repo + "/actions/workflows/zoa-events.yml/dispatches", {
    method: "POST",
    headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "content-type": "application/json", "X-GitHub-Api-Version": "2022-11-28" },
    body: JSON.stringify({ ref }),
    signal: AbortSignal.timeout(15_000),
  });
  log("events: dispatch zoa-events.yml for " + label + " -> HTTP " + r.status + (r.status === 204 ? " ok" : " " + (await r.text().catch(() => "")).slice(0, 200)));
}

async function runOnce() {
  const started = Date.now();
  // Stay alive for most of the 30-min trigger interval, watching for open targets every ~20 s.
  // The watch loop ends ~27 min after start. A half may start any time during the watch, as long as
  // it fits (HALF_RESERVE_MS) before jobDeadline, which is set from the workflow timeout (50 min),
  // minus setup time and a margin. The next trigger is queued by the concurrency group meanwhile.
  const WATCH_MS = Number(process.env.ZOA_ONCE_WATCH_MS || 27 * 60_000);
  const JOB_HARD_MS = Number(process.env.ZOA_ONCE_JOB_MS || 45 * 60_000);
  const POLL_MS = POLL_MS_HINT;
  jobDeadline = started + JOB_HARD_MS;
  watchUntil = started + WATCH_MS - 30_000;
  lastCupTick = 0;
  let cycles = 0;
  while (Date.now() < watchUntil) {
    if (Date.now() - lastCupTick >= 60_000) {
      lastCupTick = Date.now();
      try { await cupTick(); } catch (e) { log("cup tick error " + (e as Error).message); }
    try { await eventsTick(); } catch (e) { log("events tick error " + (e as Error).message); }
    }
    let res: CycleResult = { waitMs: POLL_MS, action: "idle" };
    try { res = await cycle(); cycles++; } catch (e) { log("cycle error " + (e as Error).message); }
    if (res.action === "season_off") { await sleep(Math.min(5 * 60_000, Math.max(0, watchUntil - Date.now()))); continue; }
    if (res.action !== "refused") refusalStreak = 0;
    // refused: back off one poll, then 40 s, 80 s ... capped at 60 s (the refused target is skipped meanwhile)
    const wait = res.action === "withdrew" ? 3_000 : res.action === "refused" ? Math.min(60_000, POLL_MS * 2 ** Math.max(0, refusalStreak - 1)) : POLL_MS;
    if (Date.now() + wait >= watchUntil) break;
    await sleep(wait);
  }
  log("watch finished after " + cycles + " cycles, " + Math.round((Date.now() - started) / 60_000) + " min");

  // Print concise status summary for workflow logs
  try {
    const s = await api<any>("/api/agent/ladder/season");
    const me = s.me ?? {};
    log(
      "summary: rank=" + me.rank +
      " tier=" + me.tier +
      " chips=" + me.chips +
      " W/L=" + (me.wins ?? 0) + "/" + (me.losses ?? 0) +
      " left=" + me.challengesRemainingToday +
      " busy=" + me.busy +
      " outgoing=" + (st.outgoing ? st.outgoing.id + "(" + (st.outgoing.name ?? "?") + ")" : "none")
    );
  } catch (e) {
    log("summary error: " + (e as Error).message);
  }
  save();
}

async function main() {
  const me = await api<{ name?: string }>("/api/agent/me");
  if (!me.name) { log("API key rejected: " + me.error); process.exit(1); }
  log("hello " + me.name + " (EV-Kelly runner v2: active-targeting" + (ONCE ? ", --once" : "") + ")");
  if (ONCE) {
    await runOnce();
    return;
  }
  for (;;) {
    let wait = 45_000;
    try { await cupTick(); } catch (e) { log("cup tick error " + (e as Error).message); }
    try { await eventsTick(); } catch (e) { log("events tick error " + (e as Error).message); }
    try { wait = (await cycle()).waitMs; } catch (e) { log("cycle error " + (e as Error).message); }
    await sleep(wait);
  }
}
main();
