import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { installedHold } from "./src/installed-hold.ts";
import { prove } from "./src/outcome.ts";
import { withRevit } from "./src/with-revit.ts";

const HOLD_MS = 25 * 60_000;
const RELEASE = 'export default () => "release hold"';
const RELEASE_HASH = createHash("sha256").update(RELEASE).digest("hex");

interface Receipt {
  readonly startedAt: number;
  readonly sourceHash?: string;
}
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

const hold = async ({
  host,
  script,
  revit,
  doc,
  evidence,
  signal,
}: Awaited<ReturnType<typeof installedHold>>) => {
  const started = Date.now();
  const look = async () => ({ model: await script(MODEL), pipes: await script(PIPES) });
  const say = (what: string, value: unknown) => {
    writeFileSync(join(evidence, `${what}.json`), JSON.stringify(value, null, 2));
    console.log(`HOLD ${what} ${JSON.stringify(value)}`);
  };
  const runs = async () => {
    const answer = await host.fetch("/runs");
    expect(answer.status).toBe(200);
    return ((await answer.json()) as Receipt[]).filter((row) => row.startedAt >= started);
  };
  const before = await look();
  say("before", before);
  const until = Date.now() + HOLD_MS;
  say("ready", {
    port: Number(new URL(host.url).port),
    launchId: revit.launchId,
    match: revit.match.action,
    document: { key: doc.key, path: doc.path },
    until: new Date(until).toISOString(),
    release: RELEASE,
  });
  let seen = await runs();
  while (Date.now() < until && !seen.some(({ sourceHash }) => sourceHash === RELEASE_HASH)) {
    await delay(3_000, undefined, { signal: signal });
    seen = await runs();
  }
  say("runs", seen);
  const after = await look();
  say("after", after);
  expect(after).toEqual(before);
};

test(
  "a Revit and its Host stay up for an agent on another machine",
  { timeout: HOLD_MS + 10 * 60_000 },
  process.env.PE_INSTALLED_HOLD === "1"
    ? prove(installedHold, hold)
    : withRevit({ year: 2026, model: "snowdon-26" }, hold),
);
