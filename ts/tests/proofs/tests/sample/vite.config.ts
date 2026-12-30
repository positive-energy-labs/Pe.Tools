import { defineConfig } from "vite-plus";
import ProofReporter from "../../src/reporter.ts";
import { proofRun } from "../../vite.config.ts";

export default defineConfig({
  root: import.meta.dirname,
  test: {
    ...proofRun,
    reporters: ["default", new ProofReporter()],
    include: ["*.proof.ts"],
    testTimeout: 1_500,
  },
});
