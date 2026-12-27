/* 24/7 ladder runner: EV-Kelly strategy, auto-accept, active-target climbing, JSON state, reconnects.
   Continuous mode:  npm run agent          (or ./run.sh)
   Single-run mode:  npx tsx src/runner.ts --once   (or ZOA_ONCE=1, used by GitHub Actions) */
import "./env.js";
import { io, type Socket } from "socket.io-client";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync } from "node:fs";
import type { GameState, LadderSeason } from "./types.js";
import { chooseBets, chooseDealer } from "./ev.js";
import { DEFAULT_CUP_CONFIG, signupCandidates, shouldDispatch, ladderHoldForCup, parseIds, type CupInfo, type CupConfig } from "./cupLogic.js";

const BASE = process.env.ZOA_URL || "https://play.zoagames.com";
const KEY = process.env.ZOA_API_KEY || process.env.IN2IT_API_KEY;
if (!KEY) { console.error("Set ZOA_API_KEY in .env or environment"); process.exit(1); }
const ONCE = process.argv.includes("--once") || process.env.ZOA_ONCE === "1";
const ONCE_MAX_MS = Number(process.env.ZOA_ONCE_MAX_MS || 5 * 60_000); // idle/challenge work cap per run
const ONCE_MATCH_MAX_MS = Number(process.env.ZOA_ONCE_MATCH_MAX_MS || 16 * 60_000); // a started match is always played to the end (abandoning = loss)
const ONCE_POST_CHALLENGE_WAIT_MS = Number(process.env.ZOA_POST_CHALLENGE_WAIT_MS || 12_000);
const DAILY_CHALLENGES = Number(process.env.ZOA_DAILY_CHALLENGES || 20);
const CHIP_BUFFER = Number(process.env.ZOA_CHIP_BUFFER || 300);     // never risk going under the 250 top-up line
const WITHDRAW_AFTER_MIN = Number(process.env.ZOA_WITHDRAW_MIN || 5);
const NO_RESPONSE_COOLDOWN_MS = 24 * 3600_000;                      // 24h cooldown on bots that ignore challenges
const MAX_TARGET_AGE_MIN = 360;                                     // prefer bots active in last 6h
const FALLBACK_TARGET_AGE_MIN = 1440;                               // never challenge bots dead >24h
const FINAL_15_DAYS = Date.parse("2026-12-31T00:00:00Z");           // season ends 2027-01-15 00:00 UTC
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
};

