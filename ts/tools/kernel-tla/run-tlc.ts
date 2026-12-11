#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { modelCheckWorktreeHash, recordModelCheckPass } from "../../scripts/model-check-inputs.ts";
import { admit } from "../../scripts/launch.ts";
import { tlcWorkers } from "../../tests/local-workers.ts";
import { locateToolchain } from "./toolchain.ts";

const suiteDir = dirname(fileURLToPath(import.meta.url));
const modelsDir = join(suiteDir, "models");
const repoDir = resolve(suiteDir, "../../..");
const artifactsDir = join(repoDir, ".artifacts");
// The budget catches a model whose state space blew up. It counts distinct states, which no machine
// changes: a 180 s wall-clock budget failed PlaceStore (14.0 M states) at 180.6 s on a loaded box
// that passed it in 175 s the run before. The timeout only stops a runaway search.
const maxDistinctStates = 20_000_000;
const runawaySeconds = 900;
const minimumBaselineStates = 25;

// TLC's disk fingerprint set and class scratch spill here: PE_TLC_TMPDIR, else the OS temp directory.
function scratchRoot(): string {
  const configured = process.env.PE_TLC_TMPDIR?.trim();
  if (!configured) return tmpdir();
  mkdirSync(configured, { recursive: true });
  return configured;
}

function resolveSdkModelsDir(): string {
  const pins = JSON.parse(readFileSync(join(repoDir, "global.json"), "utf8"));
  const version = pins["msbuild-sdks"]["Pe.Revit.Sdk"];
  const packageRoot = process.env.NUGET_PACKAGES || join(homedir(), ".nuget", "packages");
  const sdkModelsDir = resolve(packageRoot, "pe.revit.sdk", version, "models");
  if (!existsSync(join(sdkModelsDir, "DocFenceContract.tla"))) {
    throw new Error(
      `Pe.Revit.Sdk ${version} fence model is missing at ${sdkModelsDir}. Restore the pinned SDK package first.`,
    );
  }
  return sdkModelsDir;
}

interface Check {
  model: string;
  cfg: string;
  dir: string;
  target: string | null;
  soleTemporalProperty: boolean;
}

interface Run extends Omit<Check, "dir" | "target" | "soleTemporalProperty"> {
  sha: string;
  distinctStates: number | null;
  depth: number | null;
  seconds: number;
  verdict:
    | "PASS"
    | "KILLED"
    | "REFUSED"
    | "SUSPECT"
    | "SURVIVED"
    | "WRONG_KILL"
    | "INVARIANT"
    | "DEADLOCK"
    | "TIMEOUT"
    | "OVER_BUDGET"
    | "ERROR";
  killer: string | null;
}

const isMutantCfg = (cfg: string) => cfg.includes("__Mutant_") || cfg.includes("-mut-");
const isDefaultCfg = (cfg: string) => !cfg.includes("__") && !cfg.includes("-mut-");
const modelOf = (cfg: string) => cfg.replace(/(?:__|-mut-).*/s, "").replace(/\.cfg$/, "");

