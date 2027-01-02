import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vite-plus/test";
import { productPathNames } from "@pe/host-contracts/contracts";

const peaProductHomeEnvVar = productPathNames.productHomeVariable;

test("no CLI subcommand and no --help materializes skills into the user's Documents", async () => {
  const productHome = await mkdtemp(path.join(os.tmpdir(), "pea-help-"));
  const originalHome = process.env[peaProductHomeEnvVar];
  const log = console.log;
  process.env[peaProductHomeEnvVar] = productHome;
  console.log = () => {};
  try {
    const { runPeaMain } = await import("../src/cli.ts");
    for (const args of [[], ["--help"], ["run", "--help"], ["look", "--help"], ["find", "--help"]])
      await runPeaMain(args).catch(() => {});
    await expect(access(path.join(productHome, ".agents", "skills"))).rejects.toThrow();
  } finally {
    console.log = log;
    if (originalHome === undefined) delete process.env[peaProductHomeEnvVar];
    else process.env[peaProductHomeEnvVar] = originalHome;
    await rm(productHome, { recursive: true, force: true });
  }
});

test("the CLI accepts its commands, browser and stdio transport, and rejects unsupported flags", async () => {
  const log = console.log;
  console.log = () => {};
  try {
    const { runPeaMain, getPeaCliCommandNames } = await import("../src/cli.ts");
    expect(getPeaCliCommandNames().sort()).toEqual([
      "browser",
      "cancel",
      "find",
      "look",
      "mcp",
      "run",
      "share",
    ]);
    for (const flag of ["--rollback", "--rollback=false", "--permission-mode=ReadOnly"])
      await expect(runPeaMain(["run", flag])).rejects.toThrow(/Unknown option/);
    await expect(runPeaMain(["run", "--allow-irreversible=false"])).rejects.toThrow(
      /Boolean option/,
    );
    await expect(runPeaMain(["find", "--help"])).resolves.toBeUndefined();
    await expect(runPeaMain(["run", "--", "--mode"])).rejects.toThrow(/ENOENT.*--mode/);
  } finally {
    console.log = log;
  }
});