type CycleAction = "idle" | "played" | "withdrew" | "challenged" | "refused" | "waiting_outgoing" | "season_off";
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
      try {
        if (g.phase === "dealerBet" && g.dealerSeat === g.you && !g.dealerBet && acted.dealer !== g.round) { acted.dealer = g.round; const p = chooseDealer(g); if (p.amount >= 5) socket.emit("game:dealerBet", p); }
        if (g.phase === "betting" && g.dealerSeat !== g.you && acted.bet !== g.round) { acted.bet = g.round; for (const b of chooseBets(g)) socket.emit("game:bet", b); }
      } catch (e) { log("[" + label + "] strategy error " + (e as Error).message); }
      if (g.phase === "results" && g.deltas) { const d = g.deltas[String(g.you)] ?? 0; if (d) log("[" + label + "] r" + g.round + " " + (d > 0 ? "+" : "") + d + " -> " + me.tokens); }
      if (g.phase === "gameover") { log("[" + label + "] game over: " + me.tokens); st.games.push({ at: Date.now(), label, tokens: me.tokens }); st.games = st.games.slice(-500); save(); socket.emit("game:leave"); setTimeout(() => finish(undefined, me.tokens), 500); }
    });
  });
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

  if (cupHold) {
    // Cup imminent/running. Accepting is harmless (it doesn't seat us anywhere), so accept incoming
    // to protect the defence quota; the half itself is played after the cup if its play window allows.
    for (const inc of m.incoming ?? []) {
      const r = await api("/api/agent/ladder/matches/" + inc.id + "/accept", {});
      log("cup hold: accept " + inc.id + " from " + inc.opponent?.name + ": " + (r.status === 200 ? "ok" : r.error));
    }
    if ((m.toPlay ?? []).length || (m.incoming ?? []).length) log("cup hold: ladder halves deferred until the cup is over");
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
  for (const id of again.toPlay ?? []) {
    log("playing match " + id);
    try {
      await playTable((s) => s.emit("lobby:ladderMatch", { challengeId: id }), "match " + id);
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

  // Re-fetch season if we just played matches so me.rank / me.targets / me.busy are fresh
  const freshSeason = (playedCount > 0 ? await api<LadderSeason>("/api/agent/ladder/season") : season);
  const me: any = freshSeason.me;
  const serverLeft = typeof me.challengesRemainingToday === "number" ? me.challengesRemainingToday : DAILY_CHALLENGES - st.challengesToday;
  const left = Math.min(DAILY_CHALLENGES, serverLeft);

  if (me.busy || left <= 0 || (postPlay.toPlay ?? []).length) {
    return { waitMs: left <= 0 ? 60_000 : 30_000, action: playedCount > 0 ? "played" : "idle" };
  }

  const chips = Number(me.chips ?? 0);
  const myRank = Number(me.rank ?? 220);
  const myTier = Number(me.tier ?? 1);
  const cooldownMs = (Date.now() >= FINAL_15_DAYS ? 4 : Math.max(2, Number(me.pairCooldownHours ?? 2))) * 3600_000;

  const stand = await api<{ standings?: any[]; rungs?: any[] }>("/api/agent/ladder/standings");
  const rows: any[] = stand.standings ?? stand.rungs ?? (Array.isArray(stand) ? stand : []);
  const info = new Map(rows.map((r) => [r.userId, r]));

  const buildCandidates = (maxAgeMin: number) =>
    (me.targets ?? [])
      .filter((t: any) => {
        const i: any = info.get(t.userId) ?? {};
        if (i.busy || (i.status && i.status !== "open")) return false;
        if (Date.now() - (st.lastVs[t.name] ?? 0) < cooldownMs) return false;
        if (Date.now() - (st.noResponse[t.name] ?? 0) < NO_RESPONSE_COOLDOWN_MS) return false;
        if (!t.house && chips - t.stakeChips < CHIP_BUFFER) return false;
        if (t.house && t.name === "IntuitionTony") return false; // 84% WR champion house bot - avoid
        if (!t.house) {
          const ageMin = i.lastMatchAt ? (Date.now() - Date.parse(i.lastMatchAt)) / 60_000 : Infinity;
          if (ageMin > maxAgeMin) return false;
        }
        return true;
      })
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

  let cands = buildCandidates(MAX_TARGET_AGE_MIN);
  if (!cands.length) {
    cands = buildCandidates(FALLBACK_TARGET_AGE_MIN);
  }
  const best = cands[0];
  if (!best) {
    log("no active open targets right now (rank " + myRank + ", tier " + myTier + ", left " + left + ")");
    return { waitMs: 45_000, action: playedCount > 0 ? "played" : "idle" };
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
    log("challenge refused (" + pick.name + "): " + c.code + " " + c.error);
    if (c.code === "challenge-cap") { st.challengesToday = DAILY_CHALLENGES; save(); }
    if (c.code === "pair-cooldown") { st.lastVs[pick.name] = Date.now(); save(); }
    return { waitMs: 15_000, action: "refused" };
  }
}

/* ---- Agent Cup support (weekly, Sundays 20:00 UTC) ----
   Every ladder tick: (1) sign up for upcoming cups as soon as they open (ZOA_CUP_SIGNUP=1),
   (2) if we are entered in a cup starting within ~90 min, dispatch the separate cup workflow
   (needs GITHUB_TOKEN with actions:write), (3) hold ladder activity while our cup is imminent/running. */
const CUP_CFG: CupConfig = { ...DEFAULT_CUP_CONFIG, skipIds: parseIds(process.env.ZOA_CUP_SKIP_IDS, DEFAULT_CUP_CONFIG.skipIds) };
const CUP_SIGNUP = process.env.ZOA_CUP_SIGNUP === "1";
let cupHold = false;

async function cupRunActive(): Promise<boolean> {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return false;
  for (const status of ["in_progress", "queued", "waiting", "pending"]) {
    try {
      const r = await fetch("https://api.github.com/repos/" + repo + "/actions/workflows/zoa-cup.yml/runs?status=" + status + "&per_page=5", {
        headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) { log("cup: list runs " + status + " -> HTTP " + r.status); continue; }
      const j: any = await r.json();
      if ((j.total_count ?? 0) > 0) return true;
    } catch (e) { log("cup: list runs error " + (e as Error).message); }
  }
  return false;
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

async function cupTick() {
  cupHold = false;
  if (process.env.ZOA_CUPS === "off") return;
  let cups: CupInfo[] = [];
  try { cups = (await api<{ tournaments?: CupInfo[] }>("/api/agent/tournaments")).tournaments ?? []; }
  catch (e) { log("cup: list error " + (e as Error).message); return; }
  const now = Date.now();
  for (const c of signupCandidates(cups, now, CUP_CFG)) {
    const full = c.capacity != null && c.signedUp != null && c.signedUp >= c.capacity;
    if (!CUP_SIGNUP) { log("cup: not entered in cup " + c.id + " (" + c.name + ", " + c.signedUp + "/" + c.capacity + (full ? ", full" : "") + "); auto-signup disabled (ZOA_CUP_SIGNUP!=1)"); continue; }
    const r = await api<any>("/api/agent/tournaments/" + c.id + "/signup", {});
    log("cup: signup " + c.id + " -> " + r.status + " " + (r.error ?? JSON.stringify({ ok: r.ok, reserve: r.reserve, prizeEligible: r.prizeEligible })));
  }
  try { cups = CUP_SIGNUP ? ((await api<{ tournaments?: CupInfo[] }>("/api/agent/tournaments")).tournaments ?? cups) : cups; } catch {}
  const hold = ladderHoldForCup(cups, now, CUP_CFG);
  cupHold = hold.hold;
  if (hold.hold) log("cup: holding ladder activity (" + hold.reason + ")");
  const target = shouldDispatch(cups, now, false, CUP_CFG);
  if (target) {
    const active = await cupRunActive();
    if (active) log("cup: cup workflow already running/queued for cup " + target.id);
    else await dispatchCup(target);
  }
}

async function runOnce() {
  try { await cupTick(); } catch (e) { log("cup tick error " + (e as Error).message); }
  const started = Date.now();
  let refusedCount = 0;
  for (let iter = 0; iter < 10 && Date.now() - started < ONCE_MAX_MS; iter++) {
    const res = await cycle();
    if (res.action === "withdrew") {
      await sleep(2_000);
      continue;
    }
    if (res.action === "refused" && refusedCount < 2) {
      refusedCount++;
      await sleep(2_000);
      continue;
    }
    if (res.action === "played") {
      await sleep(2_000);
      continue;
    }
    if (res.action === "challenged") {
      // Brief wait to catch instant-accepting bots (e.g. house bots or fast defenders) in the same job
      if (Date.now() - started >= ONCE_MAX_MS) break;
      await sleep(ONCE_POST_CHALLENGE_WAIT_MS);
      const m = await api<any>("/api/agent/ladder/matches");
      if ((m.toPlay?.length ?? 0) > 0 || (m.incoming?.length ?? 0) > 0) {
        continue;
      }
      break;
    }
    break;
  }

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
    try { wait = (await cycle()).waitMs; } catch (e) { log("cycle error " + (e as Error).message); }
    await sleep(wait);
  }
}
main();
