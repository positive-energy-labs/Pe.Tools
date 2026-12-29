import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  addinBuildArgs,
  addinNotBuiltHere,
  alreadyBuilt,
  appendJobResult,
  buildNeedsPayload,
  clearBuildStamps,
  computeDeadlineDelayMs,
  Deferred,
  detachArgs,
  Drive,
  Failed,
  formatJobResultLine,
  formatModelList,
  holdSessionLock,
  isWorksharedModel,
  localModels,
  modelYear,
  ownerDiff,
  ownerFiles,
  parseDriveFlags,
  pickModels,
  readBuildStamps,
  readModelHeader,
  recordBuild,
  refuseModelYear,
  revitRuntimeArgs,
  TO_CLOSE,
  type ModelCatalog,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pe-drive-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("rvt UTF-16-LE header scanning and model catalog", () => {
  it("parses Format year and Worksharing status from UTF-16-LE binary payload", () => {
    const dir = makeTempDir();
    const sharedModel = join(dir, "shared.rvt");
    const localModel = join(dir, "local.rvt");
    const noise = Buffer.alloc(4096, 0xaa);
    writeFileSync(
      sharedModel,
      Buffer.concat([
        noise,
        Buffer.from("Format: 2026\r\nWorksharing: Local\r\n", "utf16le"),
        noise,
      ]),
    );
    writeFileSync(
      localModel,
      Buffer.concat([
        noise,
        Buffer.from("Format: 2025\r\nWorksharing: Not enabled\r\n", "utf16le"),
      ]),
    );

    expect(readModelHeader(sharedModel, "Format")).toBe("2026");
    expect(modelYear(sharedModel)).toBe("2026");
    expect(isWorksharedModel(sharedModel)).toBe(true);
    expect(detachArgs(sharedModel)).toEqual(["--detach"]);

    expect(modelYear(localModel)).toBe("2025");
    expect(isWorksharedModel(localModel)).toBe(false);
    expect(detachArgs(localModel)).toEqual([]);

    expect(() => refuseModelYear([[sharedModel, "A.rvt"]], "2026")).not.toThrow();
    expect(() => refuseModelYear([[localModel, "A.rvt"]], "2026")).toThrow(/saved in Revit 2025/);
  });

  it("resolves catalog aliases, defaults, and refuses unknown aliases", () => {
    const dir = makeTempDir();
    const m26 = join(dir, "snowdon.rvt");
    writeFileSync(m26, Buffer.from("Format: 2026\r\n", "utf16le"));
    const catalog: ModelCatalog = {
      defaults: { "2026": "snowdon-26" },
      models: [
        {
          key: "snowdon-26",
          path: { value: m26 },
          revitYear: { value: 2026 },
          openSeconds: { value: { median: 14 } },
        },
        {
          key: "missing-model",
          path: { value: join(dir, "does-not-exist.rvt") },
          revitYear: { value: 2026 },
        },
      ],
    };

    expect(Object.keys(localModels(catalog))).toEqual(["snowdon-26"]);
    expect(pickModels([], "2026", catalog)).toEqual([[m26, "A.rvt"]]);
    expect(pickModels(["--model", "snowdon-26=Custom.rvt"], "2026", catalog)).toEqual([
      [m26, "Custom.rvt"],
    ]);
    expect(() => pickModels(["--model", "unknown-alias"], "2026", catalog)).toThrow(
      /No model unknown-alias/,
    );
    expect(formatModelList(catalog)).toContain("snowdon-26  Revit 2026  opens in 14 s  default");
  });
});

