import type {
  automationAtSchema,
  automationEventSchema,
  automationsConfigureRequestSchema,
  automationsConfigureResultSchema,
  automationsListSchema,
  automationScopeSchema,
  peaRunRequestSchema,
  peaRunResultSchema,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import {
  installedNodeApp,
  podNodeArgs,
  podSdkDirectory,
} from "@pe/host-contracts/node/service-identity";
import { spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import { peDbSchema, type PeDb } from "@pe/host-internal/sqlite";
import { and, eq } from "drizzle-orm";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { z } from "zod";
import { storeObserved } from "./observed.ts";
import {
  activePackages,
  listPackages,
  productPodsRoots,
  type AdmittedPackage,
} from "./pod-index.ts";

type AutomationAt = z.infer<typeof automationAtSchema>;
type AutomationEvent = z.infer<typeof automationEventSchema>;
type AutomationScope = z.infer<typeof automationScopeSchema>;
type AutomationsList = z.infer<typeof automationsListSchema>;
type AutomationItem = AutomationsList["automations"][number];
type AutomationRunStatus = AutomationItem["lastStatus"];
type RunnerScope = AutomationsList["runnerScopes"][number];
type AutomationsConfigureRequest = z.infer<typeof automationsConfigureRequestSchema>;
type AutomationsConfigureResult = z.infer<typeof automationsConfigureResultSchema>;
type PeaRunRequest = z.infer<typeof peaRunRequestSchema>;
type PeaRunResult = z.infer<typeof peaRunResultSchema>;

const podTsconfigPath = "C:/ProgramData/Positive Energy/Pe.Tools/tsconfig.pod.json";

const { kv } = peDbSchema;
const NS = "pod-automations";
const THREAD_NS = "pod-automation-threads";
const FIXED_TIME_GRACE_MS = 10 * 60_000;
const SLEEP_JUMP_MS = 120_000;
const MAX_WEBHOOK_BYTES = 256 * 1024;
const WEBHOOK_BODY_TIMEOUT_MS = 10_000;
const HOOK_PREFIX = "/pe/hooks/";

const runnerConfigSchema = z.strictObject({
  runnerScopes: z.array(z.enum(["project", "firm"])).default([]),
});

const storedAutomationStateSchema = z.strictObject({
  enabledOverride: z.boolean().optional(),
  lastRunAt: z.int().nullable().default(null),
  lastDaySlot: z.string().nullable().default(null),
  lastStatus: z.enum(["never", "running", "succeeded", "failed"]).default("never"),
  lastError: z.string().nullable().default(null),
  webhookToken: z.string().optional(),
});

type StoredAutomationState = z.infer<typeof storedAutomationStateSchema>;

type HostAutomationEvent =
  | { readonly kind: "wake"; readonly detail?: Record<string, unknown> }
  | { readonly kind: "tray.idle"; readonly detail?: Record<string, unknown> }
  | { readonly kind: "revit.sync"; readonly detail?: Record<string, unknown> }
  | { readonly kind: "home.changed"; readonly detail?: Record<string, unknown> };

export type T3ThreadRun = (input: {
  readonly prompt: string;
  readonly title?: string;
  readonly threadId?: string;
  readonly threadMode?: "new_thread" | "fresh_session" | "continue";
  readonly modelSelection?: unknown;
}) => Promise<{ readonly threadId: string; readonly reused: boolean }>;

export interface AutomationDescriptor {
  readonly id: string;
  readonly podId: string;
  readonly sourcePath: string;
  readonly file: string;
  readonly name: string | null;
  readonly scope: AutomationScope;
  readonly everyMinutes?: number;
  readonly at?: AutomationAt;
  readonly on?: readonly AutomationEvent[];
  readonly webhookSlug: string | null;
}

export interface PodAutomationsService {
  readonly start: () => () => void;
  readonly list: () => Promise<AutomationsList>;
  readonly configure: (input: AutomationsConfigureRequest) => Promise<AutomationsConfigureResult>;
  readonly emitEvent: (event: HostAutomationEvent) => void;
  readonly handleWebhook: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly runPea: (input: PeaRunRequest) => Promise<PeaRunResult>;
  readonly tickNow: (now?: Date) => Promise<void>;
}

function automationId(podId: string, sourcePath: string): string {
  return `${podId}/${sourcePath}`;
}

function webhookSlugOf(sourcePath: string): string {
  return sourcePath.replace(/\.ts$/i, "").replace(/^jobs\//i, "");
}

function parseTimeOfDay(time: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function localDayKey(now: Date): string {
  const y = String(now.getFullYear()).padStart(4, "0");
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isAtDue(
  at: AutomationAt,
  now: Date,
  lastDaySlot: string | null,
): { due: boolean; dayKey: string; catchUp: boolean } {
  const dayKey = localDayKey(now);
  const parsed = parseTimeOfDay(at.time);
  if (!parsed) return { due: false, dayKey, catchUp: false };
  if (at.weekdays && !at.weekdays.includes(now.getDay()))
    return { due: false, dayKey, catchUp: false };
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    parsed.hour,
    parsed.minute,
    0,
    0,
  ).getTime();
  const elapsed = now.getTime() - target;
  if (elapsed < 0 || lastDaySlot === dayKey) return { due: false, dayKey, catchUp: false };
  if (at.catchUp === false && elapsed > FIXED_TIME_GRACE_MS)
    return { due: false, dayKey, catchUp: false };
  return { due: true, dayKey, catchUp: elapsed > FIXED_TIME_GRACE_MS };
}

export function scopeAllowsAutoRun(
  scope: AutomationScope,
  runnerScopes: readonly RunnerScope[],
): boolean {
  return scope === "user" || runnerScopes.includes(scope);
}

export function verifyWebhookAuth(
  token: string,
  headers: IncomingMessage["headers"],
  rawBody: Buffer,
): boolean {
  const auth = headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) {
      const provided = Buffer.from(match[1]!, "utf8");
      const expected = Buffer.from(token, "utf8");
      if (provided.length === expected.length && timingSafeEqual(provided, expected)) return true;
    }
  }
  const sig = headers["x-pe-signature-256"];
  if (typeof sig === "string") {
    const cleaned = sig.trim().replace(/^sha256=/i, "");
    const expected = createHmac("sha256", token).update(rawBody).digest("hex");
    const provided = Buffer.from(cleaned, "utf8");
    const target = Buffer.from(expected, "utf8");
    if (provided.length === target.length && timingSafeEqual(provided, target)) return true;
  }
  return false;
}

function extractAutomations(pods: readonly AdmittedPackage[]): AutomationDescriptor[] {
  const out: AutomationDescriptor[] = [];
  for (const pod of pods) {
    for (const ep of pod.entrypoints) {
      if (!ep.sourcePath.endsWith(".ts")) continue;
      if (ep.everyMinutes === undefined && ep.at === undefined && !ep.on?.length) continue;
      const scope: AutomationScope = ep.scope ?? "user";
      const hasWebhook = ep.on?.includes("webhook") ?? false;
      out.push({
        id: automationId(pod.id, ep.sourcePath),
        podId: pod.id,
        sourcePath: ep.sourcePath,
        file: join(pod.directory, ep.sourcePath),
        name: ep.name,
        scope,
        ...(ep.everyMinutes === undefined ? {} : { everyMinutes: ep.everyMinutes }),
        ...(ep.at === undefined ? {} : { at: ep.at }),
        ...(ep.on === undefined ? {} : { on: ep.on }),
        webhookSlug: hasWebhook ? webhookSlugOf(ep.sourcePath) : null,
      });
    }
  }
  return out;
}

function pointEditorsAtSdk() {
  if (process.platform !== "win32" || (!installedNodeApp() && existsSync(podTsconfigPath))) return;
  mkdirSync(dirname(podTsconfigPath), { recursive: true });
  writeFileSync(
    podTsconfigPath,
    `${JSON.stringify({ extends: `${podSdkDirectory().replaceAll("\\", "/")}/tsconfig.json` })}\n`,
  );
}

function readDbJson<T>(db: PeDb, ns: string, key: string, schema: z.ZodType<T>, fallback: T): T {
  const row = db.db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, ns), eq(kv.key, key)))
    .limit(1)
    .get();
  if (!row) return fallback;
  try {
    return schema.parse(JSON.parse(row.value));
  } catch {
    return fallback;
  }
}

