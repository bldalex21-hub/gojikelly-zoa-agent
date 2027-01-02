import { loadReplays, replay, beats } from "./backtest.js";
import { rng } from "./sim.js";
import { readFileSync, writeFileSync } from "node:fs";
const reps = loadReplays(process.argv[2]).filter((r) => r.resolvedAt >= (process.argv[3] ?? ""));
const pub = new Map<string, any>((JSON.parse(readFileSync(process.argv[4], "utf8")).rows as any[]).map((r) => [r.name, r]));
const cfgs: any[] = JSON.parse(process.argv[5]);
const seeds = Number(process.argv[6] ?? 12);
const out: any[] = [];
for (const rep of reps) {
  const plain = replay(rep);
  const ps = cfgs.map((c) => { let w = 0; for (let s = 0; s < seeds; s++) w += beats(replay(rep, { ...c, rand: rng(rep.id * 131 + s) }), rep) ? 1 : 0; return w / seeds; });
  out.push({ id: rep.id, at: rep.resolvedAt, opp: rep.opp, stake: rep.stake, def: rep.defender, won: rep.won, pct: pub.get(rep.opp)?.chips?.percentile ?? null, X: rep.theirs / Math.max(1, plain), base: beats(plain, rep) ? 1 : 0, ps });
}
writeFileSync(process.argv[7], JSON.stringify({ cfgs, out }));
console.log("done", out.length);
