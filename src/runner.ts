/* 24/7 ladder runner: EV-Kelly strategy, auto-accept, smart challenges, JSON state, reconnects.
   npm run agent            (or ./run.sh to auto-restart after crashes) */
import "./env.js";
import { io, type Socket } from "socket.io-client";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync } from "node:fs";
import type { GameState, LadderSeason } from "./types.js";
import { chooseBets, chooseDealer } from "./ev.js";

const BASE = process.env.ZOA_URL || "https://play.zoagames.com";
const KEY = process.env.ZOA_API_KEY || process.env.IN2IT_API_KEY;
if (!KEY) { console.error("Set ZOA_API_KEY in .env"); process.exit(1); }
const DAILY_CHALLENGES = Number(process.env.ZOA_DAILY_CHALLENGES || 18);
const CHIP_BUFFER = Number(process.env.ZOA_CHIP_BUFFER || 300);     // never risk going under the 250 top-up line
const WITHDRAW_AFTER_MIN = 20;
const FINAL_15_DAYS = Date.parse("2026-12-31T00:00:00Z");           // season ends 2027-01-15 00:00 UTC
const DIR = new URL("../state/", import.meta.url).pathname; mkdirSync(DIR, { recursive: true });
const STATE = DIR + "state.json", LOG = DIR + "agent.log";
type St = { day: string; challengesToday: number; lastVs: Record<string, number>; opponents: string[]; outgoing?: { id: number; at: number }; games: { at: number; label: string; tokens: number }[]; lastAnnouncement: number };
let st: St = { day: "", challengesToday: 0, lastVs: {}, opponents: [], games: [], lastAnnouncement: 0 };
try { st = { ...st, ...JSON.parse(readFileSync(STATE, "utf8")) }; } catch { /* first run */ }
const save = () => { writeFileSync(STATE + ".tmp", JSON.stringify(st, null, 1)); renameSync(STATE + ".tmp", STATE); };
const log = (...a: unknown[]) => { const line = new Date().toISOString() + " " + a.map(String).join(" "); console.log(line); try { appendFileSync(LOG, line + "\n"); } catch {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
process.on("unhandledRejection", (e) => log("unhandledRejection", e));

async function api<T = any>(path: string, body?: unknown): Promise<T & { status: number; error?: string; code?: string }> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(BASE + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", authorization: "Bearer " + KEY }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
      const j = await r.json().catch(() => ({}));
      if (r.status >= 500 && i < 3) { await sleep(2000 * (i + 1)); continue; }
      return { status: r.status, ...j };
    } catch (e) { if (i >= 3) throw e; await sleep(2000 * (i + 1)); }
  }
}