function writeDbJson(db: PeDb, ns: string, key: string, value: unknown): void {
  const serialized = JSON.stringify(value);
  db.transaction(`pod-automations.${key}`, (tx) => {
    tx.insert(kv)
      .values({ ns, key, value: serialized })
      .onConflictDoUpdate({ target: [kv.ns, kv.key], set: { value: serialized } })
      .run();
  });
}

function defaultState(): StoredAutomationState {
  return {
    lastRunAt: null,
    lastDaySlot: null,
    lastStatus: "never",
    lastError: null,
  };
}

function readBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = WEBHOOK_BODY_TIMEOUT_MS,
): Promise<Buffer | "too_large" | "timeout"> {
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
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    timer.unref();
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        finish("too_large");
        return;
      }
      chunks.push(chunk);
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

export interface PodAutomationsOptions {
  readonly db: PeDb;
  readonly everyMs?: number;
  readonly initialDelayMs?: number;
  readonly loadPackages?: () => Promise<readonly AdmittedPackage[]>;
  readonly spawnJob?: (
    desc: AutomationDescriptor,
    payload: Record<string, unknown>,
  ) => Promise<{ exitCode: number | null; stderr: string }>;
  readonly runThread?: T3ThreadRun;
  readonly recordObserved?: boolean;
}

