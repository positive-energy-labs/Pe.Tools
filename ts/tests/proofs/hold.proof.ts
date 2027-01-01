import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { holdExpectsEdits, verifyHoldSnapshot, type HoldSnapshot } from "./src/hold-snapshot.ts";
import { rideRestarts, type Restart } from "./src/host-gap.ts";
import { installedHold } from "./src/installed-hold.ts";
import { prove } from "./src/outcome.ts";
import { withRevit } from "./src/with-revit.ts";

const HOLD_MS = 25 * 60_000;
const RELEASE = 'export default () => "release hold"';
const RELEASE_HASH = createHash("sha256").update(RELEASE).digest("hex");

interface Receipt {
  readonly runId: string;
  readonly status: string;
  readonly startedAt: number;
  readonly sourceHash?: string;
}
interface Capabilities {
  readonly machine: {
    readonly revit: {
      readonly sessions?: readonly {
        readonly row: { readonly launchId: string; readonly buildStamp: string | null };
      }[];
    };
  };
}
const settled = ({ status }: Receipt) => status !== "running";
const PIPES = `
using Autodesk.Revit.DB.Plumbing;
Result(new FilteredElementCollector(doc).OfClass(typeof(Pipe)).Cast<Pipe>()
  .GroupBy(pipe => new {
    system = (doc.GetElement(pipe.MEPSystem?.GetTypeId() ?? ElementId.InvalidElementId) as PipingSystemType)?.Name ?? "none",
    inches = Math.Round(pipe.Diameter * 12, 3),
  })
  .OrderBy(group => group.Key.system).ThenBy(group => group.Key.inches)
  .Select(group => new {
    group.Key.system, group.Key.inches, count = group.Count(),
    feet = Math.Round(group.Sum(pipe => ((LocationCurve)pipe.Location).Curve.Length), 2),
  }).ToList());`;
const MODEL = `
Result(new {
  title = doc.Title, modified = doc.IsModified,
  elements = new FilteredElementCollector(doc).WhereElementIsNotElementType().GetElementCount(),
  equipment = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_MechanicalEquipment)
    .WhereElementIsNotElementType().Cast<Element>()
    .GroupBy(each => each.Name).Select(group => new { name = group.Key, count = group.Count() }).ToList(),
});`;

const installed = process.env.PE_INSTALLED_HOLD === "1";
const hold = async ({
  host,
  script,
  revit,
  doc,
  evidence,
  signal,
  restart,
  harness,
}: Omit<Awaited<ReturnType<typeof installedHold>>, "restart" | "harness"> & {
  restart?: Restart;
  harness?: string;
}) => {
  const started = Date.now();
  const expectEdits = holdExpectsEdits();
  const look = async (): Promise<HoldSnapshot> => ({
    model: (await script(MODEL)) as HoldSnapshot["model"],
    pipes: (await script(PIPES)) as HoldSnapshot["pipes"],
  });
  const say = (what: string, value: unknown) => {
    writeFileSync(join(evidence, `${what}.json`), JSON.stringify(value, null, 2));
    console.log(`HOLD ${what} ${JSON.stringify(value)}`);
  };
  const ask = async <T>(path: string) => {
    const answer = await host.fetch(path);
    expect(answer.status, path).toBe(200);
    return (await answer.json()) as T;
  };
  const seen = new Map<string, Receipt>();
  const runs = async () => {
    const before = seen.size + [...seen.values()].filter(settled).length;
    for (const run of await ask<Receipt[]>("/runs"))
      if (run.startedAt >= started) seen.set(run.runId, run);
    if (before !== seen.size + [...seen.values()].filter(settled).length)
      writeFileSync(join(evidence, "runs.json"), JSON.stringify([...seen.values()]));
    return [...seen.values()];
  };
  const follow = restart ? rideRestarts(restart, runs, (gaps) => say("gaps", gaps), signal) : runs;
  const before = await look();
  say("before", before);
  const { commit } = await ask<{ commit: string }>("/runs/source?ref=ts/apps/host/src/app.ts:1");
  const sessions = (await ask<Capabilities>("/pe/capabilities")).machine.revit.sessions ?? [];
  await runs();
  const until = Date.now() + HOLD_MS;
  say("ready", {
    port: Number(new URL(host.url).port),
    launchId: revit.launchId,
    match: revit.match.action,
    lane: installed ? "installed" : "dev",
    expectEdits,
    commit,
    harness: harness ?? commit,
    addinCommit: installed ? commit : null,
    buildStamp: sessions.find(({ row }) => row.launchId === revit.launchId)?.row.buildStamp,
    runs: join(evidence, "runs.json"),
    document: { key: doc.key, path: doc.path },
    until: new Date(until).toISOString(),
    release: RELEASE,
  });
  while (
    Date.now() < until &&
    !(await follow()).some(({ sourceHash }) => sourceHash === RELEASE_HASH)
  )
    await delay(3_000, undefined, { signal });
  console.log(`HOLD kept ${seen.size} receipts`);
  const after = await look();
  say("after", after);
  verifyHoldSnapshot(before, after, { expectEdits });
};

test(
  "a Revit and its Host stay up for an agent on another machine",
  { timeout: HOLD_MS + 10 * 60_000 },
  installed ? prove(installedHold, hold) : withRevit({ year: 2026, model: "snowdon-26" }, hold),
);
