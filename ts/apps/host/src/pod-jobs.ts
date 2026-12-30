import type { peaRunRequestSchema, peaRunResultSchema } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import {
  installedNodeApp,
  podNodeArgs,
  podSdkDirectory,
} from "@pe/host-contracts/node/service-identity";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import type { TsOnlyOperationSchemas } from "@pe/host-contracts/operation-types";
import { spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import type { PeDb } from "@pe/host-internal/sqlite";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { z } from "zod";
import { setSwitches, readSwitches, switched, type Switches } from "./switches.ts";
import { storeObserved } from "./observed.ts";
import {
  activePackages,
  listPackages,
  productPodsRoots,
  type AdmittedPackage,
  type automationAtSchema,
  type automationEventSchema,
  type automationScopeSchema,
} from "./pod-index.ts";

type JobAt = z.infer<typeof automationAtSchema>;
type JobEvent = Exclude<z.infer<typeof automationEventSchema>, "webhook">;
type JobScope = z.infer<typeof automationScopeSchema>;
type PeaRunRequest = z.infer<typeof peaRunRequestSchema>;
type PeaRunResult = z.infer<typeof peaRunResultSchema>;
type JobsView = TsOnlyOperationSchemas["pod.jobs"]["response"]["Type"];
type JobsSetRequest = TsOnlyOperationSchemas["pod.jobs.set"]["request"]["Type"];
type PodJob = TsOnlyOperationSchemas["pod.jobs.run"]["response"]["Type"]["job"];
type JobsSet = { runner: Switches["runnerFor"]; job?: PodJob; webhookToken?: string };

const podTsconfigPath = "C:/ProgramData/Positive Energy/Pe.Tools/tsconfig.pod.json";

const JOB_KIND = "pod-job";
const LOCK_KIND = "pod-job-lock";
const THREAD_KIND = "pod-job-thread";
const CRASH_MESSAGE = "Pe stopped before this run finished.";
const LATE_MS = 10 * 60_000;
const SLEEP_JUMP_MS = 120_000;
const MAX_WEBHOOK_BYTES = 16 * 1024;
const WEBHOOK_BODY_TIMEOUT_MS = 10_000;
const HOOK_PREFIX = "/pe/hooks/";
const OUTPUT_TAIL = 4000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const EVENT_WORDS: Record<JobEvent | "webhook", string> = {
  wake: "this computer wakes or Pe starts",
  "tray.idle": "you step away from this computer",
  "revit.sync": "a Revit model is synchronized",
  webhook: "its web address is called",
};

const stateSchema = z.strictObject({
  since: z.int(),
  slot: z.string().nullable().default(null),
  last: z
    .strictObject({
      at: z.int(),
      trigger: z.string(),
      status: z.enum(["running", "succeeded", "failed"]),
      ms: z.int(),
      output: z.string(),
      error: z.string().nullable(),
    })
    .nullable()
    .default(null),
});
type JobState = z.infer<typeof stateSchema>;

type HostJobEvent = { readonly kind: JobEvent; readonly detail?: Record<string, unknown> };

export type T3ThreadRun = (input: {
  readonly prompt: string;
  readonly title?: string;
  readonly threadId?: string;
  readonly threadMode?: "new_thread" | "fresh_session" | "continue";
  readonly modelSelection?: unknown;
}) => Promise<{ readonly threadId: string; readonly reused: boolean }>;

interface Job {
  readonly id: string;
  readonly podId: string;
  readonly sourcePath: string;
  readonly file: string;
  readonly name: string | null;
  readonly scope: JobScope;
  readonly everyMinutes?: number;
  readonly at?: JobAt;
  readonly on: readonly (JobEvent | "webhook")[];
  readonly hookPath: string | null;
}

export class JobRefused extends Error {}

export interface PodJobs {
  readonly start: () => () => void;
  readonly list: (pod?: string) => Promise<JobsView>;
  readonly run: (
    job: string,
    input?: Record<string, unknown>,
    waitSeconds?: number,
  ) => Promise<{
    started: boolean;
    job: PodJob;
  }>;
  readonly set: (input: JobsSetRequest) => Promise<JobsSet>;
  readonly emitEvent: (event: HostJobEvent) => void;
  readonly handleWebhook: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly runPea: (input: PeaRunRequest) => Promise<PeaRunResult>;
  readonly tickNow: (now?: Date) => Promise<void>;
}

const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");

export function localDayKey(day: Date): string {
  return `${String(day.getFullYear()).padStart(4, "0")}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

function localIso(ms: number): string {
  const d = new Date(ms);
  const offset = -d.getTimezoneOffset();
  return `${localDayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${offset < 0 ? "-" : "+"}${pad(Math.trunc(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function slot(at: JobAt, now: Date, step: 1 | -1): { key: string; at: number } | null {
  const [hour, minute] = at.time.split(":").map(Number);
  for (let days = 0; days <= 7; days++) {
    const day = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + step * days,
      hour,
      minute,
    );
    if (step < 0 ? day.getTime() > now.getTime() : day.getTime() <= now.getTime()) continue;
    if (at.weekdays && !at.weekdays.includes(day.getDay())) continue;
    return { key: localDayKey(day), at: day.getTime() };
  }
  return null;
}

export function atDue(
  at: JobAt,
  now: Date,
  state: { since: number; slot: string | null },
): { due: false; missed: number | null } | { due: true; dayKey: string; catchUp: boolean } {
  const latest = slot(at, now, -1);
  if (!latest || latest.at < state.since || latest.key === state.slot)
    return { due: false, missed: null };
  const catchUp = now.getTime() - latest.at > LATE_MS;
  if (catchUp && at.catchUp === false) return { due: false, missed: latest.at };
  return { due: true, dayKey: latest.key, catchUp };
}

export function verifyWebhookAuth(
  token: string,
  headers: IncomingMessage["headers"],
  rawBody: Buffer,
): boolean {
  const same = (given: string, wanted: string) => {
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(wanted, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const bearer = /^Bearer\s+(.+)$/i.exec(String(headers.authorization ?? "").trim());
  if (bearer && same(bearer[1]!, token)) return true;
  const sig = headers["x-pe-signature-256"];
  return (
    typeof sig === "string" &&
    same(
      sig.trim().replace(/^sha256=/i, ""),
      createHmac("sha256", token).update(rawBody).digest("hex"),
    )
  );
}

function jobsOf(pods: readonly AdmittedPackage[]): Job[] {
  return pods.flatMap((pod) =>
    pod.entrypoints
      .filter((ep) => ep.everyMinutes !== undefined || ep.at !== undefined || ep.on?.length)
      .map((ep) => ({
        id: `${pod.id}/${ep.sourcePath}`,
        podId: pod.id,
        sourcePath: ep.sourcePath,
        file: join(pod.directory, ep.sourcePath),
        name: ep.name,
        scope: ep.scope ?? "user",
        ...(ep.everyMinutes === undefined ? {} : { everyMinutes: ep.everyMinutes }),
        ...(ep.at === undefined ? {} : { at: ep.at }),
        on: ep.on ?? [],
        hookPath: ep.on?.includes("webhook")
          ? `${HOOK_PREFIX}${encodeURIComponent(pod.id)}/${ep.sourcePath.replace(/\.ts$/i, "")}`
          : null,
      })),
  );
}

function whenWords(job: Job): string {
  const parts: string[] = [];
  if (job.everyMinutes !== undefined)
    parts.push(job.everyMinutes === 1 ? "every minute" : `every ${job.everyMinutes} minutes`);
  if (job.at) {
    const days = job.at.weekdays
      ? [...job.at.weekdays]
          .sort()
          .map((d) => `${WEEKDAYS[d]}s`)
          .join(", ")
      : "every day";
    parts.push(
      `${days} at ${job.at.time}${job.at.catchUp === false ? " (skipped when this computer is off or asleep then)" : " (made up late when this computer was off or asleep then)"}`,
    );
  }
  if (job.on.length) parts.push(`when ${job.on.map((e) => EVENT_WORDS[e]).join(", or when ")}`);
  return parts.join("; ");
}

function pointEditorsAtSdk() {
  if (process.platform !== "win32" || (!installedNodeApp() && existsSync(podTsconfigPath))) return;
  mkdirSync(dirname(podTsconfigPath), { recursive: true });
  writeFileSync(
    podTsconfigPath,
    `${JSON.stringify({ extends: `${podSdkDirectory().replaceAll("\\", "/")}/tsconfig.json` })}\n`,
  );
}

const M_UPSERT =
  "INSERT INTO machine (kind, key, value_json, updated_ms) VALUES (?, ?, ?, ?) ON CONFLICT(kind, key) DO UPDATE SET value_json = excluded.value_json, updated_ms = excluded.updated_ms";
const M_LOCK =
  "INSERT OR IGNORE INTO machine (kind, key, value_json, updated_ms) VALUES (?, ?, ?, ?)";
const R_INS =
  "INSERT OR IGNORE INTO run (id, created_ms, status, receipt_json) VALUES (?, ?, 'running', ?)";
const R_UPD = "UPDATE run SET status = ?, receipt_json = ? WHERE id = ?";

function readMachine<T>(db: PeDb, kind: string, key: string, schema: z.ZodType<T>, fallback: T): T {
  const row = db.raw
    .prepare("SELECT value_json FROM machine WHERE kind = ? AND key = ? LIMIT 1")
    .get(kind, key) as { value_json?: string } | undefined;
  try {
    return row?.value_json ? schema.parse(JSON.parse(row.value_json)) : fallback;
  } catch {
    return fallback;
  }
}

function readBody(req: IncomingMessage): Promise<Buffer | "too_large" | "timeout"> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: Buffer | "too_large" | "timeout") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish("timeout"), WEBHOOK_BODY_TIMEOUT_MS);
    timer.unref();
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_WEBHOOK_BYTES) finish("too_large");
      else chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks)));
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function startPodScript(
  file: string,
  options: { context?: string; input?: unknown; timeoutSeconds?: number; tail?: number },
) {
  const child = spawnHostChild(
    "pod-script",
    process.execPath,
    [...podNodeArgs(file), JSON.stringify(options.input ?? {})],
    {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(options.context && {
        env: { ...process.env, [HOST_CONTEXT_VARIABLE]: options.context },
      }),
    },
  );
  let out = "";
  let problems = "";
  child.stdout?.on(
    "data",
    (chunk) =>
      (out = options.tail
        ? (out + String(chunk)).slice(-options.tail)
        : (out + String(chunk)).slice(0, 64_000)),
  );
  child.stderr?.on("data", (chunk) => (problems = (problems + String(chunk)).slice(-4000)));
  const timer =
    options.timeoutSeconds === undefined
      ? undefined
      : setTimeout(() => child.kill(), options.timeoutSeconds * 1000);
  const result = new Promise<{ exitCode: number | null; out: string; problems: string }>(
    (resolve) => {
      const done = (exitCode: number | null, failure = "") => {
        clearTimeout(timer);
        resolve({ exitCode, out, problems: (problems + failure).trim() });
      };
      child.on("error", (error) => done(null, String(error)));
      child.on("exit", (code) => {
        const finish = () =>
          done(
            code,
            code === null && options.timeoutSeconds !== undefined
              ? `stopped after ${options.timeoutSeconds} s`
              : "",
          );
        child.once("close", finish);
        setTimeout(finish, 500).unref();
      });
    },
  );
  return { child, result, printed: () => out.trim() };
}

export async function runPodScript(
  file: string,
  options: { context: string; input?: unknown; timeoutSeconds?: number },
) {
  const { exitCode, out, problems } = await startPodScript(file, {
    timeoutSeconds: 120,
    ...options,
  }).result;
  let output: unknown = out.trim();
  try {
    output = JSON.parse(out);
  } catch {}
  return { exitCode, output, problems };
}

export interface PodJobsOptions {
  readonly db: PeDb;
  readonly machine: StateRoot;
  readonly everyMs?: number;
  readonly initialDelayMs?: number;
  readonly origin?: () => string;
  readonly loadPackages?: () => Promise<readonly AdmittedPackage[]>;
  readonly runThread: T3ThreadRun;
}

export function createPodJobs(options: PodJobsOptions): PodJobs {
  const { db, machine } = options;
  const everyMs = options.everyMs ?? 60_000;
  const initialDelayMs = options.initialDelayMs ?? 15_000;
  const loadPods =
    options.loadPackages ??
    (async () => {
      const listing = await listPackages({ podsRoots: productPodsRoots(), wait: "background" });
      return activePackages(listing.packages);
    });
  const children = new Map<
    string,
    { child: ChildProcess; done: Promise<void>; printed: () => string }
  >();
  let stopped = false;
  let ticking = false;
  let lastTickMs = Date.now();

  const exec = (q: string, ...args: (string | number | null)[]) => db.raw.prepare(q).run(...args);
  const putM = (kind: string, key: string, value: unknown, at = Date.now()) =>
    exec(M_UPSERT, kind, key, JSON.stringify(value), at);
  const save = (id: string, next: JobState) =>
    db.transaction(`pod-jobs.${id}`, () => putM(JOB_KIND, id, next));
  const stateOf = (id: string): JobState => {
    const fresh: JobState = { since: Date.now(), slot: null, last: null };
    const state = readMachine(db, JOB_KIND, id, stateSchema, fresh);
    if (state === fresh) save(id, fresh);
    return state;
  };
  const isLocked = (id: string) =>
    Boolean(db.raw.prepare("SELECT 1 FROM machine WHERE kind = ? AND key = ?").get(LOCK_KIND, id));
  const isOff = (job: Job, decided: Switches) => decided.jobsOff.includes(job.id);
  const runsHere = (job: Job, decided: Switches) =>
    job.scope === "user" || decided.runnerFor.includes(job.scope);

  const launch = (job: Job, payload: Record<string, unknown>, daySlot?: string): boolean => {
    const at = Date.now();
    const trigger = String(payload.trigger);
    const runId = `pod-job:${job.id}:${at}`;
    const unlock = () => exec("DELETE FROM machine WHERE kind = ? AND key = ?", LOCK_KIND, job.id);
    const patchJob = (patch: Partial<JobState>, when: number) =>
      putM(
        JOB_KIND,
        job.id,
        {
          ...readMachine(db, JOB_KIND, job.id, stateSchema, {
            since: at,
            slot: daySlot ?? null,
            last: null,
          }),
          ...patch,
        },
        when,
      );
    const receipt = (status: string, extra?: Record<string, unknown>) =>
      JSON.stringify({
        kind: "pod-job",
        job: job.id,
        trigger,
        incarnation: db.incarnation,
        status,
        ...extra,
      });
    const acquired = db.transaction("pod-jobs.acquire", () => {
      const lock = JSON.stringify({ incarnation: db.incarnation, runId, startedMs: at, trigger });
      if (!exec(M_LOCK, LOCK_KIND, job.id, lock, at).changes) return false;
      patchJob(
        {
          ...(daySlot ? { slot: daySlot } : {}),
          last: { at, trigger, status: "running", ms: 0, output: "", error: null },
        },
        at,
      );
      exec(R_INS, runId, at, receipt("running"));
      return true;
    });
    if (!acquired) return false;
    let spawned: ReturnType<typeof startPodScript>;
    try {
      spawned = startPodScript(job.file, { input: payload, tail: OUTPUT_TAIL });
    } catch (error) {
      db.transaction("pod-jobs.release", unlock);
      throw error;
    }
    const { child, result, printed } = spawned;
    const done = result.then(({ exitCode, out, problems }) => {
      children.delete(job.id);
      const through = Date.now();
      const error =
        exitCode === 0
          ? null
          : `${exitCode === null ? "stopped" : `exited ${exitCode}`}${problems ? `: ${problems}` : ""}`.slice(
              0,
              2000,
            );
      if (error) console.warn(`pe-plugin: Pod job ${job.id} ${error.slice(0, 600)}`);
      const status = error ? ("failed" as const) : ("succeeded" as const);
      const ms = through - at;
      try {
        db.transaction("pod-jobs.finish", (tx) => {
          unlock();
          patchJob({ last: { at, trigger, status, ms, output: out.trim(), error } }, through);
          exec(R_UPD, status, receipt(status, { ms, error }), runId);
          const data = {
            automationId: job.id,
            podId: job.podId,
            scope: job.scope,
            trigger,
            status,
            ...(error ? { error: error.slice(0, 600) } : {}),
          };
          const row = {
            id: `${job.id}:${at}`,
            at,
            through,
            kind: error ? "automation.failed" : "automation.run",
            title: `${job.name ?? job.sourcePath} (${trigger})`,
            data,
          };
          storeObserved(tx, { from: "pod-automations", rows: [row] }, through);
        });
      } catch {}
    });
    children.set(job.id, { child, done, printed });
    return true;
  };

  const clockJobs = async () => jobsOf(await loadPods());

  const evaluateClock = async (now: Date, wakeTriggered = false) => {
    const jobs = await clockJobs();
    if (stopped) return;
    const wanted = new Set(jobs.map((d) => d.id));
    for (const [id, entry] of children) if (!wanted.has(id)) entry.child.kill();
    const decided = readSwitches(machine);
    for (const job of jobs) {
      const state = stateOf(job.id);
      if (isOff(job, decided) || !runsHere(job, decided) || isLocked(job.id)) continue;
      if (
        job.everyMinutes !== undefined &&
        now.getTime() - (state.last?.at ?? 0) >= job.everyMinutes * 60_000
      ) {
        launch(job, { trigger: wakeTriggered ? "wake" : "interval" });
        continue;
      }
      const check = job.at && atDue(job.at, now, state);
      if (check?.due)
        launch(job, { trigger: "at", dayKey: check.dayKey, catchUp: check.catchUp }, check.dayKey);
    }
  };

  const dispatchEvent = async (event: HostJobEvent, now = new Date()) => {
    const jobs = await clockJobs();
    if (stopped) return;
    const decided = readSwitches(machine);
    for (const job of jobs)
      if (job.on.includes(event.kind) && !isOff(job, decided) && runsHere(job, decided))
        launch(job, { trigger: event.kind, ...event.detail });
    if (event.kind === "wake") await evaluateClock(now, true);
  };

  const tickNow = async (now = new Date()) => {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const jumped = now.getTime() - lastTickMs > everyMs + SLEEP_JUMP_MS;
      lastTickMs = now.getTime();
      if (jumped) await dispatchEvent({ kind: "wake", detail: { resumed: true } }, now);
      else await evaluateClock(now, false);
    } finally {
      ticking = false;
    }
  };

  const rowOf = (job: Job, decided: Switches, now: Date): PodJob => {
    const state = stateOf(job.id);
    const off = isOff(job, decided);
    const token = decided.webhookTokens[job.id];
    const live = children.get(job.id);
    const own = !off && runsHere(job, decided);
    const check = job.at && atDue(job.at, now, state);
    const clock = [
      ...(job.everyMinutes === undefined
        ? []
        : [Math.max(now.getTime(), (state.last?.at ?? 0) + job.everyMinutes * 60_000)]),
      ...(job.at ? [check?.due ? now.getTime() : (slot(job.at, now, 1)?.at ?? Infinity)] : []),
    ];
    const hookOnly = job.hookPath && !clock.length && job.on.length === 1;
    return {
      job: job.id,
      script: `script:@${job.id}`,
      pod: job.podId,
      name: job.name,
      when: whenWords(job),
      scope: job.scope,
      on: !off,
      runsOnItsOwn: own && !(hookOnly && !token),
      why: off
        ? "Turned off on this computer. Turn it on with pod.jobs.set { job, on: true }."
        : !runsHere(job, decided)
          ? `This computer is not a runner for ${job.scope} jobs, so here it runs only by hand. Enroll it with pod.jobs.set { runner: ["${job.scope}"] }; enroll one computer, or every enrolled computer runs it.`
          : hookOnly && !token
            ? "Its web address refuses every call until a token is made: pod.jobs.set { job, newWebhookToken: true }."
            : null,
      next: own && clock.length ? localIso(Math.min(...clock)) : null,
      missed: check && !check.due && check.missed !== null ? localIso(check.missed) : null,
      last: state.last && {
        at: localIso(state.last.at),
        trigger: state.last.trigger,
        status: live ? "running" : state.last.status === "running" ? "failed" : state.last.status,
        seconds: Math.round((live ? now.getTime() - state.last.at : state.last.ms) / 100) / 10,
        output: live ? live.printed() : state.last.output,
        error: !live && state.last.status === "running" ? CRASH_MESSAGE : state.last.error,
      },
      webhook: job.hookPath
        ? {
            url: `${options.origin?.() ?? ""}${job.hookPath}`,
            token: token ? "set" : "missing",
          }
        : null,
    };
  };

  const list = async (pod?: string): Promise<JobsView> => {
    const now = new Date();
    const decided = readSwitches(machine);
    const pods = (await loadPods()).filter((each) => pod === undefined || each.id === pod);
    return {
      now: localIso(now.getTime()),
      runner: decided.runnerFor,
      jobs: jobsOf(pods).map((job) => rowOf(job, decided, now)),
      problems: pods.flatMap((each) =>
        each.diagnostics
          .filter((d) => d.code === "InvalidEntrypoint" || d.code === "MissingEntrypoint")
          .map((d) => ({ pod: each.id, message: `${d.path}: ${d.message}` })),
      ),
    };
  };

  const find = async (id: string) => {
    const job = (await clockJobs()).find((each) => each.id === id);
    if (!job)
      throw new JobRefused(
        `No job '${id}' on this computer. pod.jobs lists every job, and the pod.json entrypoints it could not read.`,
      );
    return job;
  };

  const run: PodJobs["run"] = async (id, input = {}, waitSeconds = 20) => {
    const job = await find(id);
    const started = launch(job, { ...input, trigger: "manual" });
    const wait = Math.min(Math.max(waitSeconds, 0), 110) * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      children.get(id)?.done,
      new Promise((resolve) => (timer = setTimeout(resolve, wait))),
    ]);
    clearTimeout(timer);
    return { started, job: rowOf(job, readSwitches(machine), new Date()) };
  };

  const set: PodJobs["set"] = async (input) => {
    const { runner } = input;
    if (runner !== undefined) setSwitches(machine, () => ({ runnerFor: [...new Set(runner)] }));
    if (input.job === undefined) {
      if (input.on !== undefined || input.newWebhookToken)
        throw new JobRefused("Name the job to change: pod.jobs lists each job's id.");
      return { runner: readSwitches(machine).runnerFor };
    }
    const job = await find(input.job);
    if (input.newWebhookToken && !job.hookPath)
      throw new JobRefused(
        `'${job.id}' has no web address. Add "webhook" to the entrypoint's "on" list in pod.json first.`,
      );
    const webhookToken = input.newWebhookToken ? randomBytes(24).toString("hex") : undefined;
    const { on } = input;
    if (on && readSwitches(machine).jobsOff.includes(job.id))
      save(job.id, { ...stateOf(job.id), since: Date.now() });
    setSwitches(machine, (now) => ({
      ...(on === undefined ? {} : { jobsOff: switched(now.jobsOff, job.id, on) }),
      ...(webhookToken ? { webhookTokens: { ...now.webhookTokens, [job.id]: webhookToken } } : {}),
    }));
    if (on === false) {
      const live = children.get(job.id);
      live?.child.kill();
      await live?.done;
    }
    const decided = readSwitches(machine);
    return {
      runner: decided.runnerFor,
      job: rowOf(job, decided, new Date()),
      ...(webhookToken ? { webhookToken } : {}),
    };
  };

  const handleWebhook = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "A job's web address accepts POST only." });
      return;
    }
    const parsedUrl = new URL(req.url ?? "/", "http://pe.invalid");
    const path = decodeURIComponent(parsedUrl.pathname).replace(/\/+$/, "");
    const decided = readSwitches(machine);
    const job = (await clockJobs()).find(
      (each) => each.hookPath !== null && decodeURIComponent(each.hookPath) === path,
    );
    if (!job) {
      sendJson(res, 404, {
        error: "No job has this web address. pod.jobs lists each job's webhook url.",
      });
      return;
    }
    if (isOff(job, decided)) {
      sendJson(res, 409, {
        error:
          "This job is turned off on this computer. pod.jobs.set { job, on: true } resumes it.",
      });
      return;
    }
    if (!runsHere(job, decided)) {
      sendJson(res, 409, {
        error: `This computer is not a runner for ${job.scope} jobs. pod.jobs.set { runner: ["${job.scope}"] } enrolls it.`,
      });
      return;
    }
    const token = decided.webhookTokens[job.id];
    if (!token) {
      sendJson(res, 401, {
        error: "This job has no token yet. pod.jobs.set { job, newWebhookToken: true } makes one.",
      });
      return;
    }
    const rawBody = await readBody(req);
    if (rawBody === "timeout") {
      sendJson(res, 408, { error: "The request body took longer than 10 seconds to arrive." });
      return;
    }
    if (rawBody === "too_large") {
      sendJson(res, 413, {
        error:
          "The body is larger than 16 KiB, the most a job takes as input. Send an id or a link and let the job fetch the rest.",
      });
      return;
    }
    if (!verifyWebhookAuth(token, req.headers, rawBody)) {
      sendJson(res, 401, {
        error:
          "Wrong token or signature. Send Authorization: Bearer <token>, or x-pe-signature-256: sha256=<HMAC-SHA256 of the body with the token>.",
      });
      return;
    }
    const textBody = rawBody.toString("utf8");
    let body: unknown = textBody;
    try {
      body = textBody ? JSON.parse(textBody) : null;
    } catch {}
    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (k === "authorization" || k === "cookie" || k === "x-pe-signature-256") continue;
      if (v !== undefined) safeHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    const accepted = launch(job, {
      trigger: "webhook",
      receivedAt: Date.now(),
      method: req.method,
      headers: safeHeaders,
      query: Object.fromEntries(parsedUrl.searchParams),
      body,
    });
    sendJson(res, accepted ? 202 : 200, { accepted, alreadyRunning: !accepted, job: job.id });
  };

  const runPea = async (input: PeaRunRequest): Promise<PeaRunResult> => {
    const mode = input.threadMode ?? (input.threadKey ? "fresh_session" : "new_thread");
    const savedThreadId =
      input.threadKey && mode !== "new_thread"
        ? readMachine(db, THREAD_KIND, input.threadKey, z.string(), "") || undefined
        : undefined;
    const result = await options.runThread({
      prompt: input.prompt,
      ...(input.title ? { title: input.title } : {}),
      ...(savedThreadId ? { threadId: savedThreadId } : {}),
      threadMode: mode,
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
    });
    if (input.threadKey && mode !== "new_thread")
      db.transaction(`pod-jobs.thread.${input.threadKey}`, () =>
        putM(THREAD_KIND, input.threadKey!, result.threadId),
      );
    return result;
  };

  const emitEvent = (event: HostJobEvent) => {
    if (stopped) return;
    void dispatchEvent(event).catch((error) =>
      console.warn(`pe-plugin: Pod event ${event.kind} failed: ${String(error).slice(0, 300)}`),
    );
  };

  const start = () => {
    try {
      pointEditorsAtSdk();
    } catch (error) {
      console.warn(`pe-plugin: could not write ${podTsconfigPath}: ${String(error).slice(0, 300)}`);
    }
    const warn = (error: unknown) =>
      console.warn(`pe-plugin: Pod jobs tick failed: ${String(error).slice(0, 300)}`);
    const first = setTimeout(
      () => void dispatchEvent({ kind: "wake", detail: { startup: true } }).catch(warn),
      initialDelayMs,
    );
    const timer = setInterval(() => void tickNow().catch(warn), everyMs);
    first.unref();
    timer.unref();
    return () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
      for (const { child } of children.values()) child.kill();
    };
  };

  return { start, list, run, set, emitEvent, handleWebhook, runPea, tickNow };
}