export function createPodAutomations(options: PodAutomationsOptions): PodAutomationsService {
  const { db } = options;
  const everyMs = options.everyMs ?? 60_000;
  const initialDelayMs = options.initialDelayMs ?? 15_000;
  const loadPods =
    options.loadPackages ??
    (async () => {
      const listing = await listPackages({ podsRoots: productPodsRoots(), wait: "background" });
      return activePackages(listing.packages);
    });
  const running = new Map<string, { child?: ChildProcess }>();
  let stopped = false;
  let ticking = false;
  let lastTickMs = Date.now();

  const runnerScopes = (): RunnerScope[] =>
    readDbJson(db, NS, "config", runnerConfigSchema, { runnerScopes: [] }).runnerScopes;

  const stateOf = (id: string): StoredAutomationState =>
    readDbJson(db, NS, `a:${id}`, storedAutomationStateSchema, defaultState());

  const saveState = (id: string, next: StoredAutomationState) =>
    writeDbJson(db, NS, `a:${id}`, next);

  const recordRunObservation = (
    desc: AutomationDescriptor,
    at: number,
    through: number,
    status: "succeeded" | "failed",
    trigger: string,
    error: string | null,
  ) => {
    if (options.recordObserved === false) return;
    try {
      db.transaction("pod-automations.observe", (tx) =>
        storeObserved(
          tx,
          {
            from: "pod-automations",
            rows: [
              {
                id: `${desc.id}:${at}`,
                at,
                through,
                kind: status === "failed" ? "automation.failed" : "automation.run",
                title: `${desc.name ?? desc.sourcePath} (${trigger})`,
                data: {
                  automationId: desc.id,
                  podId: desc.podId,
                  scope: desc.scope,
                  trigger,
                  status,
                  ...(error ? { error } : {}),
                },
              },
            ],
          },
          through,
        ),
      );
    } catch {}
  };

  const launch = (
    desc: AutomationDescriptor,
    payload: Record<string, unknown>,
    daySlot?: string,
  ): boolean => {
    if (running.has(desc.id)) return false;
    const startedAt = Date.now();
    const trigger = typeof payload.trigger === "string" ? payload.trigger : "manual";
    const prev = stateOf(desc.id);
    saveState(desc.id, {
      ...prev,
      lastRunAt: startedAt,
      lastDaySlot: daySlot ?? prev.lastDaySlot,
      lastStatus: "running",
      lastError: null,
    });

    const finish = (exitCode: number | null, stderr: string) => {
      running.delete(desc.id);
      const finishedAt = Date.now();
      const failed = exitCode !== 0;
      const errText = failed
        ? `${exitCode === null ? "terminated" : `exited ${exitCode}`}${stderr.trim() ? `: ${stderr.trim()}` : ""}`.slice(
            0,
            600,
          )
        : null;
      if (errText) console.warn(`pe-plugin: Pod automation ${desc.id} ${errText}`);
      const latest = stateOf(desc.id);
      const status: AutomationRunStatus = failed ? "failed" : "succeeded";
      saveState(desc.id, {
        ...latest,
        lastRunAt: startedAt,
        lastDaySlot: daySlot ?? latest.lastDaySlot,
        lastStatus: status,
        lastError: errText,
      });
      recordRunObservation(desc, startedAt, finishedAt, status, trigger, errText);
    };

    if (options.spawnJob) {
      running.set(desc.id, {});
      void options.spawnJob(desc, payload).then(
        ({ exitCode, stderr }) => finish(exitCode, stderr),
        (error) => finish(1, String(error)),
      );
      return true;
    }

    const child = spawnHostChild(
      "pod-job",
      process.execPath,
      [...podNodeArgs(desc.file), JSON.stringify(payload)],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr = (stderr + String(chunk)).slice(-600)));
    let settled = false;
    const settle = (code: number | null, extra = "") => {
      if (settled) return;
      settled = true;
      finish(code, extra || stderr);
    };
    child.on("error", (error) => settle(1, String(error)));
    child.on("exit", (code) => settle(code));
    running.set(desc.id, { child });
    return true;
  };

  const evaluateClock = async (now: Date, wakeTriggered = false) => {
    const pods = await loadPods();
    if (stopped) return;
    const descriptors = extractAutomations(pods);
    const wanted = new Set(descriptors.map((d) => d.id));
    for (const [id, entry] of running) if (!wanted.has(id)) entry.child?.kill();
    const scopes = runnerScopes();
    for (const desc of descriptors) {
      const state = stateOf(desc.id);
      if (state.enabledOverride === false) continue;
      if (!scopeAllowsAutoRun(desc.scope, scopes)) continue;
      if (running.has(desc.id)) continue;
      if (desc.everyMinutes !== undefined) {
        const last = state.lastRunAt ?? 0;
        if (now.getTime() - last >= desc.everyMinutes * 60_000) {
          launch(desc, { trigger: wakeTriggered ? "wake" : "interval" });
          continue;
        }
      }
      if (desc.at) {
        const check = isAtDue(desc.at, now, state.lastDaySlot);
        if (check.due) {
          launch(
            desc,
            { trigger: "at", dayKey: check.dayKey, catchUp: check.catchUp },
            check.dayKey,
          );
        }
      }
    }
  };

  const dispatchEvent = async (event: HostAutomationEvent, now = new Date()) => {
    const pods = await loadPods();
    if (stopped) return;
    const descriptors = extractAutomations(pods);
    const scopes = runnerScopes();
    for (const desc of descriptors) {
      if (!desc.on?.includes(event.kind)) continue;
      const state = stateOf(desc.id);
      if (state.enabledOverride === false) continue;
      if (!scopeAllowsAutoRun(desc.scope, scopes)) continue;
      launch(desc, { trigger: event.kind, ...event.detail });
    }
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

  const list = async (): Promise<AutomationsList> => {
    const pods = await loadPods();
    const scopes = runnerScopes();
    const automations: AutomationItem[] = extractAutomations(pods).map((desc) => {
      const state = stateOf(desc.id);
      const enabled = state.enabledOverride !== false;
      const willAutoRun = enabled && scopeAllowsAutoRun(desc.scope, scopes);
      return {
        id: desc.id,
        podId: desc.podId,
        sourcePath: desc.sourcePath,
        name: desc.name,
        scope: desc.scope,
        ...(desc.everyMinutes === undefined ? {} : { everyMinutes: desc.everyMinutes }),
        ...(desc.at === undefined ? {} : { at: desc.at }),
        ...(desc.on === undefined ? {} : { on: [...desc.on] }),
        enabled,
        willAutoRun,
        lastRunAt: state.lastRunAt,
        lastStatus: running.has(desc.id) ? "running" : state.lastStatus,
        lastError: state.lastError,
        webhookPath:
          desc.webhookSlug === null
            ? null
            : `${HOOK_PREFIX}${encodeURIComponent(desc.podId)}/${desc.webhookSlug}`,
        hasWebhookToken: Boolean(state.webhookToken),
      };
    });
    return { runnerScopes: scopes, automations };
  };

  const configure = async (
    input: AutomationsConfigureRequest,
  ): Promise<AutomationsConfigureResult> => {
    let scopes = runnerScopes();
    if (input.runnerScopes !== undefined) {
      scopes = [...new Set(input.runnerScopes)];
      writeDbJson(db, NS, "config", { runnerScopes: scopes });
    }
    let webhookToken: string | undefined;
    if (input.automation) {
      const prev = stateOf(input.automation.id);
      const next: StoredAutomationState = { ...prev };
      if (input.automation.enabled !== undefined) next.enabledOverride = input.automation.enabled;
      if (input.automation.rotateWebhookToken) {
        webhookToken = randomBytes(24).toString("hex");
        next.webhookToken = webhookToken;
      }
      saveState(input.automation.id, next);
    }
    return webhookToken ? { runnerScopes: scopes, webhookToken } : { runnerScopes: scopes };
  };

  const handleWebhook = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Webhook endpoints accept POST only." });
      return;
    }
    const parsedUrl = new URL(req.url ?? "/", "http://pe.invalid");
    const rest = parsedUrl.pathname.slice(HOOK_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) {
      sendJson(res, 404, { error: "Unknown webhook path." });
      return;
    }
    const podId = decodeURIComponent(rest.slice(0, slash));
    const slug = decodeURIComponent(rest.slice(slash + 1)).replace(/\/+$/, "");
    const pods = await loadPods();
    const desc = extractAutomations(pods).find(
      (each) =>
        each.podId === podId &&
        each.webhookSlug !== null &&
        (each.webhookSlug === slug || each.sourcePath.replace(/\.ts$/i, "") === slug),
    );
    if (!desc) {
      sendJson(res, 404, { error: "No webhook automation matches this path." });
      return;
    }
    const state = stateOf(desc.id);
    if (state.enabledOverride === false) {
      sendJson(res, 409, { error: "This automation is disabled on this machine." });
      return;
    }
    if (!scopeAllowsAutoRun(desc.scope, runnerScopes())) {
      sendJson(res, 409, {
        error: `This machine is not enrolled as a runner for ${desc.scope}-scope automations.`,
      });
      return;
    }
    if (!state.webhookToken) {
      sendJson(res, 401, { error: "Webhook token is not configured for this automation." });
      return;
    }
    const rawBody = await readBody(req, MAX_WEBHOOK_BYTES);
    if (rawBody === "timeout") {
      sendJson(res, 408, { error: "Webhook request body timed out." });
      return;
    }
    if (rawBody === "too_large") {
      sendJson(res, 413, { error: "Webhook payload exceeds 256 KiB." });
      return;
    }
    if (!verifyWebhookAuth(state.webhookToken, req.headers, rawBody)) {
      sendJson(res, 401, { error: "Invalid webhook token or signature." });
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
    const accepted = launch(desc, {
      trigger: "webhook",
      receivedAt: Date.now(),
      method: req.method,
      headers: safeHeaders,
      query: Object.fromEntries(parsedUrl.searchParams),
      body,
    });
    sendJson(res, accepted ? 202 : 200, {
      accepted,
      alreadyRunning: !accepted,
      automationId: desc.id,
    });
  };

  const runPea = async (input: PeaRunRequest): Promise<PeaRunResult> => {
    if (!options.runThread)
      throw new Error("T3 runtime on this host does not expose threads.run yet.");
    const mode = input.threadMode ?? (input.threadKey ? "fresh_session" : "new_thread");
    const savedThreadId =
      input.threadKey && mode !== "new_thread"
        ? readDbJson(db, THREAD_NS, input.threadKey, z.string(), "") || undefined
        : undefined;
    const result = await options.runThread({
      prompt: input.prompt,
      ...(input.title ? { title: input.title } : {}),
      ...(savedThreadId ? { threadId: savedThreadId } : {}),
      threadMode: mode,
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
    });
    if (input.threadKey && mode !== "new_thread")
      writeDbJson(db, THREAD_NS, input.threadKey, result.threadId);
    return result;
  };

  const emitEvent = (event: HostAutomationEvent) => {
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
      console.warn(`pe-plugin: Pod automations tick failed: ${String(error).slice(0, 300)}`);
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
      for (const { child } of running.values()) child?.kill();
    };
  };

  return { start, list, configure, emitEvent, handleWebhook, runPea, tickNow };
}

export function runPodScript(
  file: string,
  {
    context,
    input,
    timeoutSeconds = 120,
  }: { context: string; input?: unknown; timeoutSeconds?: number },
) {
  return new Promise<{ exitCode: number | null; output: unknown; problems: string }>((resolve) => {
    const child = spawnHostChild(
      "pod-script",
      process.execPath,
      [...podNodeArgs(file), JSON.stringify(input ?? {})],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, [HOST_CONTEXT_VARIABLE]: context },
      },
    );
    let out = "";
    let problems = "";
    child.stdout?.on("data", (chunk) => (out = (out + String(chunk)).slice(0, 64_000)));
    child.stderr?.on("data", (chunk) => (problems = (problems + String(chunk)).slice(-4000)));
    const timer = setTimeout(() => child.kill(), timeoutSeconds * 1000);
    const done = (exitCode: number | null, failure = "") => {
      clearTimeout(timer);
      let output: unknown = out.trim();
      try {
        output = JSON.parse(out);
      } catch {}
      resolve({ exitCode, output, problems: (problems + failure).trim() });
    };
    child.on("error", (error) => done(null, String(error)));
    child.on("exit", (code) =>
      done(code, code === null ? `stopped after ${timeoutSeconds} s` : ""),
    );
  });
}
