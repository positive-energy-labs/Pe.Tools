import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative } from "node:path";
import type { Reporter, TestCase, TestModule } from "vite-plus/test/node";
import type { ProofResult } from "./outcome.ts";
import { checkout } from "./prepare.ts";

const BUSY = 75;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
const prepareSecondsOf = () => {
  const raw = process.env.PE_PROOF_PREPARE_SECONDS;
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};

const verdictOf = (test: TestCase) => {
  const proof = (test.meta() as { proof?: ProofResult }).proof;
  const { state, errors } = test.result();
  const passed = state === "passed" && proof?.outcome === "passed" && proof.cleanup === "clean";
  return {
    check: test.fullName,
    proofInputs: [
      relative(checkout, test.module.moduleId).replaceAll("\\", "/"),
      "ts/tests/proofs/src",
      "ts/tests/proofs/vite.config.ts",
    ],
    verdict: passed ? "PASS" : "FAIL",
    outcome: proof?.outcome ?? "not-run",
    cleanup: proof?.cleanup,
    revit: proof?.revit,
    prepareSeconds: prepareSecondsOf(),
    setupSeconds: proof?.setupSeconds,
    proofSeconds: proof?.proofSeconds,
    error:
      proof?.error ??
      errors?.[0]?.message ??
      (proof ? undefined : `${test.id} ended ${state} without running a proof.`),
    cleanupError: proof?.cleanupError,
    seconds: (test.diagnostic()?.duration ?? 0) / 1000,
    runDir: proof?.evidence,
    teardown: proof?.cleanup,
  };
};

export default class ProofReporter implements Reporter {
  private pattern: RegExp | undefined;

  onInit(vitest: Parameters<NonNullable<Reporter["onInit"]>>[0]) {
    this.pattern = vitest.config.testNamePattern;
  }

  onTestRunEnd(modules: readonly TestModule[]) {
    const wanted = (test: TestCase) => !this.pattern || this.pattern.test(test.fullName);
    const rows = modules.flatMap((module) => {
      const broken = module.errors().map(({ message }) => ({
        check: module.relativeModuleId,
        verdict: "FAIL",
        outcome: "probe-error",
        revit: undefined,
        prepareSeconds: prepareSecondsOf(),
        setupSeconds: undefined,
        proofSeconds: undefined,
        error: message,
        runDir: undefined,
        teardown: undefined,
      }));
      return [...broken, ...[...module.children.allTests()].filter(wanted).map(verdictOf)];
    });
    const where = {
      commit: git("rev-parse", "HEAD"),
      edited: git("status", "--porcelain").split("\n").filter(Boolean),
      host: hostname(),
      checkout,
    };
    const unmet = rows.filter(({ verdict }) => verdict !== "PASS");
    const retry =
      unmet.length > 0 &&
      unmet.every(({ outcome, teardown }) => outcome === "deferred" && teardown === "clean");
    for (const row of rows) {
      const line = JSON.stringify({ ...where, ...row });
      if (process.env.JOB_RESULT_FILE && !retry)
        appendFileSync(process.env.JOB_RESULT_FILE, `${line}\n`);
      if (row.runDir) writeFileSync(join(row.runDir, "result.json"), `${line}\n`);
      console.log(
        `${row.verdict} ${row.outcome} ${row.check}${row.runDir ? ` ${row.runDir}` : ""}`,
      );
      if (
        row.revit !== undefined ||
        row.prepareSeconds !== undefined ||
        row.setupSeconds !== undefined ||
        row.proofSeconds !== undefined
      ) {
        const details = [
          `revit=${row.revit ?? "none"}`,
          ...(row.prepareSeconds !== undefined ? [`prepare=${row.prepareSeconds}s`] : []),
          ...(row.setupSeconds !== undefined ? [`setup=${row.setupSeconds}s`] : []),
          ...(row.proofSeconds !== undefined ? [`proof=${row.proofSeconds}s`] : []),
        ];
        console.log(`OUTCOME ${details.join(" ")}`);
      }
    }
    if (!rows.length) console.error("No proof ran.");
    if (rows.length && !unmet.length) return;
    const code = retry ? BUSY : 1;
    process.exitCode = code;
    process.once("exit", () => {
      process.exitCode = code;
    });
  }
}
