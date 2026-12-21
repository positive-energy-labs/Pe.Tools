import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vite-plus/test";
import { productPathNames } from "@pe/host-contracts/contracts";

const peaProductHomeEnvVar = productPathNames.productHomeVariable;

test("no CLI subcommand and no --help materializes skills into the user's Documents", async () => {
  // w5-revit defect 8: one `pea --help` from a second checkout rewrote the user's skills with
  // that checkout's text. No CLI path materializes skills.
  const productHome = await mkdtemp(path.join(os.tmpdir(), "pea-help-"));
  const originalHome = process.env[peaProductHomeEnvVar];
  const log = console.log;
  process.env[peaProductHomeEnvVar] = productHome;
  console.log = () => {};
  try {
    const { runPeaMain } = await import("../src/cli.ts");
    for (const args of [[], ["--help"], ["script", "--help"], ["host", "--help"], ["script"]])
      await runPeaMain(args).catch(() => {});
    await expect(access(path.join(productHome, ".agents", "skills"))).rejects.toThrow();
  } finally {
    console.log = log;
    if (originalHome === undefined) delete process.env[peaProductHomeEnvVar];
    else process.env[peaProductHomeEnvVar] = originalHome;
    await rm(productHome, { recursive: true, force: true });
  }
});

test("real pea CLI rejects unsupported preview/mode flags (including = forms) while keeping --help and -- terminator", async () => {
  const log = console.log;
  console.log = () => {};
  try {
    const { runPeaMain } = await import("../src/cli.ts");
    const badCases: Array<[string[], RegExp]> = [
      [
        ["host", "call", "--key", "op:scripting.execute", "--mode", "safe"],
        /Unknown option '--mode' for 'host call'/,
      ],
      [
        ["host", "call", "--key=op:scripting.execute", "--mode=safe"],
        /Unknown option '--mode' for 'host call'/,
      ],
      [
        ["script", "execute", "--source-path", "src/Run.cs", "--permission-mode", "ReadOnly"],
        /Unknown option '--permission-mode' for 'script execute'/,
      ],
      [
        ["script", "execute", "--source-path=src/Run.cs", "--permission-mode=ReadOnly"],
        /Unknown option '--permission-mode' for 'script execute'/,
      ],
      [
        ["script", "execute", "--source-path", "src/Run.cs", "--rollback=false"],
        /Boolean option '--rollback' does not accept an inline value \('=false'\)/,
      ],
    ];
    for (const [bad, pattern] of badCases) {
      await expect(runPeaMain(bad), bad.join(" ")).rejects.toThrow(pattern);
    }
    // `--` option terminator stops option checking so trailing tokens reach the command body instead of Unknown option.
    await expect(runPeaMain(["host", "call", "--", "--mode", "safe"])).rejects.toThrow(
      /Provide --key <operation\.key>\./,
    );
    await expect(runPeaMain(["host", "call", "--help"])).resolves.toBeUndefined();
    await expect(runPeaMain(["script", "execute", "--help"])).resolves.toBeUndefined();
  } finally {
    console.log = log;
  }
});