describe("build receipts, CLR TFM detection, and Pe.BuildStamp.txt guard", () => {
  it("matches valid build receipts and invalidates on changed inputs or outputs", () => {
    const checkout = makeTempDir();
    const madeFrom = { source: "abc123", web: true, t3Dir: "" };
    const outputs = { "packages/ui/dist/pe-ui.js": "deadbeef" };

    expect(alreadyBuilt("host", madeFrom, outputs, checkout)).toBe(false);
    recordBuild("host", madeFrom, outputs, checkout, "deadbeef01234567");
    expect(alreadyBuilt("host", madeFrom, outputs, checkout)).toBe(true);
    expect(alreadyBuilt("host", { ...madeFrom, web: false }, outputs, checkout)).toBe(false);
    expect(
      alreadyBuilt("host", madeFrom, { "packages/ui/dist/pe-ui.js": "changed" }, checkout),
    ).toBe(false);
    expect(alreadyBuilt("host", madeFrom, {}, checkout)).toBe(false);
  });

  it("detects RevitNET.runtimeconfig.json TFM into -p:PeRevitClr=<tfm>", () => {
    const programFiles = makeTempDir();
    const revitDir = join(programFiles, "Autodesk", "Revit 2026");
    mkdirSync(revitDir, { recursive: true });
    writeFileSync(
      join(revitDir, "RevitNET.runtimeconfig.json"),
      JSON.stringify({ runtimeOptions: { tfm: "net10.0" } }),
      "utf8",
    );

    expect(revitRuntimeArgs("2026", programFiles)).toEqual(["-p:PeRevitClr=net10.0"]);
    expect(addinBuildArgs("2026", null, programFiles)).toEqual([
      "-c",
      "Debug.R26",
      "-p:PeRevitClr=net10.0",
    ]);
    expect(revitRuntimeArgs("2025", programFiles)).toEqual([]);
  });

  it("clears old Pe.BuildStamp.txt files, reads fresh stamps, and rejects mismatched loaded builds", () => {
    const binDir = makeTempDir();
    const net8 = join(binDir, "net8.0-windows");
    const net10 = join(binDir, "net10.0-windows");
    mkdirSync(net8, { recursive: true });
    mkdirSync(net10, { recursive: true });
    writeFileSync(join(net8, "Pe.BuildStamp.txt"), "old-stamp\n", "utf8");
    writeFileSync(join(net10, "Pe.BuildStamp.txt"), "stale-stamp\n", "utf8");

    clearBuildStamps(binDir);
    expect(readBuildStamps(binDir)).toEqual([]);

    writeFileSync(join(net10, "Pe.BuildStamp.txt"), "5ed2\n", "utf8");
    const built = readBuildStamps(binDir);
    expect(built).toEqual(["5ed2"]);

    expect(addinNotBuiltHere(built, [{ buildStamp: "5ed2" }])).toBeNull();
    expect(addinNotBuiltHere(built, [{ buildStamp: "0ld" }])).toContain(
      "Revit loaded add-in build 0ld; this run built 5ed2",
    );
    expect(addinNotBuiltHere(built, [{ buildStamp: null }])).toContain(
      "Revit loaded add-in build null; this run built 5ed2",
    );
  });
});

describe("owner file snapshot and diff", () => {
  it("reports added, removed, and changed files accurately", () => {
    const root = makeTempDir();
    const kept = join(root, "kept.txt");
    const modified = join(root, "mod.txt");
    const removed = join(root, "gone.txt");
    writeFileSync(kept, "same", "utf8");
    writeFileSync(modified, "v1", "utf8");
    writeFileSync(removed, "bye", "utf8");

    const before = ownerFiles([root]);
    const added = join(root, "new.txt");
    writeFileSync(added, "hello", "utf8");
    writeFileSync(modified, "version-2-longer", "utf8");
    rmSync(removed);
    const after = ownerFiles([root]);

    const diff = ownerDiff(before, after);
    expect(diff.added).toEqual([added]);
    expect(diff.removed).toEqual([removed]);
    expect(diff.changed).toEqual([modified]);
  });
});

describe("fleet helpers, NEEDS payload, deadline math, and session locks", () => {
  it("formats NEEDS payload with node argv and computes JOB_ENDS deadline delay", () => {
    const payload = buildNeedsPayload(
      "windows-desk",
      join(process.cwd(), "drives", "hands-answer.ts"),
      ["--prompt", "Load Once"],
    );
    expect(payload.capability).toBe("windows-desk");
    expect(payload.ref).toMatch(/^[0-9a-f]{40}$/);
    expect(payload.argv[0]).toBe("node");
    expect(payload.argv.at(-2)).toBe("--prompt");
    expect(payload.argv.at(-1)).toBe("Load Once");

    const now = 1_700_000_000;
    expect(computeDeadlineDelayMs(now + TO_CLOSE + 60, now)).toBe(60_000);
    expect(computeDeadlineDelayMs(now + 100, now)).toBe(0);
  });

  it("formats and appends JOB_RESULT_FILE JSON lines and parses drive flags", () => {
    const dir = makeTempDir();
    const resultFile = join(dir, "results.jsonl");
    const rec = {
      check: "j-rooms",
      run: "j-rooms-0101-120000",
      commit: "abc123",
      edited: false,
      verdict: "PASS" as const,
      failure: null,
      knownFaults: [],
      reusedRevit: false,
      seconds: 42,
      host: "desk-1",
      checkout: dir,
      runDir: join(dir, "run"),
      teardown: "clean",
      steps: [{ name: "check", ok: true, seconds: 1.2 }],
    };
    const line = formatJobResultLine(rec);
    expect(JSON.parse(line)).toMatchObject({ check: "j-rooms", verdict: "PASS", seconds: 42 });
    appendJobResult(resultFile, rec);
    const lines = readFileSync(resultFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).run).toBe("j-rooms-0101-120000");

    const flags = parseDriveFlags(
      ["--keep", "--session", "warm-1", "--when-idle", "5", "--model", "snowdon-26"],
      {},
    );
    expect(flags.keepOpen).toBe(true);
    expect(flags.session).toBe("warm-1");
    expect(flags.whenIdleMinutes).toBe(5);
    expect(flags.remaining).toEqual(["--model", "snowdon-26"]);
  });

  it("acquires and blocks concurrent session locks", () => {
    const checkout = makeTempDir();
    const lock1 = holdSessionLock("sess-a", "drive-1", checkout);
    expect(lock1).not.toBeNull();
    const lock2 = holdSessionLock("sess-a", "drive-2", checkout);
    expect(lock2).toBeNull();
    lock1!.release();
    const lock3 = holdSessionLock("sess-a", "drive-2", checkout);
    expect(lock3).not.toBeNull();
    lock3!.release();
  });
});

