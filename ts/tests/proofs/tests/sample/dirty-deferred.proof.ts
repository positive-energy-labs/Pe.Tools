import { test } from "vite-plus/test";
import { rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prove, ProofError } from "../../src/outcome.ts";
test(
  "busy with a failed cleanup",
  prove(
    async ({ cleanup, evidence }) => {
      writeFileSync(join(evidence, "owned"), "ours");
      cleanup("private folder removed", () => rmdirSync(evidence));
      throw new ProofError("deferred", "Every Revit is held.");
    },
    async () => {},
  ),
);
