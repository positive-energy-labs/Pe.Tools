import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openBrowser, type BrowserSession, type OpenBrowserOptions } from "@pe/browser";
import type { RevitAgentClient } from "@positive-energy/revit-client/client";
import {
  activeSessionIdFor,
  createSdkClient,
  createTypedHostClient,
  discoverRunService,
  restartHost,
  type HostSessionRow,
  type HttpResponse,
} from "./clients.ts";
import {
  driveAct,
  driveDocument,
  driveFollow,
  driveHttp,
  driveRequest,
  driveScript,
  driveSdkCli,
  driveSessions,
  driveValue,
  runChildCommand,
  textOf,
} from "./drive-ops.ts";
import {
  endIdleRuns,
  enterDrive,
  finishDrive,
  listLeftOpen,
  setupDrive,
  stampNow,
} from "./drive-session.ts";
import { buildRunEnv, CHECKOUT, loadRun, runDir, sleep } from "./env.ts";
import {
  Deferred,
  emitNeedsAndExit,
  Failed,
  LOOK_EVERY,
  maybeReexecWithSdkSource,
  NO_THREAD,
  parseDriveFlags,
  secondsSinceInput,
  type SessionLock,
} from "./fleet.ts";
import { setupRun } from "./setup.ts";
import { teardown } from "./teardown.ts";

export interface StepRecord {
  step: number;
  name: string;
  ok: boolean;
  seconds: number;
  evidence: string | null;
  failure?: string;
  deferred?: string;
  refused?: boolean;
  known?: string;
  argv?: string[];
  exit?: number;
}

export interface DocumentRow {
  title: string;
  key: string;
  path?: string | null;
  fence?: unknown;
  openId?: string;
  target: { kind: "document"; key: string; fence?: unknown };
}

export interface DriveOptions {
  needs?: string;
  argv?: readonly string[];
  checkout?: string;
  skipPlatformGuards?: boolean;
  setupWaitMs?: number;
}

const short = (t: string, lim = 600) =>
  t.length <= lim ? t : `${t.slice(0, lim)} (cut, ${t.length} chars)`;

export class Drive {
  readonly given: string;
  readonly name: string;
  readonly verdictName: string;
  readonly checkout: string;
  readonly keepOpen: boolean;
  readonly reuseSession: boolean;
  readonly session: string | null;
  readonly owner: string | null;
  readonly alone: boolean;
  readonly args: string[];
  readonly steps: StepRecord[] = [];
  readonly peers: string[] = [];
  run = "";
  root = "";
  evidence = "";
  reused = false;
  tag = "";
  commit = "";
  edited: string[] = [];
  last: unknown = null;
  lock: SessionLock | null = null;
  asks: Record<string, unknown> | null = null;
  lookAt = 0;
  deadlineTimer: NodeJS.Timeout | null = null;
  timedOut = false;
  pendingSetup: Promise<unknown> | null = null;
  readonly setupWaitMs: number;
  watchMinutes: number | null;
  watchSince: number | null = null;
  private sdkClient: RevitAgentClient | null = null;
  private finishPromise: Promise<{ verdict: "PASS" | "FAIL" | "DEFER"; exitCode: number }> | null =
    null;

  constructor(name: string, opts: DriveOptions = {}) {
    this.checkout = opts.checkout ?? CHECKOUT;
    this.setupWaitMs = opts.setupWaitMs ?? 120_000;
    const rawArgs = opts.argv ? [...opts.argv] : process.argv.slice(2);
    if (!opts.skipPlatformGuards) {
      if (opts.needs && process.platform !== "win32")
        emitNeedsAndExit(opts.needs, process.argv[1] || "", rawArgs);
      maybeReexecWithSdkSource();
    }
    const parsed = parseDriveFlags(rawArgs);
    ({
      keepOpen: this.keepOpen,
      reuseSession: this.reuseSession,
      session: this.session,
      whenIdleMinutes: this.watchMinutes,
      remaining: this.args,
    } = parsed);
    if ("JOB_REVIT_SEAT" in process.env && !process.env.JOB_THREAD)
      process.env.JOB_THREAD = `${NO_THREAD} (${randomUUID().slice(0, 8)})`;
    this.given = name;
    this.owner = process.env.JOB_THREAD ?? null;
    this.alone = Boolean(this.owner?.startsWith(NO_THREAD));
    this.name = this.session ?? name;
    this.verdictName = this.session ? `verdict-${name}` : "verdict";
  }

