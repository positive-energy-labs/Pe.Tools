import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

// Empty rollback edits disappear when ids are unioned. Only the SDK adapter sees individual edits.
it("Space rejects opaque intervals before aggregating element ids", () => {
  const adapter = readFileSync(
    resolve(import.meta.dirname, "../../../../dotnet/Pe.Revit.Space/SessionAcquisition.cs"),
    "utf8",
  );
  const beforeAggregation = adapter.slice(
    adapter.indexOf("PeDocumentIdentity.ChangesSince("),
    adapter.indexOf("foreach (var change in interval.Changes)"),
  );
  expect(beforeAggregation).toMatch(
    /DocumentIntervalPolicy\.CheckInterval\(interval, priorBasis\.ToSdk\(\), afterSdk\)[\s\S]*?\.IsOpaque\)[\s\S]*?Complete: false[\s\S]*?continue;/,
  );
});
