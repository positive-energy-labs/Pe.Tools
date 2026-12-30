import { test } from "vite-plus/test";
import { prove, ProofError } from "../../src/outcome.ts";

const busy = prove(
  async () => {
    throw new ProofError("deferred", "Every Revit is held.");
  },
  async () => {},
);
test("waits", busy);
test("waits too", busy);