  use(run: string): void {
    this.run = run;
    this.root = runDir(run, this.checkout);
    this.evidence = join(this.root, "ev");
    mkdirSync(this.evidence, { recursive: true });
  }

  leftOpen = (): string[] => listLeftOpen(this.checkout);
  opened = (): Record<string, unknown> =>
    existsSync(join(this.evidence, "open.json"))
      ? (JSON.parse(readFileSync(join(this.evidence, "open.json"), "utf8")) as Record<
          string,
          unknown
        >)
      : {};

  record(args: readonly string[], ready: boolean): void {
    const file = join(this.root, "ev", "open.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      `${file}.tmp`,
      JSON.stringify({
        drive: this.name,
        session: this.session,
        owner: this.owner,
        args: [...args],
        ready,
        driver: process.pid,
      }),
      "utf8",
    );
    renameSync(`${file}.tmp`, file);
  }

  enter(): this {
    enterDrive(this);
    return this;
  }

  finish(error: unknown) {
    if (this.finishPromise) return this.finishPromise;
    this.finishPromise = (async () => {
      if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
      if (this.timedOut && this.pendingSetup) {
        await Promise.race([this.pendingSetup.catch(() => undefined), sleep(this.setupWaitMs)]);
      }
      await this.sdkClient?.close().catch(() => undefined);
      this.sdkClient = null;
      try {
        return await finishDrive(this, error);
      } finally {
        this.lock?.release();
        this.lock = null;
      }
    })();
    return this.finishPromise;
  }

  yieldToPerson(): void {
    if (this.watchSince !== null && secondsSinceInput() < (Date.now() - this.watchSince) / 1000) {
      throw new Failed(
        "a person is using this computer again, so this drive stops and closes its Revit",
      );
    }
  }

  async dialog(): Promise<Record<string, unknown> | null> {
    if (!this.opened().ready || loadRun(this.run, this.checkout).hostOnly) return null;
    const qs = new URLSearchParams({
      read: "dialogs",
      session: JSON.stringify({ id: this.activeSessionId() }),
    });
    const answer = await this.request("GET", `/instances/readings?${qs.toString()}`, undefined, {
      limit: LOOK_EVERY,
    }).catch(() => null);
    const dialogs = (answer?.body as { dialogs?: unknown } | null)?.dialogs;
    return Array.isArray(dialogs)
      ? (dialogs.find((w): w is Record<string, unknown> =>
          Boolean(w && typeof w === "object" && (w as { isModal?: unknown }).isModal),
        ) ?? null)
      : null;
  }

  async stopAtDialog(): Promise<void> {
    if (Date.now() < this.lookAt) return;
    const before = this.asks;
    this.asks = await this.dialog();
    this.lookAt = Date.now() + LOOK_EVERY * 1000;
    if (before && this.asks && before.hwndHex && before.hwndHex === this.asks.hwndHex) {
      throw new Failed(
        `Revit waiting on dialog ${JSON.stringify(this.asks.title)}`,
        "",
        String(this.asks.bodyText ?? ""),
      );
    }
  }

