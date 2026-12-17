import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

// Empty rollback edits disappear when ids are unioned. Only the SDK adapter sees individual edits.
it("Space rejects opaque intervals before aggregating element ids", () => {
  const adapter = readFileSync(
    resolve(import.meta.dirname, "../../../../dotnet/Pe.Revit.Space/RegionDeltas.cs"),
    "utf8",
  );
  const start = adapter.indexOf("PeDocumentIdentity.ChangesSince(");
  const end = adapter.indexOf("foreach (var change in interval.Changes)");
  expect(start, "ChangesSince anchor missing from RegionDeltas.cs").toBeGreaterThanOrEqual(0);
  expect(end, "interval.Changes aggregation anchor missing from RegionDeltas.cs").toBeGreaterThan(
    start,
  );
  const beforeAggregation = adapter.slice(start, end);
  expect(beforeAggregation).toMatch(
    /DocumentIntervalPolicy\.CheckInterval\(interval, priorBasis\.ToSdk\(\), afterSdk\)[\s\S]*?\.IsOpaque\)[\s\S]*?Complete: false[\s\S]*?continue;/,
  );
});