describe("Drive step, check, evidence, and verdict lifecycle", () => {
  it("records passing steps, evidence files, and PASS verdict", async () => {
    const checkout = makeTempDir();
    const d = new Drive("unit-pass", { argv: [], checkout, skipPlatformGuards: true });
    d.use("unit-pass-run");
    d.commit = "deadbeef0123";
    await d.check("truth holds", true, { ok: 1 });
    const outcome = await d.finish(null);

    expect(outcome).toEqual({ verdict: "PASS", exitCode: 0 });
    const verdictPath = join(d.evidence, "verdict.json");
    expect(existsSync(verdictPath)).toBe(true);
    const verdict = JSON.parse(readFileSync(verdictPath, "utf8")) as {
      verdict: string;
      steps: Array<{ name: string; ok: boolean }>;
    };
    expect(verdict.verdict).toBe("PASS");
    expect(verdict.steps).toHaveLength(1);
    expect(verdict.steps[0]!.ok).toBe(true);
  });

  it("records FAIL verdict on failed check and DEFER exit 75 on Deferred", async () => {
    const checkout = makeTempDir();
    const failing = new Drive("unit-fail", { argv: [], checkout, skipPlatformGuards: true });
    failing.use("unit-fail-run");
    failing.commit = "deadbeef0123";
    let caught: unknown = null;
    try {
      await failing.check("must fail", false, { bad: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Failed);
    const failOutcome = await failing.finish(caught);
    expect(failOutcome).toEqual({ verdict: "FAIL", exitCode: 1 });

    const deferred = new Drive("unit-defer", { argv: [], checkout, skipPlatformGuards: true });
    deferred.use("unit-defer-run");
    deferred.commit = "deadbeef0123";
    const deferOutcome = await deferred.finish(new Deferred("desk is active"));
    expect(deferOutcome).toEqual({ verdict: "DEFER", exitCode: 75 });
    const deferVerdict = JSON.parse(
      readFileSync(join(deferred.evidence, "verdict.json"), "utf8"),
    ) as { verdict: string; reason: string };
    expect(deferVerdict.verdict).toBe("DEFER");
    expect(deferVerdict.reason).toBe("desk is active");
  });

  it("shares one finish promise across concurrent timeout and body failure and waits for pending setup", async () => {
    const checkout = makeTempDir();
    const d = new Drive("unit-timeout", {
      argv: [],
      checkout,
      skipPlatformGuards: true,
      setupWaitMs: 500,
    });
    d.use("unit-timeout-run");
    d.commit = "deadbeef0123";
    writeFileSync(join(d.root, "run.json"), JSON.stringify({ run: d.run, lane: "dev" }), "utf8");

    let resolveSetup!: () => void;
    let setupDone = false;
    d.pendingSetup = new Promise<void>((resolve) => {
      resolveSetup = () => {
        setupDone = true;
        resolve();
      };
    });

    const events: string[] = [];
    let teardownCalls = 0;
    d.teardown = async () => {
      teardownCalls += 1;
      events.push(`teardown-start-${teardownCalls}-setupDone=${String(setupDone)}`);
      await new Promise((r) => setTimeout(r, 40));
      events.push(`teardown-end-${teardownCalls}`);
    };

    d.timedOut = true;
    const first = d.finish(new Failed("OUT OF TIME: fleet ends this job"));
    const second = d.finish(new Failed("secondary body error after stop"));
    expect(second).toBe(first);
    await new Promise((r) => setTimeout(r, 15));
    expect(teardownCalls).toBe(0);
    resolveSetup();
    const [o1, o2] = await Promise.all([first, second]);

    expect(teardownCalls).toBe(1);
    expect(events).toEqual(["teardown-start-1-setupDone=true", "teardown-end-1"]);
    expect(o1).toEqual({ verdict: "FAIL", exitCode: 1 });
    expect(o2).toEqual(o1);
    const verdict = JSON.parse(readFileSync(join(d.evidence, "verdict.json"), "utf8")) as {
      verdict: string;
      failure: string;
    };
    expect(verdict.verdict).toBe("FAIL");
    expect(verdict.failure).toContain("OUT OF TIME");
  });
});
