import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openBrowser, type BrowserSession, type OpenBrowserOptions } from "@pe/browser";
import type { RevitAgentClient } from "@pe/revit-client/client";
import {
  driveAct,
  driveDialog,
  driveDocument,
  driveFollow,
  driveHttp,
  driveInstallExamplePod,
  driveRequest,
  driveScript,
  driveSdkCli,
  driveSessions,
  driveValue,
  runDriveCommand,
  textOf,
} from "./drive-exec.ts";
import { finishDrive } from "./drive-finish.ts";
import {
  enterDrive,
  listLeftOpen,
  pollUntil,
  runSetup,
  runStep,
  stampNow,
  stopAtDialogCheck,
} from "./drive-lifecycle.ts";
import { buildRunEnv, CHECKOUT, loadRun, runDir } from "./env.ts";
import {
  emitNeedsAndExit,
  Failed,
  maybeReexecWithSdkSource,
  NO_THREAD,
  parseDriveFlags,
  requireCli,
  secondsSinceInput,
  type SessionLock,
} from "./fleet.ts";
import {
  createTypedHostClient,
  discoverRunService,
  restartHost,
  type HttpResponse,
} from "./host.ts";
import { centralRun, endIdleRuns, templateCentralRun } from "./reuse.ts";
import { activeSessionIdFor, createSdkClient, type HostSessionRow } from "./sdk-cli.ts";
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
}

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
  watchMinutes: number | null;
  watchSince: number | null = null;
  private sdkClient: RevitAgentClient | null = null;

  constructor(name: string, opts: DriveOptions = {}) {
    this.checkout = opts.checkout ?? CHECKOUT;
    const rawArgs = opts.argv ? [...opts.argv] : process.argv.slice(2);
    if (!opts.skipPlatformGuards) {
      if (opts.needs && process.platform !== "win32") {
        emitNeedsAndExit(opts.needs, process.argv[1] || "", rawArgs);
      }
      maybeReexecWithSdkSource();
    }
    const parsed = parseDriveFlags(rawArgs);
    this.keepOpen = parsed.keepOpen;
    this.reuseSession = parsed.reuseSession;
    this.session = parsed.session;
    this.watchMinutes = parsed.whenIdleMinutes;
    this.args = parsed.remaining;
    if ("JOB_REVIT_SEAT" in process.env && !process.env.JOB_THREAD) {
      process.env.JOB_THREAD = `${NO_THREAD} (${randomUUID().slice(0, 8)})`;
    }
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

  leftOpen(): string[] {
    return listLeftOpen(this.checkout);
  }

  opened(): Record<string, unknown> {
    const file = join(this.evidence, "open.json");
    return existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)
      : {};
  }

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

  async finish(error: unknown): Promise<{ verdict: "PASS" | "FAIL" | "DEFER"; exitCode: number }> {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    if (this.sdkClient) {
      await this.sdkClient.close().catch(() => undefined);
      this.sdkClient = null;
    }
    try {
      return await finishDrive(
        {
          given: this.given,
          verdictName: this.verdictName,
          checkout: this.checkout,
          keepOpen: this.keepOpen,
          session: this.session,
          alone: this.alone,
          run: this.run,
          root: this.root,
          evidence: this.evidence,
          reused: this.reused,
          commit: this.commit,
          edited: this.edited,
          steps: this.steps,
          peers: this.peers,
          watchMinutes: this.watchMinutes,
          timedOut: this.timedOut,
          clearWatchSince: () => {
            this.watchSince = null;
          },
          opened: () => this.opened(),
          keep: (n, v, num) => this.keep(n, v, num),
          teardown: (r) => this.teardown(r),
        },
        error,
      );
    } finally {
      this.lock?.release();
      this.lock = null;
    }
  }

  yieldToPerson(): void {
    if (this.watchSince !== null && secondsSinceInput() < (Date.now() - this.watchSince) / 1000) {
      throw new Failed(
        "a person is using this computer again, so this drive stops and closes its Revit",
      );
    }
  }

  dialog(): Promise<Record<string, unknown> | null> {
    return driveDialog(this);
  }

  stopAtDialog(): Promise<void> {
    return stopAtDialogCheck(this);
  }

  step<T>(name: string, fn: (row: StepRecord) => Promise<T> | T): Promise<T> {
    return runStep(this, name, fn);
  }

  path(name: string, suffix: string, stepNum?: number): string {
    return join(
      this.evidence,
      `${this.tag}${String(stepNum ?? this.steps.length).padStart(2, "0")}-${name.replace(/[^A-Za-z0-9.-]+/g, "-").slice(0, 80)}${suffix}`,
    );
  }

  keep(name: string, value: unknown, numbered = true): string {
    const target = numbered ? this.path(name, ".json") : join(this.evidence, `${name}.json`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, textOf(value), "utf8");
    return target;
  }

  async check(name: string, truth: unknown, detail?: unknown): Promise<void> {
    await this.step(name, (row) => {
      if (detail !== undefined) row.evidence = this.keep(name, detail);
      if (!truth) {
        throw new Failed(
          `expected something true, got ${JSON.stringify(truth)}`,
          "",
          detail === undefined ? "" : textOf(detail),
        );
      }
    });
  }

  poll<T>(
    probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    limitSec: number,
    showing: () => unknown = () => "",
    why: () => string = () => "",
  ): Promise<T> {
    return pollUntil(this, probe, limitSec, showing, why);
  }

  until<T>(
    name: string,
    probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    limitSec = 60,
  ): Promise<T> {
    return this.step(name, () => this.poll(probe, limitSec));
  }

  environment(): NodeJS.ProcessEnv {
    const statePath = join(this.root, "run.json");
    if (!existsSync(statePath)) return { ...process.env };
    const state = loadRun(this.run, this.checkout);
    return state.home ? buildRunEnv(state) : { ...process.env };
  }

  setup(...rawArgs: string[]): Promise<void> {
    return runSetup(this, rawArgs);
  }

  async teardown(run?: string): Promise<void> {
    const target = run ?? this.run;
    await this.step(run ? `teardown ${run}` : "teardown", async () => {
      const receipt = await teardown(target, this.checkout);
      const livePids = Array.isArray(receipt.livePids) ? receipt.livePids : [];
      if (receipt.hostAlive || livePids.length > 0 || !receipt.sourceModelsUnchanged) {
        throw new Failed(
          `left behind hostAlive=${String(receipt.hostAlive)} livePids=${JSON.stringify(livePids)}; source models unchanged: ${String(receipt.sourceModelsUnchanged)}`,
        );
      }
    });
  }

  activeSessionId(): string {
    return activeSessionIdFor(this.run, this.checkout);
  }
  sdk(): RevitAgentClient {
    return (this.sdkClient ??= createSdkClient(loadRun(this.run, this.checkout)));
  }
  hostClient(who = "cli") {
    return createTypedHostClient(loadRun(this.run, this.checkout), who);
  }
  get origin(): string {
    const svc = discoverRunService(loadRun(this.run, this.checkout));
    if (!svc) throw new Failed("No Host service file found for this run");
    return `http://127.0.0.1:${svc.port}`;
  }
  async restartHost(opts?: {
    web?: boolean;
    reuseBuild?: boolean;
    env?: NodeJS.ProcessEnv;
  }): Promise<void> {
    await this.step("restart Host", () =>
      restartHost(this.run, { ...opts, checkout: this.checkout }),
    );
  }
  async servePages(): Promise<void> {
    if (!loadRun(this.run, this.checkout).t3Port) {
      await this.restartHost({ web: true, reuseBuild: true });
    }
  }
  requireCli(name: string, timeoutMs = 10_000): Promise<string> {
    return this.step(`${name} CLI is runnable`, () => requireCli(name, timeoutMs));
  }
  installExamplePod(name: string): Promise<void> {
    return driveInstallExamplePod(this, name);
  }
  sdkCli(name: string, args: readonly string[], opts?: { refused?: string }): Promise<unknown> {
    return driveSdkCli(this, name, args, opts);
  }
  openModel(name: string, modelPath: string, extraArgs: readonly string[] = []): Promise<unknown> {
    return this.sdkCli(name, [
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
  }
  command(
    name: string,
    argv: readonly string[],
    opts?: { limit?: number; cwd?: string; env?: NodeJS.ProcessEnv; codes?: readonly number[] },
  ): Promise<string> {
    return runDriveCommand(this, name, argv, opts);
  }
  request(
    method: string,
    reqPath: string,
    body?: unknown,
    opts?: { doc?: DocumentRow; limit?: number; who?: string },
  ): Promise<HttpResponse> {
    return driveRequest(this, method, reqPath, body, opts);
  }
  http<T = unknown>(
    name: string,
    method: string,
    reqPath: string,
    body?: unknown,
    opts?: { status?: number; doc?: DocumentRow; limit?: number },
  ): Promise<T> {
    return driveHttp<T>(this, name, method, reqPath, body, opts);
  }
  read<T = unknown>(
    name: string,
    op: string,
    req: Record<string, unknown> = {},
    opts?: { doc?: DocumentRow; limit?: number },
  ): Promise<T> {
    return this.http<T>(name, "POST", "/call", { key: op, request: req }, opts);
  }
  value<T = unknown>(
    name: string,
    read: string,
    doc: DocumentRow,
    args: Record<string, unknown> = {},
    limitSec = 900,
  ): Promise<T> {
    return driveValue<T>(this, name, read, doc, args, limitSec);
  }
  sessions(): Promise<HostSessionRow[]> {
    return driveSessions(this);
  }
  document(name?: string, limitSec = 120): Promise<DocumentRow> {
    return driveDocument(this, name, limitSec);
  }
  follow(
    command: string,
    input: Record<string, unknown>,
    target?: DocumentRow | Record<string, unknown>,
    limitSec = 600,
  ) {
    return driveFollow(this, command, input, target, limitSec);
  }
  act<T = Record<string, unknown>>(
    name: string,
    command: string,
    input: Record<string, unknown>,
    target?: DocumentRow | Record<string, unknown>,
    opts?: { refused?: string; known?: Record<string, string>; limit?: number },
  ): Promise<T> {
    return driveAct<T>(this, name, command, input, target, opts);
  }
  script<T = Record<string, unknown>>(
    name: string,
    source: string,
    doc: DocumentRow,
    opts?: { input?: Record<string, unknown>; rollback?: boolean; limit?: number },
  ): Promise<T> {
    return driveScript<T>(this, name, source, doc, opts);
  }
  templateCentral(centralPath: string, localPath: string): Promise<void> {
    return templateCentralRun(this, centralPath, localPath);
  }
  central(name: string, source?: string, opts?: { locals?: number; limit?: number }) {
    return centralRun(this, name, source, opts);
  }
  async peer(
    name: string,
    args: readonly string[] = ["--host-only"],
    opts?: { env?: NodeJS.ProcessEnv },
  ): Promise<Drive> {
    if (!args.includes("--host-only")) {
      throw new Failed(
        `peer ${name}: a peer is --host-only; one desktop drives one Revit at a time`,
      );
    }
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
  browser(opts?: OpenBrowserOptions): Promise<BrowserSession> {
    return openBrowser({
      mode: "headless",
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
      ...opts,
    });
  }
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
