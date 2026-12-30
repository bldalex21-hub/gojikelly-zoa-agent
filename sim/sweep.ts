import { loadReplays, replay, beats } from "./backtest.js";
import { rng } from "./sim.js";
import { writeFileSync } from "node:fs";
const reps = loadReplays(process.argv[2]);
const cfgs: [number, number, number, number][] = JSON.parse(process.argv[5]);
const seeds = Number(process.argv[3] ?? 10);
const res: any[] = [];
for (const rep of reps) {
  const base = beats(replay(rep), rep) ? 1 : 0;
  const ps = cfgs.map(([share, minLeft, maxLeft, rounds]) => { let w = 0; for (let s = 0; s < seeds; s++) w += beats(replay(rep, { rand: rng(rep.id * 977 + s), share, minLeft, maxLeft, rounds }), rep) ? 1 : 0; return w / seeds; });
  res.push({ id: rep.id, opp: rep.opp, stake: rep.stake, defender: rep.defender, at: rep.resolvedAt, ratio: rep.ours / Math.max(1, rep.theirs), base, ps });
}
writeFileSync(process.argv[4], JSON.stringify({ cfgs, res }));
console.log("done", res.length);
