import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { productPathNames } from "@pe/host-contracts/contracts";

const peaProductHomeEnvVar = productPathNames.productHomeVariable;
const originalHome = process.env[peaProductHomeEnvVar];
let productHome = "";
let runPeaMain: typeof import("../src/cli.ts").runPeaMain;

// Loading the CLI's module graph costs seconds of transform, not CLI behavior: load it here, after the
// override, so any load-time product-home read still sees this test's home.
beforeAll(async () => {
  productHome = await mkdtemp(path.join(os.tmpdir(), "pea-help-"));
  process.env[peaProductHomeEnvVar] = productHome;
  ({ runPeaMain } = await import("../src/cli.ts"));
});

afterAll(async () => {
  if (originalHome === undefined) delete process.env[peaProductHomeEnvVar];
  else process.env[peaProductHomeEnvVar] = originalHome;
  await rm(productHome, { recursive: true, force: true });
});

test("no CLI subcommand and no --help materializes skills into the user's Documents", async () => {
  // w5-revit defect 8: one `pea --help` from a second checkout rewrote the user's skills with
  // that checkout's text. No CLI path materializes skills.
  const log = console.log;
  console.log = () => {};
  try {
    for (const args of [[], ["--help"], ["script", "--help"], ["host", "--help"], ["script"]])
      await runPeaMain(args).catch(() => {});
    await expect(access(path.join(productHome, ".agents", "skills"))).rejects.toThrow();
  } finally {
    console.log = log;
  }
});