  async step<T>(name: string, fn: (row: StepRecord) => Promise<T> | T): Promise<T> {
    const row: StepRecord = {
      step: this.steps.length + 1,
      name,
      ok: false,
      seconds: 0,
      evidence: null,
    };
    this.steps.push(row);
    const began = Date.now();
    this.asks = null;
    this.lookAt = began + LOOK_EVERY * 1000;
    let shown: Failed | null = null;
    try {
      this.yieldToPerson();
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
      if (row.deferred) process.stdout.write(`  why: ${short(row.deferred)}\n`);
      else if (row.failure && shown) {
        const tail = shown.output.trim()
          ? `\n  output ends:\n${shown.output
              .trim()
              .split(/\r?\n/)
              .slice(-25)
              .map((l) => `    ${l.slice(0, 300)}`)
              .join("\n")}`
          : "";
        process.stdout.write(
          `  why: ${short(shown.message)}${shown.did ? `\n  did: ${short(shown.did)}` : ""}${row.evidence ? `\n  evidence: ${row.evidence}` : ""}${tail}\n`,
        );
      }
    }
  }

  path = (name: string, suffix: string, stepNum?: number): string =>
    join(
      this.evidence,
      `${this.tag}${String(stepNum ?? this.steps.length).padStart(2, "0")}-${name.replace(/[^A-Za-z0-9.-]+/g, "-").slice(0, 80)}${suffix}`,
    );

  keep(name: string, value: unknown, numbered = true): string {
    const target = numbered ? this.path(name, ".json") : join(this.evidence, `${name}.json`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, textOf(value), "utf8");
    return target;
  }

  check = (name: string, truth: unknown, detail?: unknown) =>
    this.step(name, (row) => {
      if (detail !== undefined) row.evidence = this.keep(name, detail);
      if (!truth)
        throw new Failed(
          `expected true, got ${JSON.stringify(truth)}`,
          "",
          detail === undefined ? "" : textOf(detail),
        );
    });

  async poll<T>(
    probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    limitSec: number,
    showing?: () => unknown,
    why?: () => string,
    allowDialog = false,
  ): Promise<T> {
    const deadline = Date.now() + limitSec * 1000;
    for (let lastValue: unknown; ; ) {
      lastValue = await probe();
      if (lastValue) return lastValue as T;
      this.yieldToPerson();
      if (!allowDialog) await this.stopAtDialog();
      if (Date.now() > deadline) {
        const msg = `${why?.() || `still ${JSON.stringify(lastValue)}`} after ${limitSec.toFixed(0)} s`;
        throw new Failed(msg, "", showing ? textOf(showing()) : "");
      }
      await sleep(500);
    }
  }

  until = <T>(
    name: string,
    probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    limitSec = 60,
    opts?: { allowDialog?: boolean },
  ) => this.step(name, () => this.poll(probe, limitSec, undefined, undefined, opts?.allowDialog));
  environment = (): NodeJS.ProcessEnv =>
    existsSync(join(this.root, "run.json"))
      ? buildRunEnv(loadRun(this.run, this.checkout))
      : { ...process.env };
  setup = (...rawArgs: string[]) => setupDrive(this, rawArgs);
  teardown = (run?: string) =>
    this.step(run ? `teardown ${run}` : "teardown", async () => {
      const r = await teardown(run ?? this.run, this.checkout);
      const livePids = Array.isArray(r.livePids) ? r.livePids : [];
      if (r.hostAlive || livePids.length > 0 || !r.sourceModelsUnchanged)
        throw new Failed(
          `left behind hostAlive=${String(r.hostAlive)} livePids=${JSON.stringify(livePids)}`,
        );
    });

  activeSessionId = () => activeSessionIdFor(this.run, this.checkout);
  sdk = (): RevitAgentClient =>
    (this.sdkClient ??= createSdkClient(loadRun(this.run, this.checkout)));
  hostClient = (who = "cli") => createTypedHostClient(loadRun(this.run, this.checkout), who);
  get origin(): string {
    const svc = discoverRunService(loadRun(this.run, this.checkout));
    if (!svc) throw new Failed("No Host service file found for this run");
    return `http://127.0.0.1:${svc.port}`;
  }
  restartHost = (opts?: { web?: boolean; reuseBuild?: boolean; env?: NodeJS.ProcessEnv }) =>
    this.step("restart Host", () => restartHost(this.run, { ...opts, checkout: this.checkout }));
  sdkCli = (name: string, args: readonly string[], opts?: { refused?: string }) =>
    driveSdkCli(this, name, args, opts);
  openModel = (name: string, modelPath: string, extraArgs: readonly string[] = []) =>
    this.sdkCli(name, [
      "docs",
      "open",
      "--launch",
      this.activeSessionId(),
      "--path",
      modelPath,
      "--links",
      "allow",
      ...extraArgs,
      "--window",
      "headless",
    ]);
  command = (
    name: string,
    argv: readonly string[],
    opts?: { limit?: number; cwd?: string; env?: NodeJS.ProcessEnv; codes?: readonly number[] },
  ) => runChildCommand(this, name, argv, opts);

