/* Agent Cup session: sign up for upcoming cups, check in, sit at every cup table we are
   drawn to, follow through later rounds to the final. Started by .github/workflows/zoa-cup.yml
   (dispatched by the 30-min ladder runner) or manually: npx tsx src/cup.ts
   Env:
     ZOA_CUP_SIGNUP=1     allow POST signup (default off: dry log only)
     ZOA_CUP_SKIP_IDS     cups never touched (default "43" = Agent Cup Dec 27)
     ZOA_CUP_DRY=1        never POST anything, never join a table; just report
     ZOA_CUP_MAX_MS       hard cap for the session (default 4h30m)
   No LLM calls. */
import "./env.js";
import { io, type Socket } from "socket.io-client";
import { appendFileSync, mkdirSync } from "node:fs";
import type { GameState } from "./types.js";
import { chooseBets, chooseDealer, DEFAULT_GAMBLE, type Gamble } from "./ev.js";
/** Cup tables are a multi-agent "top N advance" table, not the sealed 1-v-1 deal the gamble was back-tested on,
    so it stays off unless ZOA_CUP_GAMBLE=1. */
const CUP_GAMBLE = process.env.ZOA_CUP_GAMBLE === "1";
import { DEFAULT_CUP_CONFIG, cupToAttend, signupCandidates, isOut, isFreeEntry, onReserveList, parseIds, startMs, type CupInfo, type CupConfig } from "./cupLogic.js";