function selectChecks(names: string[], withMutants: boolean): Check[] {
  const configs = readdirSync(modelsDir)
    .filter((file) => file.endsWith(".cfg"))
    .sort();
  const defaults = configs.filter(isDefaultCfg);
  const selected = names.length ? [...new Set(names)].map((name) => `${name}.cfg`) : defaults;
  for (const cfg of selected) {
    if (!configs.includes(cfg) || isMutantCfg(cfg)) {
      throw new Error(
        `Unknown model or scope ${cfg.slice(0, -4)}. Models: ${defaults.map((name) => name.slice(0, -4)).join(", ")}`,
      );
    }
  }

  const models = new Set(selected.map(modelOf));
  const mutants =
    names.length && !withMutants
      ? []
      : configs.filter((cfg) => isMutantCfg(cfg) && (!names.length || models.has(modelOf(cfg))));

  const baselines = mutants.map((cfg) => `${modelOf(cfg)}.cfg`);
  return [...new Set([...selected, ...baselines]), ...mutants].map((cfg) => {
    const model = modelOf(cfg);
    const dir = modelsDir;
    if (!configs.includes(cfg)) {
      throw new Error(`Missing default config ${cfg} for ${model} mutants`);
    }
    if (!existsSync(join(dir, `${model}.tla`))) throw new Error(`Missing ${model}.tla for ${cfg}`);
    if (!isMutantCfg(cfg)) return { model, cfg, dir, target: null, soleTemporalProperty: false };

    const spec = readFileSync(join(dir, cfg), "utf8");
    const declarations = [...spec.matchAll(/^[ \t]*\\\*[ \t]*target:[ \t]*(\w+)[ \t]*$/gm)];
    const target = declarations[0]?.[1];
    if (declarations.length !== 1 || target === undefined) {
      throw new Error(`${cfg} needs exactly one '\\* target: InvariantName' comment`);
    }
    if (/^\s*CHECK_DEADLOCK\s+FALSE\b/m.test(spec)) {
      throw new Error(`${cfg} must check for deadlock`);
    }
    const uncommented = spec.replace(/\\\*[^\r\n]*/g, "");
    const [property, extraProperty] = uncommented.matchAll(/^[ \t]*PROPERT(?:Y|IES)\b/gm);
    // TLC's anonymous liveness error is attributable only when the final
    // config section declares exactly one property and it is the target.
    const soleTemporalProperty =
      property !== undefined &&
      extraProperty === undefined &&
      /^PROPERTY[ \t]+(\w+)\s*$/.exec(uncommented.slice(property.index).trim())?.[1] === target;
    return { model, cfg, dir, target, soleTemporalProperty };
  });
}

function lintMutants(
  checks: Check[],
  javaBin: string,
  classPath: string,
  scratch: string,
  libraryFlag: string,
): Map<string, string[]> {
  const findings = new Map<string, string[]>();
  for (const [dir, group] of Map.groupBy(checks, (check) => check.dir)) {
    const args = group.flatMap(({ cfg, target }) => (target ? [cfg, target] : []));
    if (!args.length) continue;
    const lines = execFileSync(
      javaBin,
      [`-Djava.io.tmpdir=${scratch}`, libraryFlag, "-cp", classPath, "MutantLint", ...args],
      { cwd: dir, encoding: "utf8", windowsHide: true },
    );
    for (const line of lines.trim().split(/\r?\n/).filter(Boolean)) {
      const [cfg, reason] = line.split("\t", 2);
      if (!cfg || !reason) throw new Error(`Unexpected mutant lint output: ${line}`);
      findings.set(cfg, [...(findings.get(cfg) ?? []), reason]);
    }
  }
  return findings;
}

function lintKill(run: Run, target: string, baseline: Run | undefined): string[] {
  const findings = [];
  if (baseline && baseline.verdict !== "PASS") {
    findings.push(
      baseline.killer === target
        ? `TARGET_FAILS_ON_DEFAULT: ${target} also fails in ${baseline.cfg}`
        : `DEFAULT_CHECK_FAILED: ${baseline.cfg} returned ${baseline.verdict}${baseline.killer ? ` (${baseline.killer})` : ""}`,
    );
  }
  if (
    baseline?.verdict === "PASS" &&
    baseline.distinctStates !== null &&
    baseline.distinctStates < minimumBaselineStates
  ) {
    findings.push(
      `SMALL_DEFAULT: ${baseline.cfg} explored ${baseline.distinctStates} distinct states, minimum ${minimumBaselineStates}`,
    );
  }
  if (run.verdict === "KILLED" && run.depth !== null && run.depth <= 2) {
    findings.push(
      `SHALLOW_KILL: ${target} failed at depth ${run.depth}; the witness has at most one transition`,
    );
  }
  return findings;
}