  request = (
    method: string,
    reqPath: string,
    body?: unknown,
    opts?: { doc?: DocumentRow; limit?: number; who?: string },
  ): Promise<HttpResponse> => driveRequest(this, method, reqPath, body, opts);

  http = <T = unknown>(
    name: string,
    method: string,
    reqPath: string,
    body?: unknown,
    opts?: { status?: number; doc?: DocumentRow; limit?: number },
  ): Promise<T> => driveHttp<T>(this, name, method, reqPath, body, opts);

  read = <T = unknown>(
    name: string,
    op: string,
    req: Record<string, unknown> = {},
    opts?: { doc?: DocumentRow; limit?: number },
  ) => this.http<T>(name, "POST", "/call", { key: op, request: req }, opts);
  value = <T = unknown>(
    name: string,
    read: string,
    doc: DocumentRow,
    args: Record<string, unknown> = {},
    limitSec = 900,
  ) => driveValue<T>(this, name, read, doc, args, limitSec);
  sessions = (): Promise<HostSessionRow[]> => driveSessions(this);
  document = (name?: string, limitSec = 120) => driveDocument(this, name, limitSec);
  follow = (
    command: string,
    input: Record<string, unknown>,
    target?: DocumentRow | Record<string, unknown>,
    limitSec = 600,
  ) => driveFollow(this, command, input, target, limitSec);
  act = <T = Record<string, unknown>>(
    name: string,
    command: string,
    input: Record<string, unknown>,
    target?: DocumentRow | Record<string, unknown>,
    opts?: { refused?: string; known?: Record<string, string>; limit?: number },
  ) => driveAct<T>(this, name, command, input, target, opts);
  script = <T = Record<string, unknown>>(
    name: string,
    source: string,
    doc: DocumentRow,
    opts?: { input?: Record<string, unknown>; rollback?: boolean; limit?: number },
  ) => driveScript<T>(this, name, source, doc, opts);

  async peer(
    name: string,
    args: readonly string[] = ["--host-only"],
    opts?: { env?: NodeJS.ProcessEnv },
  ): Promise<Drive> {
    if (!args.includes("--host-only")) throw new Failed(`peer ${name}: a peer is --host-only`);
    const effective = args.includes("--reuse-build") ? [...args] : [...args, "--reuse-build"];
    await endIdleRuns(this);
    const peer = new Drive(`${this.name}-peer-${name}`, {
      argv: [],
      checkout: this.checkout,
      skipPlatformGuards: true,
    });
    peer.use(`${peer.name}-${stampNow()}`);
    peer.commit = this.commit;
    peer.edited = this.edited;
    this.peers.push(peer.run);
    peer.record(effective, false);
    await this.step(`setup peer ${name}`, () =>
      setupRun(peer.run, effective, { env: opts?.env, checkout: this.checkout }),
    );
    peer.record(effective, true);
    return peer;
  }

  browser = (opts?: OpenBrowserOptions): Promise<BrowserSession> =>
    openBrowser({
      mode: "headless",
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
      ...opts,
    });
}

export async function runDrive(
  name: string,
  fn: (d: Drive) => Promise<void>,
  opts: DriveOptions = {},
): Promise<void> {
  const drive = new Drive(name, opts);
  let error: unknown = null;
  try {
    drive.enter();
    await fn(drive);
  } catch (err) {
    error = err;
  }
  const outcome = await drive.finish(error);
  if (outcome.exitCode !== 0) process.exit(outcome.exitCode);
}
