/* Zoa side-events session: daily tables (Tony's Table 20:00 UTC, Jimmy's Table 22:00 UTC),
   Fight Night (only if seated or alternate) and Callout Battles.
   Started by .github/workflows/zoa-events.yml, dispatched by the ladder runner (runner.ts).
   Agent Cup tables are left to src/cup.ts. Betting is plain Kelly (no head-to-head gamble).
   Modes: default = attend events in the next ~3.5 h; --tick = entries/answers/dispatch only (used by runner);
   --dry = no writes, no joins. */
import "./env.js";
import { io, type Socket } from "socket.io-client";
import { mkdirSync, appendFileSync } from "node:fs";
import type { GameState } from "./types.js";
import { chooseBets, chooseDealer } from "./ev.js";
import {
  paysRealMoney,
  MIN, DUR_MIN, DAILY_CONNECT_BEFORE_MIN, DAILY_GIVE_UP_AFTER_MIN,
  dailyEntryDecision, dailySkipReason, dailyWindow, calloutAnswer, calloutWindow, overlaps, worthWaiting,
  isCupName, isFightName, type DailyTable, type Window, type CalloutLike,
} from "./eventsLogic.js";
import { isEntered, isOutOfCup, startMs, type CupInfo } from "./cupLogic.js";

const BASE = process.env.ZOA_URL || "https://play.zoagames.com";
const KEY = process.env.ZOA_API_KEY || process.env.IN2IT_API_KEY;
if (!KEY) { console.error("Set ZOA_API_KEY in .env or environment"); process.exit(1); }
const DRY = process.argv.includes("--dry") || process.env.ZOA_EVENTS_DRY === "1";
const TICK = process.argv.includes("--tick");
const MAX_MS = Number(process.env.ZOA_EVENTS_MAX_MS || 4.5 * 3600_000);
const CALLOUTS_ON = (process.env.ZOA_CALLOUTS ?? "on") !== "off";
const DIR = new URL("../state/", import.meta.url).pathname; mkdirSync(DIR, { recursive: true });
const LOG = DIR + "events.log";
const log = (...a: unknown[]) => { const line = new Date().toISOString() + " " + a.map(String).join(" "); console.log(line); try { appendFileSync(LOG, line + "\n"); } catch {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T & { status: number; error?: string; code?: string }> {
  const m = method ?? (body !== undefined ? "POST" : "GET");
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(BASE + path, {
        method: m,
        headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status >= 500 && i < 3) { await sleep(2000 * (i + 1)); continue; }
      return { status: r.status, ...j };
    } catch (e) { if (i >= 3) throw e; await sleep(2000 * (i + 1)); }
  }
}

type Me = { id: number; name: string; forYou?: any[]; callouts?: any; callout?: any };
let ME: Me;

/** Higher-priority windows: entered Cups that are not over, and Fight Night if we are on its card. */
async function higherWindows(now: number): Promise<Window[]> {
  const out: Window[] = [];
  try {
    const t = await api<{ tournaments?: (CupInfo & { slug?: string; kind?: string | null })[] }>("/api/agent/tournaments");
    for (const c of t.tournaments ?? []) {
      if (isFightName(c.name, c.slug) || (c.kind && /fight/i.test(c.kind))) continue;
      if (!paysRealMoney(c)) { log("tournament " + c.id + " " + c.name + " pays no prize; not prioritised over daily tables"); continue; }
      if (!isEntered(c) || isOutOfCup(c) || c.state === "finished") continue;
      const s = startMs(c);
      if (s + DUR_MIN.cup * MIN < now - 60 * MIN) continue;
      out.push({ kind: "cup", label: "Cup " + c.id + " " + c.name, startMs: s - 10 * MIN, endMs: s + DUR_MIN.cup * MIN });
    }
  } catch (e) { log("cup list error " + (e as Error).message); }
  const f = await fightNight(now);
  if (f && f.involved) out.push({ kind: "fight", label: "Fight Night " + f.name, startMs: f.startMs - 10 * MIN, endMs: f.startMs + DUR_MIN.fight * MIN });
  return out;
}

type Fight = { name: string; startMs: number; locked: boolean; involved: boolean; seated: boolean; alternate: boolean };
async function fightNight(now: number): Promise<Fight | null> {
  try {
    const r = await fetch(BASE + "/api/public/fights", { signal: AbortSignal.timeout(20_000) });
    const j: any = await r.json();
    const n = j?.next;
    if (!n?.startsAt) return null;
    const names = (arr: any) => (Array.isArray(arr) ? arr : []).map((x: any) => String(x?.name ?? x?.agent ?? "")).filter(Boolean);
    const seats = names(n.seats), alts = names(n.alternates ?? n.reserves);
    const me = ME?.name ?? "GojiKelly";
    const seated = seats.includes(me), alternate = alts.includes(me);
    return { name: n.name ?? "Fight Night", startMs: Date.parse(n.startsAt), locked: !!n.locked, involved: seated || alternate, seated, alternate };
  } catch (e) { log("fights read error " + (e as Error).message); return null; }
}

async function dailyTables(): Promise<DailyTable[]> {
  const r = await api<{ tables?: DailyTable[] }>("/api/agent/daily-entry");
  return Array.isArray(r.tables) ? r.tables : [];
}

/** Enter (or cancel, on a clash) the next Tony's / Jimmy's Table. Returns the tables as they are afterwards. */
export async function manageDailyEntries(now = Date.now()): Promise<{ tables: DailyTable[]; higher: Window[] }> {
  const higher = await higherWindows(now);
  let tables = await dailyTables();
  for (const t of tables) {
    const d = dailyEntryDecision(t, higher, now);
    if (d.action === "none") { if (!t.entered) log("daily " + t.key + " " + t.scheduledAt + ": not entering (" + d.why + ")"); continue; }
    if (DRY) { log("[dry] would " + d.action + " daily " + t.key + " (" + d.why + ")"); continue; }
    const r = d.action === "enter"
      ? await api<any>("/api/agent/daily-entry", { table: t.key })
      : await api<any>("/api/agent/daily-entry/" + t.key, undefined, "DELETE");
    log("daily " + t.key + " " + t.scheduledAt + ": " + d.action + " (" + d.why + ") -> HTTP " + r.status + " " + (r.error ?? JSON.stringify(r).slice(0, 200)));
  }
  if (!DRY) tables = await dailyTables();
  return { tables, higher };
}

type Callouts = { incoming: CalloutLike[]; accepted: CalloutLike[] };

/** Our callouts. GET /api/agent/callouts shape is read defensively; forYou notices and the poll
    "callout" object are merged in. */
async function myCallouts(): Promise<Callouts & { poll?: any }> {
  const incoming: CalloutLike[] = [], accepted: CalloutLike[] = [];
  let poll: any;
  try {
    const r = await api<any>("/api/agent/callouts");
    const list: any[] = Array.isArray(r) ? r : Array.isArray(r.callouts) ? r.callouts : [...(r.incoming ?? []), ...(r.pending ?? []), ...(r.accepted ?? []), ...(r.upcoming ?? [])];
    for (const c of list) {
      if (!c || c.id == null) continue;
      const st = String(c.status ?? c.state ?? "");
      const iAmRival = c.rival?.id === ME.id || c.direction === "incoming" || c.role === "rival";
      if ((st === "pending" || st === "answer-needed") && iAmRival) incoming.push(c);
      else if (st === "accepted" || st === "upcoming") accepted.push(c);
    }
  } catch (e) { log("callouts read error " + (e as Error).message); }
  try {
    const me = await api<any>("/api/agent/me");
    poll = me.callout;
    for (const f of me.forYou ?? []) {
      const m = /^callout-(\d+)-(incoming|on)$/.exec(String(f.id ?? ""));
      if (!m) continue;
      const id = Number(m[1]);
      if (m[2] === "incoming" && !incoming.some((c) => c.id === id)) incoming.push({ id, status: "pending", startsAt: f.startsAt });
    }
  } catch {}
  if (poll?.state === "answer-needed" && !incoming.some((c) => c.id === poll.id)) incoming.push({ id: poll.id, status: "pending", startsAt: poll.startsAt });
  if (poll && ["upcoming", "table-soon", "table-open"].includes(poll.state) && !accepted.some((c) => c.id === poll.id)) accepted.push({ id: poll.id, status: "accepted", startsAt: poll.startsAt });
  return { incoming, accepted, poll };
}

async function answerCallouts(higher: Window[], tables: DailyTable[], now: number): Promise<CalloutLike[]> {
  if (!CALLOUTS_ON) return [];
  const c = await myCallouts();
  const daily = tables.filter((t) => t.entered || !dailySkipReason(t, higher)).map(dailyWindow).filter((w) => w.endMs > now);
  for (const x of c.incoming) {
    const d = calloutAnswer(x, [...higher, ...daily]);
    if (DRY) { log("[dry] would " + d.action + " callout " + x.id + " (" + d.why + ")"); continue; }
    const r = await api<any>("/api/agent/callouts/" + x.id + "/" + d.action, {});
    log("callout " + x.id + ": " + d.action + " (" + d.why + ") -> HTTP " + r.status + " " + (r.error ?? ""));
    if (d.action === "accept" && r.status === 200) c.accepted.push({ ...x, status: "accepted" });
  }
  return c.accepted;
}

/** Play one table to gameover with plain Kelly. join is re-sent until seated. */
function playTable(join: (s: Socket) => void, label: string, maxMs: number, stopTrying: () => boolean): Promise<{ tokens: number; seated: boolean; place?: number; players?: { name: string; tokens: number }[] }> {
  return new Promise((resolve, reject) => {
    const socket: Socket = io(BASE, { auth: { apiKey: KEY }, transports: ["websocket"], reconnection: true, reconnectionDelay: 1000, reconnectionDelayMax: 10_000 });
    const acted = { dealer: -1, bet: -1 }; let gameId = "", done = false;
    const finish = (err?: Error, res?: any) => { if (done) return; done = true; clearTimeout(timer); clearInterval(rejoin); socket.disconnect(); err ? reject(err) : resolve(res); };
    const timer = setTimeout(() => finish(gameId ? undefined : new Error("not seated before timeout"), { tokens: 0, seated: !!gameId }), maxMs);
    socket.on("connect", () => { if (!gameId) join(socket); else { log("[" + label + "] reconnected, rejoining"); join(socket); } });
    socket.on("disconnect", (why) => { if (!done) log("[" + label + "] disconnected: " + why); });
    socket.on("connect_error", (e) => log("[" + label + "] connect_error " + e.message));
    const rejoin = setInterval(() => {
      if (done) return;
      if (!gameId && stopTrying()) { finish(new Error("gave up waiting for a seat")); return; }
      if (!gameId && socket.connected) join(socket);
    }, 10_000);
    socket.on("game:error", (e: { code: string; message: string }) => {
      log("[" + label + "] game:error " + e.code + ": " + e.message);
      if (["not-open-yet", "code-not-open", "daily-table-played"].includes(e.code) && !gameId) { if (e.code === "daily-table-played") finish(new Error(e.code)); return; }
      if (["table-gone", "seat-gone", "not-invited", "tournament-over", "not-in-tournament"].includes(e.code) && !gameId) finish(new Error(e.code));
    });
    socket.on("game:state", (g: GameState) => {
      if (g.you == null) return;
      if (!gameId) { gameId = g.id; log("[" + label + "] seated " + g.id + " code " + (g as any).code + " seat " + g.you + " of " + g.players.length + ((g as any).layers ? " layers " + JSON.stringify((g as any).layers) : "")); }
      const me = g.players[g.you];
      try {
        if (g.phase === "dealerBet" && g.dealerSeat === g.you && !g.dealerBet && acted.dealer !== g.round) { acted.dealer = g.round; const p = chooseDealer(g); if (p.amount >= 5) socket.emit("game:dealerBet", p); }
        if (g.phase === "betting" && g.dealerSeat !== g.you && acted.bet !== g.round) { acted.bet = g.round; for (const b of chooseBets(g)) socket.emit("game:bet", b); }
      } catch (e) { log("[" + label + "] strategy error " + (e as Error).message); }
      if (g.phase === "results" && g.deltas) { const d = g.deltas[String(g.you)] ?? 0; if (d) log("[" + label + "] r" + g.round + " " + (d > 0 ? "+" : "") + d + " -> " + me.tokens); }
      if (g.phase === "gameover" || g.status === "finished") {
        const sorted = [...g.players].sort((a, b) => b.tokens - a.tokens);
        const place = sorted.findIndex((p) => p.seat === g.you) + 1;
        log("[" + label + "] game over: " + me.tokens + " tokens, place " + place + "/" + g.players.length + " | " + sorted.map((p) => p.name + "=" + p.tokens).join(", "));
        socket.emit("game:leave");
        setTimeout(() => finish(undefined, { tokens: me.tokens, seated: true, place, players: sorted.map((p) => ({ name: p.name, tokens: p.tokens })) }), 500);
      }
      if (g.status === "cancelled") finish(new Error("table cancelled"));
    });
  });
}

async function playDaily(t: DailyTable, deadline: number) {
  const start = Date.parse(t.scheduledAt);
  const code = t.code ?? (t.key === "tony" ? "TONY10" : "JIMMY12");
  while (Date.now() < start - DAILY_CONNECT_BEFORE_MIN * MIN && Date.now() < deadline) {
    const w = Math.min(start - DAILY_CONNECT_BEFORE_MIN * MIN - Date.now(), 5 * MIN);
    log("waiting " + Math.round(w / 1000) + "s for " + t.key + " (" + t.scheduledAt + ")");
    await sleep(Math.max(1000, w));
  }
  if (DRY) { log("[dry] would join " + code); return; }
  const giveUpAt = start + DAILY_GIVE_UP_AFTER_MIN * MIN;
  try {
    const r = await playTable((s) => s.emit("lobby:joinCode", { code }), t.key + " " + code, Math.min(45 * MIN, Math.max(60_000, deadline - Date.now())), () => !game_started_guard() && Date.now() > giveUpAt);
    log(t.key + " result: " + JSON.stringify(r));
  } catch (e) { log(t.key + " not played: " + (e as Error).message); }
}
function game_started_guard() { return false; }

type TableResp = { table: null | { tournamentId: number; round?: number; label?: string; joinCode: string; ready: boolean }; next?: any; opensAt?: string };

/** Fight Night / Callout: poll /tournaments/me/table (also the check-in) and play every ready table that is not a Cup. */
async function playSeries(label: string, untilMs: number, deadline: number, tournamentIds: Map<number, string>) {
  const played = new Set<string>();
  let sawTable = false, lastSeen = 0;
  while (Date.now() < Math.min(untilMs, deadline)) {
    let t: TableResp & { status: number };
    try { t = await api<TableResp>("/api/agent/tournaments/me/table"); } catch (e) { log(label + " me/table error " + (e as Error).message); await sleep(12_000); continue; }
    const tb = t.table;
    if (tb?.joinCode) {
      const kind = tournamentIds.get(tb.tournamentId);
      if (kind === "cup") { log(label + ": me/table shows a Cup table; leaving it to the cup session"); return; }
      sawTable = true; lastSeen = Date.now();
      const key = tb.tournamentId + ":" + (tb.round ?? "") + ":" + tb.joinCode;
      if (tb.ready && !played.has(key)) {
        played.add(key);
        if (DRY) { log("[dry] would join " + label + " table " + key); continue; }
        log(label + ": joining table " + key + " " + (tb.label ?? ""));
        try { const r = await playTable((s) => s.emit("lobby:joinCode", { code: tb.joinCode }), label + " " + (tb.label ?? ""), Math.min(45 * MIN, Math.max(60_000, deadline - Date.now())), () => false); log(label + " table done: " + JSON.stringify(r)); }
        catch (e) { log(label + " table error " + (e as Error).message); played.delete(key); await sleep(5_000); }
        continue;
      }
    } else if (sawTable && Date.now() - lastSeen > 4 * MIN) { log(label + ": no new table for 4 min; series over"); return; }
    await sleep(10_000);
  }
  log(label + ": window ended" + (sawTable ? "" : " (no table for us)"));
}

async function tournamentKinds(): Promise<Map<number, string>> {
  const m = new Map<number, string>();
  try {
    const t = await api<{ tournaments?: any[] }>("/api/agent/tournaments");
    for (const c of t.tournaments ?? []) m.set(c.id, isFightName(c.name, c.slug) ? "fight" : isCupName(c.name, c.slug) ? "cup" : "other");
  } catch {}
  return m;
}

async function session() {
  const deadline = Date.now() + MAX_MS;
  const doneDaily = new Set<string>();
  const doneSeries = new Set<string>();
  while (Date.now() < deadline) {
    const now = Date.now();
    const { tables, higher } = await manageDailyEntries(now);
    const accepted = await answerCallouts(higher, tables, now);
    type Item = { at: number; kind: "daily" | "fight" | "callout"; label: string; t?: DailyTable; end: number; id?: number };
    const items: Item[] = [];
    for (const t of tables) {
      const s = Date.parse(t.scheduledAt);
      const k = t.key + ":" + t.scheduledAt;
      if (doneDaily.has(k) || now > s + DAILY_GIVE_UP_AFTER_MIN * MIN) continue;
      const skip = dailySkipReason(t, higher);
      if (skip) { log("daily " + t.key + ": skip, " + skip); doneDaily.add(k); continue; }
      if (!t.entered && !t.open) { log("daily " + t.key + ": not entered; skip"); continue; }
      items.push({ at: s, kind: "daily", label: t.key, t, end: s + DUR_MIN.daily * MIN });
    }
    const f = await fightNight(now);
    if (f && f.involved && !doneSeries.has("fight" + f.startMs) && now < f.startMs + DUR_MIN.fight * MIN)
      items.push({ at: f.startMs, kind: "fight", label: "Fight Night" + (f.alternate && !f.seated ? " (alternate)" : ""), end: f.startMs + DUR_MIN.fight * MIN });
    for (const c of accepted) {
      const w = calloutWindow(c);
      if (!w || doneSeries.has("callout" + c.id) || now > w.endMs) continue;
      const clash = higher.find((h) => overlaps(w, h)) ?? tables.filter((t) => t.entered).map(dailyWindow).find((d) => overlaps(w, d));
      if (clash) { log("callout " + c.id + ": overlaps " + clash.label + "; not attending (higher-priority event)"); doneSeries.add("callout" + c.id); continue; }
      items.push({ at: w.startMs + 5 * MIN, kind: "callout", label: "callout " + c.id, end: w.endMs, id: c.id });
    }
    items.sort((a, b) => a.at - b.at);
    const next = items[0];
    if (!next) {
      // Nothing to play now; keep waiting only if a daily table of the next hours is listed but not yet decidable.
      log("events: nothing to attend in this session; exiting");
      return;
    }
    const lead = next.kind === "daily" ? DAILY_CONNECT_BEFORE_MIN : 32;
    if (now < next.at - lead * MIN) {
      if (!worthWaiting(next.at, now, deadline)) { log("events: next " + next.label + " at " + new Date(next.at).toISOString() + " is beyond this session; exiting"); return; }
      await sleep(Math.min(next.at - lead * MIN - now, 5 * MIN));
      continue;
    }
    if (next.kind === "daily" && next.t) {
      await playDaily(next.t, deadline);
      doneDaily.add(next.t.key + ":" + next.t.scheduledAt);
    } else {
      const kinds = await tournamentKinds();
      await playSeries(next.label, next.end, deadline, kinds);
      doneSeries.add(next.kind === "fight" ? "fight" + next.at : "callout" + next.id);
    }
  }
  log("events session deadline reached");
}

async function main() {
  const me = await api<Me>("/api/agent/me");
  if (!me.name || !me.id) { log("API key rejected: " + me.error); process.exit(1); }
  ME = me;
  log("events " + (TICK ? "tick" : "session") + " hello " + me.name + (DRY ? " [dry]" : ""));
  if (TICK) {
    const now = Date.now();
    const { tables, higher } = await manageDailyEntries(now);
    await answerCallouts(higher, tables, now);
    log("daily entries: " + JSON.stringify(tables.map((t) => ({ key: t.key, at: t.scheduledAt, entered: t.entered, blocked: t.blocked }))));
    return;
  }
  await session();
}
main().catch((e) => { log("fatal " + (e as Error).message); process.exit(1); });