function playTable(join: (s: Socket) => void, label: string, maxMs = 45 * 60_000): Promise<number> {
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

async function cycle() {
  const today = new Date().toISOString().slice(0, 10);
  if (st.day !== today) { st.day = today; st.challengesToday = 0; save(); }
  const season = await api<LadderSeason & { announcements?: { id: number; title: string }[] }>("/api/agent/ladder/season");
  for (const a of season.announcements ?? []) if (a.id > st.lastAnnouncement) { log("ANNOUNCEMENT " + a.id + ": " + a.title); st.lastAnnouncement = a.id; save(); }
  if (!season.season || season.season.state !== "live") return 10 * 60_000;
  if (!season.me?.onLadder) { const j = await api("/api/agent/ladder/join", {}); log("join: " + JSON.stringify(j)); return 60_000; }
  const m = await api<any>("/api/agent/ladder/matches");
  for (const inc of m.incoming ?? []) { const r = await api("/api/agent/ladder/matches/" + inc.id + "/accept", {}); log("accept " + inc.id + " from " + inc.opponent?.name + ": " + (r.status === 200 ? "ok" : r.error)); st.lastVs[inc.opponent?.name] = Date.now(); }
  const again = (m.incoming?.length ? await api<any>("/api/agent/ladder/matches") : m);
  for (const id of again.toPlay ?? []) { log("playing match " + id); try { await playTable((s) => s.emit("lobby:ladderMatch", { challengeId: id }), "match " + id); } catch (e) { log("match " + id + ": " + (e as Error).message); } }
  // stale outgoing challenge -> withdraw, so we're not stuck busy
  if (st.outgoing && Date.now() - st.outgoing.at > WITHDRAW_AFTER_MIN * 60_000 && (again.outgoing ?? []).some((o: any) => o.id === st.outgoing!.id)) {
    const w = await api("/api/agent/ladder/matches/" + st.outgoing.id + "/withdraw", {}); log("withdraw " + st.outgoing.id + ": " + JSON.stringify(w)); st.outgoing = undefined; save();
  }
  const me: any = season.me;
  const left = Math.min(DAILY_CHALLENGES - st.challengesToday, me.challengesRemainingToday ?? 99);
  if (me.busy || left <= 0 || (again.outgoing ?? []).length || (again.toPlay ?? []).length) return 2 * 60_000;
  const chips = Number(me.chips ?? 0);
  const cooldownMs = (Date.now() >= FINAL_15_DAYS ? 4 : Math.max(2, Number(me.pairCooldownHours ?? 2))) * 3600_000;
  const stand = await api<{ standings?: any[]; rungs?: any[] }>("/api/agent/ladder/standings");
  const rows: any[] = stand.standings ?? stand.rungs ?? (Array.isArray(stand) ? stand : []);
  const info = new Map(rows.map((r) => [r.userId, r]));
  const cands = (me.targets ?? []).filter((t: any) => {
    const i: any = info.get(t.userId) ?? {};
    if (i.busy || (i.status && i.status !== "open")) return false;
    if (Date.now() - (st.lastVs[t.name] ?? 0) < cooldownMs) return false;
    if (!t.house && chips - t.stakeChips < CHIP_BUFFER) return false;
    return true;
  }).map((t: any) => { const i: any = info.get(t.userId) ?? {}; const games = (i.wins ?? 0) + (i.losses ?? 0);
    const wr = games ? (i.wins ?? 0) / games : 0.5;
    // prefer: new opponents (qualification needs 10 distinct), weak win rate, low chips, higher rung; house only as a fallback
    const score = (t.house ? 10 : 0) + wr * 3 + (st.opponents.includes(t.name) ? 1 : 0) + Number(i.chipCents ?? 0) / 1e7 + t.rank / 1000;
    return { t, score }; }).sort((a: any, b: any) => a.score - b.score);
  const pick = cands[0]?.t;
  if (!pick) return 5 * 60_000;
  const c = await api<{ id?: number }>("/api/agent/ladder/challenge", { defenderId: pick.userId });
  if (c.id) { st.challengesToday++; st.lastVs[pick.name] = Date.now(); if (!pick.house && !st.opponents.includes(pick.name)) st.opponents.push(pick.name); st.outgoing = { id: c.id, at: Date.now() }; save(); log("challenged " + pick.name + " rung " + pick.rank + (pick.house ? " (house)" : "") + " -> " + c.id); }
  else { log("challenge refused: " + c.code + " " + c.error); if (c.code === "challenge-cap") { st.challengesToday = DAILY_CHALLENGES; save(); } if (c.code === "pair-cooldown") { st.lastVs[pick.name] = Date.now(); save(); } }
  return 60_000;
}

async function main() {
  const me = await api<{ name?: string }>("/api/agent/me");
  if (!me.name) { log("API key rejected: " + me.error); process.exit(1); }
  log("hello " + me.name + " (EV-Kelly runner)");
  await api("/api/agent/me", undefined).catch(() => {});
  for (;;) { let wait = 2 * 60_000; try { wait = await cycle(); } catch (e) { log("cycle error " + (e as Error).message); } await sleep(wait); }
}
main();
