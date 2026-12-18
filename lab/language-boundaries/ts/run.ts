/** One run of one boundary from the shell: `node run.ts b1|b2|b3 [--summary]`. The edit-cycle probe uses --summary. */
import { readFileSync } from "node:fs";
import { FIXTURE, PLENUM, ENGINE } from "./paths.ts";
import { runB1, runB2, runB3 } from "./boundaries.ts";
import { Engine, sha256 } from "./pesr.ts";
import { RULES } from "./rules.ts";

const which = process.argv[2] ?? "b1";
const summary = process.argv.includes("--summary") || process.argv.includes("--summary-only");
const summaryOnly = process.argv.includes("--summary-only");
const snapshot = JSON.parse(readFileSync(FIXTURE, "utf8"));
const bytes = new Uint8Array(readFileSync(PLENUM));
let out: any = {};
if (summaryOnly) {}
else if (which === "b1") out = await runB1(snapshot, bytes);
else {
  const engine = new Engine(ENGINE);
  const plenum = { sha: sha256(bytes), bytes };
  out = which === "b2" ? await runB2(snapshot, plenum, engine.rpc) : await runB3(snapshot, plenum, engine.rpc);
  (out as any).childPeakRssKiB = engine.peakRssKiB();
  await engine.close();
}
if (summary) {
  // The compiled/edited rule's own verdict (not the fixed 3-vs-4 fork): one line an engineer reads after a save.
  const { elementsOf, rawNearOf, run } = await import("./kernel.ts");
  const r = run(elementsOf(snapshot), rawNearOf(snapshot.issues), 6034271, 1, RULES);
  const ret = r.sides.find((s) => s.name === "return")!;
  console.log(`autoJoinGapIn=${r.autoJoinGapIn} return.end=${ret.end.kind} return.bounds=${JSON.stringify(ret.bounds)}`);
} else console.log(JSON.stringify(out, null, 1));
if (process.env.LAB_MEM) console.error(`LAB_MEM ${JSON.stringify({ nodeMaxRssKiB: process.resourceUsage().maxRSS, childPeakRssKiB: (out as any).childPeakRssKiB ?? null })}`);
