import { copyFileSync, existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { loadRun, runDir } from "./env.ts";
import { appendJobResult, Deferred, Failed } from "./fleet.ts";
import type { StepRecord } from "./drive.ts";

export interface FinishContext {
  readonly given: string;
  readonly verdictName: string;
  readonly checkout: string;
  readonly keepOpen: boolean;
  readonly session: string | null;
  readonly alone: boolean;
  readonly run: string;
  readonly root: string;
  readonly evidence: string;
  readonly reused: boolean;
  readonly commit: string;
  readonly edited: readonly string[];
  readonly steps: readonly StepRecord[];
  readonly peers: readonly string[];
  readonly watchMinutes: number | null;
  readonly timedOut: boolean;
  clearWatchSince(): void;
  opened(): Record<string, unknown>;
  keep(name: string, value: unknown, numbered?: boolean): string;
  teardown(run?: string): Promise<void>;
}

function shortText(text: string, limit = 600): string {
  return text.length <= limit ? text : `${text.slice(0, limit)} (cut, ${text.length} characters)`;
}

function copyJournals(home: string, evidence: string): void {
  const stack = [home];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name.startsWith("journal") && entry.name.endsWith(".txt")) {
        try {
          copyFileSync(full, join(evidence, `${basename(dirname(dirname(full)))}-${entry.name}`));
        } catch (err) {
          process.stdout.write(`NOT KEPT ${entry.name}: ${String(err)}\n`);
        }
      }
    }
  }
}

export async function finishDrive(
  ctx: FinishContext,
  error: unknown,
): Promise<{ verdict: "PASS" | "FAIL" | "DEFER"; exitCode: number }> {
  if (error instanceof Deferred) {
    ctx.clearWatchSince();
    for (const run of [null, ...ctx.peers]) {
      const target = run ?? ctx.run;
      if (existsSync(join(runDir(target, ctx.checkout), "run.json"))) {
        await ctx
          .teardown(target)
          .catch((stuck) =>
            process.stdout.write(`  teardown during defer failed: ${String(stuck)}\n`),
          );
      }
    }
    ctx.keep(
      ctx.verdictName,
      {
        verdict: "DEFER",
        failure: null,
        reason: error.message,
        run: ctx.run,
        commit: ctx.commit,
        reused: ctx.reused,
        edited: ctx.edited,
        knownFaults: [],
        steps: ctx.steps,
      },
      false,
    );
    process.stdout.write(`DEFER ${ctx.run}: ${error.message} (exit 75, retry later)\n`);
    return { verdict: "DEFER", exitCode: 75 };
  }
  let failure =
    error == null && ctx.steps.length === 0
      ? "no step ran"
      : error != null
        ? error instanceof Failed
          ? error.message
          : String(error)
        : null;
  const queuedSeat =
    (process.env.JOB_REVIT_SEAT ?? "none") !== "none" && process.env.JOB_REVIT_SEAT !== "";
  const shared =
    Boolean(failure) && (ctx.watchMinutes !== null || ctx.timedOut || ctx.alone || queuedSeat);
  const wanted =
    Boolean(ctx.opened().ready) && (Boolean(failure) || ctx.keepOpen || Boolean(ctx.session));
  const left = wanted && !shared && !ctx.alone && !queuedSeat;
  if (wanted && ctx.alone) {
    process.stdout.write(
      `CLOSING ${ctx.run}: fleet did not say which thread queued this job (JOB_THREAD), so nobody could take its Revit over\n`,
    );
  } else if (wanted && queuedSeat) {
    process.stdout.write(
      `CLOSING ${ctx.run}: queued Revit seat (${process.env.JOB_REVIT_SEAT}) cannot leave an owned Revit open\n`,
    );
  }
  ctx.clearWatchSince();
  if (shared && existsSync(join(ctx.root, "run.json"))) {
    const home = loadRun(ctx.run, ctx.checkout).home;
    if (home && existsSync(home)) copyJournals(home, ctx.evidence);
  }
  if (left) {
    const hint = ctx.session
      ? `the next drive with --session ${ctx.session} takes it over. To end the session: `
      : "fix it and run the same command again. To stop here instead: ";
    process.stdout.write(
      `LEFT OPEN ${ctx.run}: ${hint}node ts/tools/drive/src/cli.ts teardown ${ctx.run}\n`,
    );
  }
  let teardownRan = false;
  let teardownFailed = false;
  for (const run of [...(left ? [] : [null]), ...ctx.peers]) {
    const target = run ?? ctx.run;
    if (!existsSync(join(runDir(target, ctx.checkout), "run.json"))) continue;
    teardownRan = true;
    try {
      await ctx.teardown(target);
    } catch (stuck) {
      teardownFailed = true;
      const msg = stuck instanceof Error ? stuck.message : String(stuck);
      failure = failure ? `${failure}; then teardown: ${msg}` : `teardown: ${msg}`;
    }
  }
  const teardownState = teardownFailed ? "failed" : left ? "left" : teardownRan ? "clean" : "none";
  const verdict: "PASS" | "FAIL" = failure ? "FAIL" : "PASS";
  const known = ctx.steps
    .filter((s) => s.known)
    .map((s) => ({ fault: s.known!, step: s.step, name: s.name }));
  ctx.keep(
    ctx.verdictName,
    {
      verdict,
      failure,
      run: ctx.run,
      commit: ctx.commit,
      reused: ctx.reused,
      edited: ctx.edited,
      knownFaults: known,
      teardown: teardownState,
      steps: ctx.steps,
    },
    false,
  );
  const seconds = ctx.steps.reduce((acc, s) => acc + s.seconds, 0);
  if (process.env.JOB_RESULT_FILE) {
    appendJobResult(process.env.JOB_RESULT_FILE, {
      check: ctx.given,
      run: ctx.run,
      commit: ctx.commit,
      edited: ctx.edited.length > 0,
      verdict,
      failure,
      knownFaults: known,
      reusedRevit: ctx.reused,
      seconds: Math.round(seconds),
      checkout: ctx.checkout,
      runDir: ctx.root,
      teardown: teardownState,
      steps: ctx.steps.map((s) => ({ name: s.name, ok: s.ok, seconds: s.seconds })),
    });
  }
  const reuseNote =
    ctx.reused && !failure
      ? `\n  This pass reused an open Revit. Run it once more before landing${ctx.session ? ", without --session." : left ? ", after that teardown." : "."}`
      : "";
  process.stdout.write(
    `${verdict} ${ctx.run}: ${ctx.steps.length} steps, ${seconds.toFixed(0)} s, ${ctx.evidence}` +
      (failure ? `\n  ${shortText(failure)}` : "") +
      known.map((r) => `\n  still open: ${r.fault}, step ${r.step} (${r.name})`).join("") +
      reuseNote +
      "\n",
  );
  return { verdict, exitCode: failure ? 1 : 0 };
}
