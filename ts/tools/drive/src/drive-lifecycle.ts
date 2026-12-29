import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { git, pidAlive, runDir } from "./env.ts";
import {
  computeDeadlineDelayMs,
  Deferred,
  Failed,
  holdSessionLock,
  LOOK_EVERY,
  readSessionHolder,
  secondsSinceInput,
  type SessionLock,
} from "./fleet.ts";
import {
  checkUnusable,
  endIdleRuns,
  hostCode,
  reloadRun,
  type DriveReuseContext,
} from "./reuse.ts";
import { setupRun } from "./setup.ts";
import type { StepRecord } from "./drive.ts";

export interface DriveLifecycleContext extends DriveReuseContext {
  readonly name: string;
  readonly reuseSession: boolean;
  readonly steps: StepRecord[];
  reused: boolean;
  tag: string;
  commit: string;
  edited: string[];
  lock: SessionLock | null;
  asks: Record<string, unknown> | null;
  lookAt: number;
  deadlineTimer: NodeJS.Timeout | null;
  timedOut: boolean;
  watchMinutes: number | null;
  watchSince: number | null;
  use(run: string): void;
  finish(error: unknown): Promise<{ verdict: "PASS" | "FAIL" | "DEFER"; exitCode: number }>;
  yieldToPerson(): void;
}

export async function runSetup(
  ctx: DriveLifecycleContext,
  rawArgs: readonly string[],
): Promise<void> {
  if (
    ctx.watchMinutes === null &&
    (process.env.JOB_REVIT_SEAT ?? "none") !== "none" &&
    !("JOB_ENDS" in process.env)
  ) {
    await ctx.step("this job says when it ends", () => {
      throw new Failed(
        "fleet did not say when it ends this job (JOB_ENDS), so its Revit could be left open and nothing was started. Update fleet, then queue the job again",
      );
    });
  }
  if (ctx.watchMinutes !== null && ctx.watchSince === null) {
    await ctx.step(`nobody has used this computer for ${ctx.watchMinutes} minutes`, () => {
      const quiet = secondsSinceInput();
      if (quiet < ctx.watchMinutes! * 60) {
        const why = `the last input was ${(quiet / 60).toFixed(1)} minutes ago, so nothing was started`;
        if (process.env.JOB_REVIT_SEAT) throw new Deferred(why);
        throw new Failed(why);
      }
      ctx.watchSince = Date.now();
    });
  }
  const args =
    ctx.reuseSession && !rawArgs.includes("--reuse") && !rawArgs.includes("--host-only")
      ? [...rawArgs, "--reuse"]
      : [...rawArgs];
  if (ctx.reused) {
    const why = (await checkUnusable(ctx, args)) || (await reloadRun(ctx, args));
    if (!why) return;
    process.stdout.write(`  setting up again, because ${why}\n`);
    await ctx.teardown();
    ctx.reused = false;
    ctx.tag = "";
    ctx.use(`${ctx.name}-${stampNow()}`);
  }
  await endIdleRuns(ctx);
  ctx.record(args, false);
  ctx.keep("host-code", hostCode(ctx.commit, ctx.checkout), false);
  await ctx.step("setup", () => setupRun(ctx.run, args, { checkout: ctx.checkout }));
  ctx.record(args, true);
}

const shortText = (t: string, lim = 600) =>
  t.length <= lim ? t : `${t.slice(0, lim)} (cut, ${t.length} characters)`;
const tailLines = (t: string, n = 25) =>
  t
    .trim()
    .split(/\r?\n/)
    .slice(-n)
    .map((l) => `    ${l.slice(0, 300)}`)
    .join("\n");