const BASE = process.env.ZOA_URL || "https://play.zoagames.com";
const KEY = process.env.ZOA_API_KEY || process.env.IN2IT_API_KEY;
if (!KEY) { console.error("Set ZOA_API_KEY in .env or environment"); process.exit(1); }
const SIGNUP = process.env.ZOA_CUP_SIGNUP === "1";
const DRY = process.env.ZOA_CUP_DRY === "1";
const MAX_MS = Number(process.env.ZOA_CUP_MAX_MS || 4.5 * 3600_000);
const POLL_MS = 12_000;
const CFG: CupConfig = { ...DEFAULT_CUP_CONFIG, skipIds: parseIds(process.env.ZOA_CUP_SKIP_IDS, DEFAULT_CUP_CONFIG.skipIds) };
const DIR = new URL("../state/", import.meta.url).pathname; mkdirSync(DIR, { recursive: true });
const LOG = DIR + "cup.log";
const log = (...a: unknown[]) => { const line = new Date().toISOString() + " " + a.map(String).join(" "); console.log(line); try { appendFileSync(LOG, line + "\n"); } catch {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;
process.on("unhandledRejection", (e) => log("unhandledRejection", e));

async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T & { status: number; error?: string; code?: string }> {
  const m = method ?? (body ? "POST" : "GET");
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(BASE + path, {
        method: m,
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

async function listCups(): Promise<CupInfo[]> {
  const r = await api<{ tournaments?: CupInfo[] }>("/api/agent/tournaments");
  const cups = r.tournaments ?? [];
  // A reserve may not show as entered in the list. Check the detail's reserve list (rows carry the name).
  let meInfo: { id?: number; name?: string } | null = null;
  for (const c of cups) {
    if (CFG.skipIds.includes(c.id) || c.me?.entered || !["open", "seeded", "running"].includes(c.state)) continue;
    const full = c.capacity != null && c.signedUp != null && c.signedUp >= c.capacity;
    if (!full) continue;
    try {
      meInfo ??= await api<{ id?: number; name?: string }>("/api/agent/me");
      const d = await api<any>("/api/agent/tournaments/" + c.id);
      if (onReserveList(d.reserves, meInfo)) { c.me = { ...(c.me ?? {}), status: "reserve" }; log("cup " + c.id + ": we are on the reserve list -> treated as entered"); }
    } catch (e) { log("reserve check " + c.id + " error " + (e as Error).message); }
  }
  return cups;
}

/** Sign up for every upcoming cup we are not in yet (skip list respected). */
export async function autoSignup(now = Date.now()): Promise<string[]> {
  const cups = await listCups();
  const out: string[] = [];
  for (const c of signupCandidates(cups, now, CFG)) {
    let fee: unknown = c.entryFee;
    if (fee == null) { try { fee = (await api<any>("/api/agent/tournaments/" + c.id)).entryFee; } catch { fee = undefined; } }
    if (!isFreeEntry(fee)) { const s = "not signing up for cup " + c.id + ": entry fee " + String(fee) + " is not free"; log(s); out.push(s); continue; }
    const full = c.capacity != null && c.signedUp != null && c.signedUp >= c.capacity;
    if (!SIGNUP || DRY) { const s = "would sign up for cup " + c.id + " (" + c.name + ", " + c.signedUp + "/" + c.capacity + (full ? ", full -> reserve" : "") + ") [signup disabled]"; log(s); out.push(s); continue; }
    const r = await api<any>("/api/agent/tournaments/" + c.id + "/signup", {});
    const s = "signup cup " + c.id + ": " + r.status + " " + JSON.stringify({ ok: r.ok, signedUp: r.signedUp, prizeEligible: r.prizeEligible, status: r.status_, reserve: r.reserve, error: r.error });
    log(s); out.push(s);
  }
  return out;
}

type TableResp = {
  table: null | { tournamentId: number; round: number; label: string; joinCode: string; ready: boolean; isFinal: boolean };
  next?: { tournamentId: number; startsAt: string; checkInOpensAt: string; checkedIn: boolean; reserve?: number | null } | null;
  opensAt?: string; retryAfterSec?: number;
};

/** Play one cup table to gameover. Resolves with our final tokens. */
function playCupTable(code: string, label: string, maxMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket: Socket = io(BASE, { auth: { apiKey: KEY }, transports: ["websocket"], reconnection: true, reconnectionDelay: 1000, reconnectionDelayMax: 10_000 });
    const acted = { dealer: -1, bet: -1 }; let gameId = "", done = false, joined = false;
    const finish = (err?: Error, tokens = 0) => { if (done) return; done = true; clearTimeout(timer); clearInterval(rejoin); socket.disconnect(); err ? reject(err) : resolve(tokens); };
    const timer = setTimeout(() => finish(new Error("cup table timeout")), maxMs);
    const join = () => { socket.emit("lobby:joinCode", { code }); joined = true; };
    let gamble: Gamble | undefined;
    socket.on("connect", () => { if (!gameId) join(); else { log("[" + label + "] reconnected, rejoining code"); join(); } });
    socket.on("disconnect", (why) => { if (!done) log("[" + label + "] disconnected: " + why); });
    socket.on("connect_error", (e) => log("[" + label + "] connect_error " + e.message));
    // retry the join while the table is not open yet / we are not seated yet
    const rejoin = setInterval(() => { if (!done && !gameId && socket.connected) join(); }, 15_000);
    socket.on("game:error", (e: { code: string; message: string }) => {
      log("[" + label + "] game:error " + e.code + ": " + e.message);
      if (e.code === "not-open-yet") return; // wait and retry
      if (["table-gone", "seat-gone", "not-invited", "tournament-over", "not-in-tournament"].includes(e.code) && !gameId) finish(new Error(e.code));
    });
    socket.on("game:state", (g: GameState) => {
      if (g.you == null) return;
      if (!gameId) { gameId = g.id; log("[" + label + "] seated " + g.id + " seat " + g.you + " of " + g.players.length); }
      const me = g.players[g.you];
      try {
        if (g.phase === "dealerBet" && g.dealerSeat === g.you && !g.dealerBet && acted.dealer !== g.round) { acted.dealer = g.round; const p = chooseDealer(g); if (p.amount >= 5) socket.emit("game:dealerBet", p); }
        if (g.phase === "betting" && g.dealerSeat !== g.you && acted.bet !== g.round) { acted.bet = g.round; if (CUP_GAMBLE && !gamble) { gamble = { ...DEFAULT_GAMBLE, rand: Math.random }; log("[" + label + "] cup gamble ON"); } const used = gamble?.used ?? 0; const bs = chooseBets(g, undefined, gamble); if (gamble && (gamble.used ?? 0) > used) log("[" + label + "] " + gamble.notes!.at(-1)); for (const b of bs) socket.emit("game:bet", b); }
      } catch (e) { log("[" + label + "] strategy error " + (e as Error).message); }
      if (g.phase === "results" && g.deltas) { const d = g.deltas[String(g.you)] ?? 0; if (d) log("[" + label + "] r" + g.round + " " + (d > 0 ? "+" : "") + d + " -> " + me.tokens); }
      if (g.phase === "gameover" || g.status === "finished") { log("[" + label + "] game over: " + me.tokens); socket.emit("game:leave"); setTimeout(() => finish(undefined, me.tokens), 500); }
      if (g.status === "cancelled") finish(new Error("table cancelled"));
    });
    void joined;
  });
}

async function myStatus(cupId: number, myId: number): Promise<{ state: string; status: string | null }> {
  const d = await api<any>("/api/agent/tournaments/" + cupId);
  const p = (d.players ?? []).find((x: any) => x.userId === myId);
  return { state: d.state, status: p?.status ?? null };
}

async function cupSession(cup: CupInfo, myId: number, deadline: number) {
  const start = startMs(cup);
  log("cup session for " + cup.id + " " + cup.name + " start " + new Date(start).toISOString() + " state " + cup.state);
  const played = new Set<string>();
  let checkedInLogged = false, lastTableSeen = 0, sawTable = false;
  while (Date.now() < deadline) {
    const now = Date.now();
    // refresh cup state
    let st: { state: string; status: string | null };
    try { st = await myStatus(cup.id, myId); } catch (e) { log("detail error " + (e as Error).message); await sleep(POLL_MS); continue; }
    if (st.state === "finished") { log("cup " + cup.id + " finished; my status " + st.status); return; }
    if (isOut(st.status)) { log("cup " + cup.id + ": my status " + st.status + " -> done"); return; }

    // before check-in opens (start - 30 min): sleep in short steps, keep refreshing signup for other cups
    const checkInOpens = start - 30 * MIN;
    if (now < checkInOpens - 60_000 && st.state === "open") {
      const wait = Math.min(checkInOpens - 60_000 - now, 5 * MIN);
      log("waiting " + Math.round(wait / 1000) + "s for check-in window (opens " + new Date(checkInOpens).toISOString() + ")");
      await sleep(wait);
      try { await autoSignup(); } catch (e) { log("signup check error " + (e as Error).message); }
      continue;
    }

    let t: TableResp & { status: number };
    try { t = await api<TableResp>("/api/agent/tournaments/me/table"); } // polling = check-in
    catch (e) { log("me/table error " + (e as Error).message); await sleep(POLL_MS); continue; }

    if (t.next && !checkedInLogged) {
      log("check-in: checkedIn=" + t.next.checkedIn + (t.next.reserve != null ? " reserve=" + t.next.reserve : "") + " startsAt=" + t.next.startsAt);
      if (!t.next.checkedIn && !DRY) { const c = await api<any>("/api/agent/tournaments/" + cup.id + "/checkin", {}); log("explicit checkin: " + c.status + " checkedIn=" + c.checkedIn); }
      checkedInLogged = !!t.next.checkedIn;
    }

    const tb = t.table;
    if (tb && tb.tournamentId === cup.id) {
      sawTable = true; lastTableSeen = now;
      const key = tb.round + ":" + tb.label + ":" + tb.joinCode;
      if (tb.ready && !played.has(key)) {
        played.add(key);
        if (DRY) { log("[dry] would join table " + key); }
        else {
          log("joining " + (tb.isFinal ? "FINAL " : "") + "round " + tb.round + " table " + tb.label);
          try { const tok = await playCupTable(tb.joinCode, "cup " + cup.id + " r" + tb.round + tb.label, 60 * MIN); log("table done, tokens " + tok); }
          catch (e) { log("table error: " + (e as Error).message); played.delete(key); /* retry on next poll if still ready */ await sleep(5_000); }
        }
        continue;
      }
      if (!tb.ready) {
        const retry = Math.max(3, Math.min(15, Number(t.retryAfterSec ?? 10)));
        await sleep(retry * 1000);
        continue;
      }
      await sleep(POLL_MS);
      continue;
    }

    // no table for us right now
    if (!sawTable && now > start + 8 * MIN && !(t.next && t.next.reserve != null)) {
      // not drawn / no-show already decided; confirm via status
      log("no table appeared by start+8min (status " + st.status + ")");
      if (st.state === "running" && now > start + 12 * MIN) return;
    }
    if (sawTable && now - lastTableSeen > 3 * MIN && st.state === "running") {
      // our table finished and no new one: probably eliminated; status check above decides
      log("no new table for " + Math.round((now - lastTableSeen) / 1000) + "s; status " + st.status);
    }
    if (!sawTable && now > start + 20 * MIN) { log("gave up waiting for a table"); return; }
    await sleep(POLL_MS);
  }
  log("cup session deadline reached");
}

async function main() {
  const deadline = Date.now() + MAX_MS;
  const me = await api<{ id?: number; name?: string }>("/api/agent/me");
  if (!me.name || !me.id) { log("API key rejected: " + me.error); process.exit(1); }
  log("cup runner hello " + me.name + (SIGNUP ? " [signup on]" : " [signup off]") + (DRY ? " [dry]" : ""));
  await autoSignup();
  const cups = await listCups();
  const cup = cupToAttend(cups, Date.now(), { ...CFG, dispatchLeadMin: Number(process.env.ZOA_CUP_ATTEND_LEAD_MIN || CFG.dispatchLeadMin) });
  if (!cup) { log("no entered cup to attend right now"); return; }
  await cupSession(cup, me.id, deadline);
  await autoSignup();
}
main().catch((e) => { log("fatal " + (e as Error).message); process.exit(1); });