function invokeTlc(
  check: Check,
  javaBin: string,
  classPath: string,
  workers: number,
  sha: string,
  libraryFlag: string,
) {
  const metaDir = mkdtempSync(join(scratchRoot(), "pe-tlc-"));
  const args = [
    "-XX:+UseParallelGC",
    "-Xmx2g",
    `-Djava.io.tmpdir=${metaDir}`,
    libraryFlag,
    "-Dtlc2.tool.fp.FPSet.impl=tlc2.tool.fp.OffHeapDiskFPSet",
    "-cp",
    classPath,
    "LocalTlc",
    "-workers",
    String(workers),
    "-fp",
    "0",
    "-lncheck",
    "final",
    "-cleanup",
    "-metadir",
    metaDir,
    "-config",
    check.cfg,
    `${check.model}.tla`,
  ];
  const started = performance.now();
  let result;
  try {
    result = spawnSync(javaBin, args, {
      cwd: check.dir,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      timeout: runawaySeconds * 1_000,
    });
  } finally {
    rmSync(metaDir, { recursive: true, force: true, maxRetries: 3 });
  }
  const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const states = [...output.matchAll(/([\d,]+)\s+distinct states found/g)].at(-1)?.[1];
  const completeDepth = /The depth of the complete state graph search is (\d+)\./.exec(output);
  const traceDepth = [...output.matchAll(/^State (\d+):/gm)].at(-1);
  const progressDepth = [...output.matchAll(/^Progress\((\d+)\)/gm)].at(-1);
  const violation =
    /^Error:\s+(?:Invariant|Action property)\s+(\w+)\s+is violated(\.| by the initial state:)/m.exec(
      output,
    );
  const initialDepth = violation?.[2] === " by the initial state:" ? "1" : undefined;
  const livenessFailure = /^Error: Temporal properties were violated\./m.test(output);
  const killer =
    violation?.[1] ?? (livenessFailure && check.soleTemporalProperty ? check.target : null);
  const passed =
    result.status === 0 && output.includes("Model checking completed. No error has been found.");

  let verdict: Run["verdict"] = "ERROR";
  if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT")
    verdict = "TIMEOUT";
  else if (result.error || result.signal) verdict = "ERROR";
  else if (/^Error:\s+Deadlock reached\./m.test(output)) verdict = "DEADLOCK";
  else if (passed && check.target) verdict = "SURVIVED";
  // A count that did not parse is over budget too: an unread state space is not a proven one.
  else if (passed)
    verdict = Number(states?.replaceAll(",", "")) <= maxDistinctStates ? "PASS" : "OVER_BUDGET";
  else if (result.status && killer) {
    verdict = check.target ? (killer === check.target ? "KILLED" : "WRONG_KILL") : "INVARIANT";
  }

  // On failure TLC's search frontier can be shorter or longer than its printed witness.
  const depth =
    initialDepth ??
    traceDepth?.[1] ??
    (passed ? completeDepth?.[1] : verdict === "TIMEOUT" ? progressDepth?.[1] : undefined);
  const run: Run = {
    model: check.model,
    cfg: check.cfg,
    sha,
    distinctStates: states === undefined ? null : Number(states.replaceAll(",", "")),
    depth: depth ? Number(depth) : null,
    seconds,
    verdict,
    killer,
  };
  return { run, output: result.error ? `${output}\n${result.error.message}\n` : output };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { mutants: { type: "boolean" }, json: { type: "boolean" } },
  });
  const [command = "check", ...names] = positionals;
  if (command !== "check") throw new Error("Usage: pnpm tla check [Model...] [--mutants] [--json]");

  const checks = selectChecks(names, values.mutants ?? false);
  if (!checks.length) throw new Error("No TLC configs found");
  const sdkModelsDir = resolveSdkModelsDir();
  const hostWorldModelsDir = resolve(suiteDir, "../host-world/models");
  const libDirs = [modelsDir, hostWorldModelsDir, sdkModelsDir].filter(
    (dir) => dir !== undefined && existsSync(dir),
  );
  const libraryFlag = `-DTLA-Library=${libDirs.join(delimiter)}`;
  const requestedWorkers = tlcWorkers();
  // Only the full selection (no names) stands for the suite verify.ts would run; hashed before it runs.
  const passKey = names.length ? undefined : modelCheckWorktreeHash();
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  const logPath = process.env.PE_TLA_LOG || join(artifactsDir, "tla-runs.jsonl");
  mkdirSync(dirname(logPath), { recursive: true });
  const { javaBin, javacBin, tlcJar } = await locateToolchain();
  const outputDir = join(artifactsDir, "tla-output");
  mkdirSync(outputDir, { recursive: true });
  const outputRun = mkdtempSync(join(outputDir, "run-"));
  const lintReport = join(outputRun, "mutant-lint.tsv");
  const classes = mkdtempSync(join(scratchRoot(), "pe-tlc-classes-"));

  try {
    execFileSync(
      javacBin,
      [
        "-cp",
        tlcJar,
        "-d",
        classes,
        join(suiteDir, "LocalTlc.java"),
        join(suiteDir, "MutantLint.java"),
      ],
      {
        windowsHide: true,
      },
    );
    const classPath = [classes, tlcJar].join(delimiter);
    const staticFindings = lintMutants(checks, javaBin, classPath, classes, libraryFlag);
    const baselines = new Map<string, Run>();
    const lintRows = ["cfg\tverdict\ttarget\tdepth\treasons"];
    for (const check of checks) {
      const { run, output } = invokeTlc(
        check,
        javaBin,
        classPath,
        requestedWorkers,
        sha,
        libraryFlag,
      );
      const findings = check.target
        ? [
            ...(staticFindings.get(run.cfg) ?? []),
            ...lintKill(run, check.target, baselines.get(run.model)),
          ]
        : [];
      if (run.cfg === `${run.model}.cfg`) baselines.set(run.model, run);
      if (
        findings.some((finding) =>
          /^(?:TARGET_(?:READS_SWITCH|REBOUND|FAILS_ON_DEFAULT|UNCHECKED_ON_DEFAULT)|CONSTANT_TARGET):/.test(
            finding,
          ),
        )
      ) {
        run.verdict = "REFUSED";
      } else if (
        run.verdict === "KILLED" &&
        findings.some((finding) => /^(?:SHALLOW_KILL|SMALL_DEFAULT|TARGET_ONLY):/.test(finding))
      ) {
        run.verdict = "SUSPECT";
      }
      if (run.verdict === "REFUSED" || run.verdict === "SUSPECT") {
        lintRows.push(
          [run.cfg, run.verdict, check.target, run.depth, findings.join(" | ")].join("\t"),
        );
      }
      const line = JSON.stringify(run);
      appendFileSync(logPath, `${line}\n`, "utf8");
      const raw = join(outputRun, `${run.cfg}.log`);
      writeFileSync(raw, [output, ...findings].join("\n"), "utf8");
      console.log(
        values.json
          ? line
          : `${run.cfg}  ${run.distinctStates ?? "?"} states  depth ${run.depth ?? "?"}  ${run.seconds.toFixed(2)} s  ${run.verdict}${run.killer ? ` (${run.killer})` : ""}`,
      );
      for (const finding of findings) console.error(`${run.cfg} ${finding}`);
      if (run.verdict !== "PASS" && run.verdict !== "KILLED" && run.verdict !== "SUSPECT") {
        process.exitCode = 1;
        const target = check.target ? ` (target ${check.target})` : "";
        const budget =
          run.verdict === "OVER_BUDGET"
            ? ` exceeded the ${maxDistinctStates} distinct-state budget`
            : run.verdict === "TIMEOUT"
              ? ` ran past the ${runawaySeconds} s runaway limit`
              : "";
        console.error(`${run.cfg}${budget}${target}. TLC output: ${raw}`);
      }
    }
    if (lintRows.length > 1) writeFileSync(lintReport, lintRows.join("\n") + "\n", "utf8");
    if (passKey && !process.exitCode) recordModelCheckPass(passKey);
  } finally {
    rmSync(classes, { recursive: true, force: true, maxRetries: 3 });
  }
}

// TLC starts only under a heavy lease (inside verify's, or its own for `pnpm tla`).
await admit("tlc");
try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