export function stampNow(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function listLeftOpen(checkout: string): string[] {
  const acceptDir = join(checkout, ".artifacts", "accept");
  if (!existsSync(acceptDir)) return [];
  const found: Array<{ name: string; mtime: number }> = [];
  for (const entry of readdirSync(acceptDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const runPath = join(acceptDir, entry.name);
    const openFile = join(runPath, "ev", "open.json");
    if (
      !existsSync(openFile) ||
      !existsSync(join(runPath, "run.json")) ||
      existsSync(join(runPath, "ev", "teardown.json"))
    ) {
      continue;
    }
    try {
      const row = JSON.parse(readFileSync(openFile, "utf8")) as {
        driver?: number;
        session?: string | null;
      };
      if (row.driver === process.pid || (!row.session && row.driver && pidAlive(row.driver))) {
        continue;
      }
      found.push({ name: entry.name, mtime: statSync(openFile).mtimeMs });
    } catch {
      continue;
    }
  }
  return found.sort((a, b) => a.mtime - b.mtime).map((x) => x.name);
}

export function enterDrive(ctx: DriveLifecycleContext): void {
  if (ctx.session) {
    const held = holdSessionLock(ctx.session, ctx.given, ctx.checkout);
    if (!held) {
      throw new Failed(
        `session ${ctx.session} is in use by ${readSessionHolder(ctx.session, ctx.checkout)}. Run this command again when that drive has ended.`,
      );
    }
    ctx.lock = held;
  }
  const mine = listLeftOpen(ctx.checkout).filter((run) => {
    const row = JSON.parse(
      readFileSync(join(runDir(run, ctx.checkout), "ev", "open.json"), "utf8"),
    ) as { drive?: string; session?: string | null; owner?: string | null };
    return (
      row.drive === ctx.name &&
      (row.session ?? null) === ctx.session &&
      (row.owner ?? null) === ctx.owner
    );
  });
  ctx.reused = mine.length > 0;
  ctx.tag = ctx.reused ? `${stampNow().slice(5)}-` : "";
  ctx.use(mine.at(-1) ?? `${ctx.name}-${stampNow()}`);
  if (ctx.reused) {
    const before = ctx.opened();
    ctx.record((before.args as string[]) ?? [], Boolean(before.ready));
  }
  ctx.commit = git(["rev-parse", "HEAD"], ctx.checkout);
  const porcelain = git(["status", "--porcelain"], ctx.checkout);
  ctx.edited = porcelain ? porcelain.split(/\r?\n/) : [];
  process.stdout.write(
    `DRIVE ${ctx.run} at ${ctx.commit.slice(0, 9)}${ctx.edited.length > 0 ? " with local edits" : ""}\n`,
  );
  if (process.env.JOB_ENDS && Number.isFinite(Number(process.env.JOB_ENDS))) {
    const ends = Number(process.env.JOB_ENDS);
    ctx.deadlineTimer = setTimeout(() => {
      ctx.timedOut = true;
      const at =
        ctx.steps.length > 0
          ? `step ${ctx.steps.length} (${ctx.steps.at(-1)!.name})`
          : "the first step";
      const why = `fleet ends this job in ${(Math.max(0, ends - Date.now() / 1000) / 60).toFixed(0)} minutes, so the drive ended itself at ${at}`;
      process.stdout.write(`OUT OF TIME: ${why}\n`);
      void ctx.finish(new Failed(why)).finally(() => process.exit(1));
    }, computeDeadlineDelayMs(ends));
    ctx.deadlineTimer.unref();
  }
}

export async function stopAtDialogCheck(ctx: DriveLifecycleContext): Promise<void> {
  if (Date.now() < ctx.lookAt) return;
  const before = ctx.asks;
  ctx.asks = await ctx.dialog();
  ctx.lookAt = Date.now() + LOOK_EVERY * 1000;
  if (before && ctx.asks && before.hwndHex && before.hwndHex === ctx.asks.hwndHex) {
    const buttons = Array.isArray(ctx.asks.buttons)
      ? ctx.asks.buttons.map((b) => String((b as { text?: string }).text ?? ""))
      : [];
    const pidText = typeof ctx.asks.pid === "number" ? String(ctx.asks.pid) : "<pid>";
    const how = `Read it again: dotnet tool run pe-revit -- seat dialogs --pid ${pidText} --json. This drive's next run starts a clean Revit.`;
    const body =
      typeof ctx.asks.bodyText === "string" && ctx.asks.bodyText ? [ctx.asks.bodyText] : [];
    throw new Failed(
      `Revit is waiting on the dialog ${JSON.stringify(ctx.asks.title)}, with buttons ${JSON.stringify(buttons)}`,
      "",
      [...body, how].join("\n"),
    );
  }
}

export async function pollUntil<T>(
  ctx: DriveLifecycleContext,
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  limitSec: number,
  showing: () => unknown = () => "",
  why: () => string = () => "",
): Promise<T> {
  const deadline = Date.now() + limitSec * 1000;
  let lastValue: unknown;
  for (;;) {
    lastValue = await probe();
    if (lastValue) return lastValue as T;
    ctx.yieldToPerson();
    await stopAtDialogCheck(ctx);
    if (Date.now() > deadline) {
      const shown = showing();
      throw new Failed(
        `${why() || `still ${JSON.stringify(lastValue)}`} after ${limitSec.toFixed(0)} s`,
        "",
        typeof shown === "string" ? shown : JSON.stringify(shown, null, 2),
      );
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function runStep<T>(
  ctx: DriveLifecycleContext,
  name: string,
  fn: (row: StepRecord) => Promise<T> | T,
): Promise<T> {
  const row: StepRecord = {
    step: ctx.steps.length + 1,
    name,
    ok: false,
    seconds: 0,
    evidence: null,
  };
  ctx.steps.push(row);
  const began = Date.now();
  ctx.asks = null;
  ctx.lookAt = began + LOOK_EVERY * 1000;
  let shown: Failed | null = null;
  try {
    ctx.yieldToPerson();
    const result = await fn(row);
    row.ok = true;
    return result;
  } catch (error) {
    if (error instanceof Deferred) {
      row.deferred = error.message;
      throw error;
    }
    shown =
      error instanceof Failed
        ? error
        : new Failed(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    row.failure = shown.message;
    throw new Failed(
      `step ${row.step} (${name}): ${shown.message}`,
      shown.did,
      shown.output,
      shown.codes,
    );
  } finally {
    row.seconds = Math.round(((Date.now() - began) / 1000) * 10) / 10;
    const said = row.deferred
      ? "DEFER"
      : !row.ok
        ? "FAIL"
        : row.known
          ? `KNOWN FAULT ${row.known}`
          : row.refused
            ? "REFUSED (expected)"
            : "PASS";
    process.stdout.write(`${said} ${row.step} ${name} ${row.seconds} s\n`);
    if (row.deferred) process.stdout.write(`  why: ${shortText(row.deferred)}\n`);
    else if (row.failure && shown) {
      process.stdout.write(
        `  why: ${shortText(shown.message)}${shown.did ? `\n  did: ${shortText(shown.did)}` : ""}${row.evidence ? `\n  evidence: ${row.evidence}` : ""}${shown.output.trim() ? `\n  output ends:\n${tailLines(shown.output)}` : ""}\n`,
      );
    }
  }
}
