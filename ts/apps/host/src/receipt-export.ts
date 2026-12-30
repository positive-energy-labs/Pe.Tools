import {
  callerSchema,
  canonicalSymbolSchema,
  readingRequestSchema,
  runReceiptBodySchema,
  everyRefusalCode,
  safeMcpMetadataSchema,
  walls,
  type Caller,
  type ActionReceipt,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { redactDiagnosticText } from "@pe/host-contracts/agent/diagnostic-redaction";
import { productPathNames } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { commandCodes as nativeCommandCodes } from "@pe/host-contracts/native-commands";
import { AuthorityDb, HostConfig, type CoreDb } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { commands } from "@pe/product-catalog/actions";
import { peRoutes } from "@pe/product-catalog/catalog";
import { isAnyOperationKey, isTsOnlyOperationKey } from "@pe/product-catalog/operations";
import { analyticsConfig, readOrCreateInstallId } from "@pe/runtime/analytics";
import { and, eq, sql } from "drizzle-orm";
import { Clock, Context, Effect, FiberSet, Layer, Schedule } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PostHog } from "posthog-node";
import { z } from "zod";
import { readActivity } from "./activity.ts";
import { receiptBuildStamp, servedWebStamp } from "./build-stamp.ts";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import {
  persistedReceiptSchema,
  receiptSchema,
  receiptStampSchema,
  type HostFactEntry,
  type Receipt,
  type ReceiptFact,
  type ReceiptJoin,
  type ReceiptProducer,
  type ReceiptStamp,
} from "./host-facts.ts";
import type { Lane } from "./local-ops.ts";
import type { RunReceipt } from "./runs/runner.ts";
import type { UpdateFact } from "./update-route.ts";
const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const words = (text: string) => text.split(" ");
const snakeKeys = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [snake(k), v]));

const mcpField = (key: string) =>
  key === "sessionId"
    ? "$session_id"
    : key === "capabilityKey"
      ? "capability_key"
      : `$mcp_${snake(key)}`;
const mcpFields = Object.keys(safeMcpMetadataSchema.shape)
  .filter((key) => key !== "faultCode" && key !== "capabilityKey")
  .map(mcpField);

const eventFields = {
  revit_document_open: words("revit_version open_document_count phase outcome duration_ms"),
  revit_closing: ["revit_version"],
  revit_process_exit: words("revit_version revit_process_session_id exit_code"),
  revit_watch_failed: words("revit_version revit_process_session_id"),
  provider_setup: words("harness setup_status duration_ms count"),
  app_boot: words("revit_version boot_to_listen_ms claim_ms claim_attempts post_update"),
  version_mismatch: ["host_version"],
  host_op: words("op origin_class ts_only outcome fault_code duration_ms status"),
  host_run: words(
    "run_id root_run_id parent_run_id language mode verdict effective_tier referenced_symbols invoked_calls imports raw_revit experimental_diagnostics failure_class duration_ms member child_run_ids origin_class",
  ),
  bridge_queue: words("op phase queue_depth wait_ms"),
  ribbon_click: ["command_code"],
  palette_action: words("palette tab item_kind mode outcome"),
  reading_timeout: words("reading_kind reading_leg elapsed_ms"),
  reading_failure: words("reading_kind reading_leg fault_code"),
  stream_fault: words("stream_kind fault_code elapsed_ms"),
  host_fault: words("route_code fault_code status claim_ms claim_attempts"),
  telemetry_dropped: words("producer count"),
  refusal_count: words("reason_code next origin_class count"),
  update_outcome: words(
    "phase outcome fault_code candidate_version from_version mode failed_leg exit_code",
  ),
  $exception: [...words("fault_code $exception_fingerprint $exception_list"), ...mcpFields],
  $mcp_tool_call: [...mcpFields, "capability_key"],
  $mcp_initialize: mcpFields,
  ui_feedback: words(
    "feedback_id comment url selector ui_component components html rect viewport picture picture_error",
  ),
  agent_feedback: words(
    "feedback_id surface expected observed workaround refs caller_kind thread_id turn_id",
  ),
} as const;

type EventName = keyof typeof eventFields;
type ExportEvent = {
  event: EventName;
  distinctId: string;
  timestamp: Date;
  properties: Record<string, unknown>;
};

const commandCodes: ReadonlySet<string> = new Set(nativeCommandCodes);
const readings = new Set(
  readingRequestSchema.options.flatMap((s) =>
    "shape" in s && "kind" in s.shape ? [s.shape.kind.value as string] : ["work"],
  ),
);
const streams = new Set(words("readings machine bridge notices"));
const routes = new Set(words("call actions feedback diagnostics mcp resources update host"));
const reasons = new Set<string>(everyRefusalCode);
const exceptionCodes = new Set(
  words("pane.failed parts.failed native.failed process.uncaught process.unhandled-rejection"),
);
const diagnosticEvents: Partial<Record<string, EventName>> = {
  "reading.timeout": "reading_timeout",
  "reading.failed": "reading_failure",
  "stream.failed": "stream_fault",
};

const actionFault = (error: string) => {
  const code = /^(?:\w*Error: )?([a-z][a-z0-9._-]*):/.exec(error)?.[1];
  return code && reasons.has(code) ? code : "action.failed";
};
const elapsed = (from: string, to: string) => {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
};
const validVersion = (v: string) =>
  v.length <= 128 && /^(dev|\d{4}|\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)$/.test(v);
const validCommon = (v: { readingKind?: string; streamKind?: string; routeCode?: string }) =>
  (!v.readingKind || readings.has(v.readingKind)) &&
  (!v.streamKind || streams.has(v.streamKind)) &&
  (!v.routeCode || routes.has(v.routeCode));
const exception = (code: string, component: string, handled: boolean) => ({
  fault_code: code,
  $exception_fingerprint: [component, code],
  $exception_list: [{ type: code, value: code, mechanism: { handled, synthetic: true } }],
});

const originClass = ({ kind }: Caller) =>
  kind === "pea" || kind === "human" || kind === "page"
    ? kind
    : kind === "external-mcp"
      ? "external"
      : "system";

const runShape = runReceiptBodySchema.shape;
type RunReceiptBody = z.infer<typeof runReceiptBodySchema>;
const csFail: [string, RegExp][] = [
  ["compile", /COMPILATION|REFERENCE_RESOLUTION/],
  ["tx_leak", /MUTATION_BLOCKED|ROLLBACK_UNCERTAIN/],
  ["irreversible_blocked", /IRREVERSIBLE/],
  ["preview_refused", /PREVIEW_/],
  [
    "refused",
    /FENCE|DOCUMENT_NOT_FOUND|MEMBER_NOT_FOUND|OPT_IN|REJECTED|INVALID_REQUEST|CENTRAL_MODEL/,
  ],
  ["cancelled", /^CANCELLED$/],
  ["timed_out", /^TIMEOUT$/],
  ["script", /^SCRIPT_RUNTIME_FAILED$/],
  ["revit", /^INTERNAL_ERROR$/],
];
const allow = (values: unknown, schema: z.ZodType<string>) =>
  Array.isArray(values)
    ? [...new Set(values.flatMap((v) => schema.safeParse(v).data ?? []))].slice(0, 64)
    : [];

export function sanitizeRunReceipt(receipt: RunReceipt, caller: Caller): RunReceiptBody | null {
  const runId = receipt.status === "running" ? undefined : uuid(receipt.runId);
  if (!runId) return null;
  const verdict =
    runShape.verdict.safeParse(
      receipt.status === "succeeded"
        ? (receipt.verdict ?? "ok")
        : receipt.verdict === "refused" && receipt.status === "failed"
          ? "refused"
          : receipt.status,
    ).data ?? "unknown";
  const experimentalDiagnostics = allow(
    receipt.experimentalDiagnostics,
    runShape.experimentalDiagnostics.element,
  );
  const tier = runShape.effectiveTier.safeParse(receipt.effectiveTier).data ?? "stable";
  const rawCalls = (receipt as { rawRevitCalls?: unknown }).rawRevitCalls;
  const mappedFailure =
    csFail.find(([, re]) => re.test(receipt.failureClass ?? ""))?.[0] ?? receipt.failureClass;
  return (
    runReceiptBodySchema.safeParse({
      kind: "run",
      runId,
      rootRunId: uuid(receipt.rootRunId) ?? runId,
      language: receipt.language,
      mode: receipt.mode,
      verdict,
      effectiveTier: tier === "stable" && experimentalDiagnostics.length ? "experimental" : tier,
      referencedSymbols: allow(receipt.referencedSymbols, canonicalSymbolSchema),
      invokedCalls: allow(receipt.invokedCalls, runShape.invokedCalls.element),
      imports: allow(receipt.imports, runShape.imports.element),
      rawRevit: allow(
        [...(receipt.rawRevit ?? []), ...(Array.isArray(rawCalls) ? rawCalls : [])],
        runShape.rawRevit.element,
      ),
      experimentalDiagnostics,
      ...(verdict === "ok"
        ? {}
        : {
            failureClass: runShape.failureClass.unwrap().safeParse(mappedFailure).data ?? "unknown",
          }),
      durationMs: Number.isFinite(receipt.durationMs) ? Math.max(0, receipt.durationMs!) : 0,
      ...(canonicalSymbolSchema.safeParse(receipt.member).data ? { member: receipt.member } : {}),
      childRunIds: allow(receipt.childRunIds, runShape.childRunIds.element),
      originClass: originClass(caller),
    }).data ?? null
  );
}

export function projectRunReceipt(
  receipt: RunReceipt,
  caller: Caller,
  stamp: ReceiptStamp,
  join?: ReceiptJoin,
): ExportEvent | null {
  const body = sanitizeRunReceipt(receipt, caller);
  return body
    ? stamped("host_run", snakeKeys(body), new Date(receipt.startedAt), stamp, {
        requestId: body.runId,
        ...callerReceiptJoin(caller),
        ...join,
      })
    : null;
}

function projectAction(action: ActionReceipt, at: Date, stamp: ReceiptStamp): ExportEvent | null {
  const operation = isAnyOperationKey(action.key);
  if ((!operation && !Object.hasOwn(commands, action.key)) || action.state === "running")
    return null;
  const actionId = uuid(action.id);
  return stamped(
    "host_op",
    {
      op: action.key,
      outcome: action.state,
      duration_ms: elapsed(action.startedAt, at.toISOString()),
      status: action.state === "succeeded" ? undefined : action.status,
      fault_code:
        action.state === "succeeded" || action.state === "cancelled" || !action.error
          ? undefined
          : actionFault(action.error),
      ts_only: !operation || isTsOnlyOperationKey(action.key),
      origin_class: originClass(action.caller),
    },
    at,
    stamp,
    { ...callerReceiptJoin(action.caller), actionId, requestId: actionId ?? randomUUID() },
  );
}

function projectReceipt({ at, body, join, stamp }: Receipt): ExportEvent | null {
  if (!stamp) return null;
  const ts = new Date(at);
  switch (body.kind) {
    case "run":
      return stamped("host_run", snakeKeys(body), ts, stamp, join);
    case "queue":
      return isAnyOperationKey(body.op)
        ? stamped(
            "bridge_queue",
            { op: body.op, phase: body.phase, queue_depth: body.depth, wait_ms: body.waitMs },
            ts,
            stamp,
            join,
          )
        : null;
    case "diagnostic": {
      if (!validCommon(body)) return null;
      const event: EventName =
        diagnosticEvents[body.code] ??
        (exceptionCodes.has(body.code) ? "$exception" : "host_fault");
      const props =
        event === "$exception"
          ? exception(body.code, stamp.component, !body.code.startsWith("process."))
          : { ...snakeKeys(body), fault_code: body.code };
      return stamped(event, props, ts, stamp, join);
    }
    case "usage": {
      const c = body.counters;
      const badPalette =
        body.event === "palette_action" &&
        (c.palette !== "do" ||
          !words("commands tasks scripts").includes(c.tab ?? "") ||
          !words("command task script").includes(c.itemKind ?? "") ||
          (c.mode && !words("read-only write").includes(c.mode)));
      if (
        !validCommon(c) ||
        (c.op && !isAnyOperationKey(c.op)) ||
        (c.commandCode && !commandCodes.has(c.commandCode)) ||
        (c.reasonCode && !reasons.has(c.reasonCode)) ||
        [c.revitVersion, c.hostVersion, c.candidateVersion, c.fromVersion].some(
          (v) => v && !validVersion(v),
        ) ||
        badPalette ||
        (body.event === "update_outcome" && c.mode && !words("automatic manual").includes(c.mode))
      )
        return null;
      return stamped(
        body.event,
        body.event === "$exception"
          ? exception(c.faultCode ?? "host.failed", stamp.component, true)
          : { ...snakeKeys(c), next: (c.reasonCode && walls[c.reasonCode]) ?? undefined },
        ts,
        stamp,
        join,
      );
    }
    case "mcp":
      return stamped(
        body.event,
        {
          ...Object.fromEntries(
            Object.entries(body.metadata).map(([key, value]) => [mcpField(key), value]),
          ),
          ...(body.event === "$exception" ? exception("mcp.failed", stamp.component, true) : {}),
        },
        ts,
        stamp,
        join,
      );
    default:
      return null;
  }
}

function stamped(
  event: EventName,
  properties: Record<string, unknown>,
  timestamp: Date,
  stamp: ReceiptStamp,
  join?: ReceiptJoin,
): ExportEvent {
  const picked = Object.fromEntries(
    eventFields[event]
      .filter((key) => properties[key] !== undefined)
      .map((key) => [key, properties[key]]),
  );
  return {
    event,
    distinctId: stamp.installId,
    timestamp,
    properties: {
      ...picked,
      install_id: stamp.installId,
      process_session_id: stamp.processSessionId,
      ...snakeKeys(join ?? {}),
      component: stamp.component,
      version: stamp.version,
      build: stamp.build,
      commit: stamp.commit,
      lane: stamp.lane,
      $geoip_disable: true,
    },
  };
}

export type InstalledPerson = { machine_name: string; windows_user: string };
const personName = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);

export function installedPerson(lane: Lane): InstalledPerson | null {
  if (lane !== "installed") return null;
  try {
    const machine_name = personName.safeParse(hostname()).data;
    const windows_user = personName.safeParse(userInfo().username).data;
    return machine_name && windows_user ? { machine_name, windows_user } : null;
  } catch (error) {
    console.warn("Installed person unavailable", error);
    return null;
  }
}

export function withPerson(properties: Record<string, unknown>, person: InstalledPerson | null) {
  return {
    ...properties,
    $set_once: undefined,
    ...(person
      ? {
          ...person,
          $process_person_profile: true,
          $set: { ...person, name: `${person.windows_user} on ${person.machine_name}` },
        }
      : {
          machine_name: undefined,
          windows_user: undefined,
          $set: undefined,
          $process_person_profile: false,
        }),
  };
}

const feedbackSchema = peRoutes["feedback.submit"].body;
const diagnosticsSchema = peRoutes["diagnostics.submit"].body;
const agentFeedbackSchema = peRoutes["agent-feedback.submit"].body;

type ProducerStamps = { host: ReceiptStamp | null; web: ReceiptStamp | null };

const DEADLINE_MS = 2000;
const { command, hostFact, opAttempt } = peDbSchema;
const receiptId = sql<string>`json_extract(${hostFact.payloadJson}, '$.id')`;

const uuid = (id: unknown) => z.uuid().safeParse(id).data;
function callerReceiptJoin(caller: Caller) {
  return caller.kind === "pea"
    ? { threadId: uuid(caller.run?.thread ?? caller.thread), turnId: uuid(caller.run?.turn) }
    : {};
}

const findReceipt = (db: CoreDb, id: string) =>
  db
    .select({ payloadJson: hostFact.payloadJson })
    .from(hostFact)
    .where(and(eq(hostFact.kind, "receipt"), eq(receiptId, id)))
    .get();

const makeReceipt = (
  body: ReceiptFact,
  join: ReceiptJoin,
  stamp: ReceiptStamp | null,
  at: number,
  source?: { id: string; at?: string },
) =>
  receiptSchema.parse({
    schema: 1,
    id: source?.id ?? randomUUID(),
    revision: 1,
    at: source?.at ?? new Date(at).toISOString(),
    body,
    join,
    stamp,
  });

function storeReceipt(db: CoreDb, receipt: Receipt, at: number, keepFirstUpdate = false) {
  const payloadJson = JSON.stringify(receipt);
  const saved = findReceipt(db, receipt.id);
  if (saved) {
    const previous = persistedReceiptSchema.safeParse(JSON.parse(saved.payloadJson)).data;
    if (
      keepFirstUpdate &&
      previous?.body.kind === "usage" &&
      previous.body.event === "update_outcome" &&
      previous.join.requestId === receipt.join.requestId
    )
      return false;
    if (!isDeepStrictEqual(JSON.parse(saved.payloadJson), JSON.parse(payloadJson)))
      throw Error("Receipt id conflicts with its committed fact");
    return false;
  }
  const runRef =
    receipt.body.kind === "document-read"
      ? `${receipt.body.run.thread}:${receipt.body.run.turn}`
      : null;
  db.insert(hostFact)
    .values({ kind: "receipt", runRef, payloadJson, createdMs: at })
    .returning({ seq: hostFact.seq })
    .get();
  return true;
}

export function actionSubscriber(stamp: ReceiptStamp | null, send?: (event: ExportEvent) => void) {
  return ({ event, at }: HostFactEntry) => {
    if (!stamp || !send || event.kind !== "receipt" || event.receipt.body.kind !== "action") return;
    const projected = projectAction(event.receipt.body.value, new Date(at), stamp);
    if (projected) send(projected);
  };
}

export function createReceiptExport(
  db: AuthorityDb["Service"],
  stamps: ProducerStamps,
  client: PostHog | undefined,
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
) {
  const person = client && stamps.host ? installedPerson(stamps.host.lane) : null;
  const webStamp = (build: string | null | undefined) =>
    stamps.web && build === stamps.web.build ? stamps.web : null;
  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>) => {
    pending.add(work);
    void work
      .catch(() => console.warn("Receipt telemetry unavailable"))
      .finally(() => pending.delete(work));
  };

  async function send({ event, distinctId, timestamp, properties }: ExportEvent) {
    if (!client || pending.size >= 64) return "failed";
    try {
      const response = await fetch(`${client.host}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(DEADLINE_MS),
        body: JSON.stringify(
          {
            api_key: client.apiKey,
            batch: [
              {
                event,
                distinct_id: distinctId,
                timestamp,
                properties: withPerson(properties, person),
              },
            ],
          },
          (key, value) =>
            key !== "api_key" && typeof value === "string" ? redactDiagnosticText(value) : value,
        ),
      });
      await response.body?.cancel();
      return response.ok ? "accepted" : "failed";
    } catch {
      return "uncertain";
    }
  }
  const enqueue = client ? (event: ExportEvent) => track(send(event)) : undefined;
  async function feedback(
    event: "ui_feedback" | "agent_feedback",
    fields: Record<string, unknown>,
    stamp: ReceiptStamp | null,
  ) {
    const feedbackId = randomUUID();
    const delivery =
      stamp && client
        ? await send(stamped(event, { ...fields, feedback_id: feedbackId }, new Date(), stamp))
        : "failed";
    return delivery === "accepted"
      ? ({ feedbackId, delivery } as const)
      : ({
          feedbackId,
          delivery,
          error:
            delivery === "uncertain"
              ? "Delivery couldn’t be confirmed. Sending again may create a duplicate."
              : "Feedback was not sent. The host didn’t save a copy.",
        } as const);
  }

  const recordEffect = Effect.fn("ReceiptExport.record")(function* (
    body: ReceiptFact,
    join: ReceiptJoin = { requestId: randomUUID() },
    stamp: ReceiptStamp | null = stamps.host,
    source?: { id: string; at?: string; keepFirstUpdate?: true },
  ) {
    const at = yield* Clock.currentTimeMillis;
    const receipt = makeReceipt(body, join, stamp, at, source);
    const inserted = yield* db.tx("receipt.record", (tx) =>
      storeReceipt(tx, receipt, at, source?.keepFirstUpdate),
    );
    if (inserted && enqueue) {
      const event = projectReceipt(receipt);
      if (event) enqueue(event);
    }
    return receipt;
  });

  const record = (...args: Parameters<typeof recordEffect>) => run(recordEffect(...args));

  const requestJoin = Effect.fn("ReceiptExport.requestJoin")(function* (requestId: string) {
    const row = yield* db.read((tx) =>
      tx
        .select({ actionId: opAttempt.commandId, receiptJson: command.receiptJson })
        .from(opAttempt)
        .innerJoin(command, eq(command.id, opAttempt.commandId))
        .where(eq(opAttempt.id, requestId))
        .get(),
    );
    if (!row) return { requestId };
    const actionId = uuid(row.actionId);
    const caller = callerSchema.safeParse(JSON.parse(row.receiptJson).caller).data;
    return {
      requestId,
      actionId,
      parentRequestId: actionId,
      ...(caller && callerReceiptJoin(caller)),
    };
  });

  return {
    stamps,
    client,
    track,
    recordEffect,
    requestJoin,
    callerReceiptJoin,
    onFact: actionSubscriber(stamps.host, enqueue),
    record,
    recordRun: (receipt: RunReceipt, caller: Caller) => {
      const body = sanitizeRunReceipt(receipt, caller);
      if (!body) return;
      track(
        record(body, { requestId: body.runId, ...callerReceiptJoin(caller) }, stamps.host, {
          id: body.runId,
          at: new Date(receipt.startedAt).toISOString(),
        }),
      );
    },
    countRefusal: (reasonCode: RefusalCode, caller: Caller) =>
      track(
        record(
          {
            kind: "usage",
            event: "refusal_count",
            counters: { reasonCode, originClass: originClass(caller), count: 1 },
          },
          { requestId: randomUUID(), turnId: callerReceiptJoin(caller).turnId },
        ),
      ),
    submitFeedback: (
      { component, ...note }: z.infer<typeof feedbackSchema>,
      build?: string | null,
    ) => feedback("ui_feedback", { ...note, ui_component: component }, webStamp(build)),
    submitAgentFeedback: (report: z.infer<typeof agentFeedbackSchema>, caller: Caller) =>
      feedback(
        "agent_feedback",
        { ...report, caller_kind: caller.kind, ...snakeKeys(callerReceiptJoin(caller)) },
        stamps.host,
      ),
    diagnostics(
      { browserSessionId, body, at }: z.infer<typeof diagnosticsSchema>,
      build?: string | null,
    ) {
      return run(
        recordEffect(body, { requestId: randomUUID(), browserSessionId }, webStamp(build), {
          id: randomUUID(),
          at,
        }),
      );
    },
    async close() {
      if (!pending.size && !client) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((resolve) => {
            timer = setTimeout(resolve, DEADLINE_MS);
          }),
        ]);
        await client?.shutdown(DEADLINE_MS);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type ReceiptExporter = ReturnType<typeof createReceiptExport>;

declare const __PE_HOST_RECEIPT_BUILD__:
  | { version: string; build: string; commit: string }
  | undefined;
function admitBuild(
  component: "host" | "web",
  metadata: unknown,
  installId: string | null,
  processSessionId: string,
  lane: Lane,
): ReceiptStamp | null {
  if (!metadata || typeof metadata !== "object") return null;
  const { version, build, commit } = metadata as Record<string, unknown>;
  return (
    receiptStampSchema.safeParse({
      version,
      build,
      commit,
      component,
      installId,
      processSessionId,
      lane,
    }).data ?? null
  );
}
export function admittedReceiptStamps(
  {
    lane,
    sourceRoot,
  }: Pick<DesktopHostConfigValue, "lane" | "sourceRoot"> = resolveDesktopHostConfig(),
) {
  const install = readOrCreateInstallId();
  const processSessionId = randomUUID();
  const hostMeta =
    typeof __PE_HOST_RECEIPT_BUILD__ !== "undefined"
      ? __PE_HOST_RECEIPT_BUILD__
      : lane === "dev"
        ? receiptBuildStamp("dev", sourceRoot ?? undefined)
        : null;
  return {
    host: admitBuild("host", hostMeta, install, processSessionId, lane),
    web: admitBuild("web", servedWebStamp, install, processSessionId, lane),
  };
}
export const activityExportPath = (rootPath: string) =>
  join(rootPath, productPathNames.logsDirectoryName, "host-activity.log.txt");

export const writeActivityExport = (db: AuthorityDb["Service"], file: string, previous?: string) =>
  db
    .read((tx) => readActivity(tx, 0, Number.MAX_SAFE_INTEGER))
    .pipe(
      Effect.flatMap((rows) =>
        Effect.try(() => {
          const text = rows.map((row) => JSON.stringify(row) + "\n").join("");
          if (text === previous) return text;
          mkdirSync(dirname(file), { recursive: true });
          const temp = `${file}.${randomUUID()}.tmp`;
          writeFileSync(temp, text);
          renameSync(temp, file);
          return text;
        }),
      ),
    );

export class ReceiptExport extends Context.Service<ReceiptExport, ReceiptExporter>()(
  "pe/ReceiptExport",
) {
  static layer(stamps: ReceiptExporter["stamps"]) {
    return Layer.effect(
      ReceiptExport,
      Effect.gen(function* () {
        const db = yield* AuthorityDb;
        const host = yield* HostConfig;
        const desktop = yield* DesktopHostConfig;
        const admitted = {
          host:
            stamps.host?.lane === host.lane && host.buildStamp === stamps.host.build
              ? stamps.host
              : null,
          web: stamps.web?.lane === host.lane ? stamps.web : null,
        };
        const analytics =
          admitted.host && desktop.lane === host.lane ? analyticsConfig(host.lane) : null;
        const activityFile = activityExportPath(desktop.rootPath);
        let lastActivity: string | undefined;
        const syncActivity = Effect.suspend(() =>
          writeActivityExport(db, activityFile, lastActivity).pipe(
            Effect.tap((text) => Effect.sync(() => (lastActivity = text))),
            Effect.catchCause((cause) => Effect.logWarning("Activity export unavailable", cause)),
          ),
        );
        const run = yield* FiberSet.makeRuntimePromise();
        const client = analytics
          ? new PostHog(reveal(analytics.apiKey), {
              host: analytics.host,
              disableGeoip: true,
              flushAt: 1,
              requestTimeout: DEADLINE_MS,
              fetchRetryCount: 0,
              enableExceptionAutocapture: false,
            })
          : undefined;
        const exporter = yield* Effect.acquireRelease(
          Effect.sync(() => createReceiptExport(db, admitted, client, run)),
          (exp) => syncActivity.pipe(Effect.andThen(Effect.promise(() => exp.close()))),
        );
        yield* Effect.forkScoped(syncActivity.pipe(Effect.repeat(Schedule.spaced("5 minutes"))));
        if (!admitted.host)
          yield* exporter
            .recordEffect({ kind: "diagnostic", code: "identity.unavailable" })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Receipt telemetry unavailable", cause),
              ),
            );
        return exporter;
      }),
    );
  }
}

type NativeReceiptProducer = {
  readonly fact: ReceiptProducer;
  readonly connection: Readonly<{
    sessionId: string;
    lane: Lane;
    buildStamp: string | null;
  }>;
};

export const acceptNativeProducer = Effect.fn("ReceiptExport.acceptNativeProducer")(function* (
  exporter: ReceiptExporter,
  producer: NativeReceiptProducer,
) {
  const { fact, connection: c } = producer;
  const join = yield* exporter.requestJoin(fact.join.requestId);
  const candidate = receiptStampSchema.safeParse({
    ...fact.emitter,
    installId: exporter.stamps.host?.installId,
    processSessionId: c.sessionId,
    component: "revit",
    lane: c.lane,
  });
  const stamp = candidate.success && c.buildStamp === candidate.data.build ? candidate.data : null;
  yield* exporter.recordEffect(fact.body, join, stamp, { id: fact.id, at: fact.at });
});

export function recordUpdateFact(exporter: ReceiptExporter, fact: UpdateFact) {
  const requestId = fact.kind === "settled" ? fact.requestId : randomUUID();
  const counters: Extract<ReceiptFact, { kind: "usage" }>["counters"] = {
    candidateVersion: fact.version || undefined,
    mode: fact.automatic === null ? undefined : fact.automatic ? "automatic" : "manual",
    phase: "available",
  };
  if (fact.kind === "settled") {
    counters.phase = fact.state === "ok" || fact.state === "warning" ? "finished" : "failed";
    counters.outcome =
      fact.state === "ok" ? "succeeded" : fact.state === "warning" ? "incomplete" : fact.state;
    counters.fromVersion =
      fact.fromVersion && validVersion(fact.fromVersion) ? fact.fromVersion : undefined;
    counters.faultCode = fact.state === "failed" ? "update.failed" : undefined;
    counters.failedLeg = fact.failedLeg ?? undefined;
    counters.exitCode = fact.exitCode ?? undefined;
  }
  exporter.track(
    exporter.record(
      { kind: "usage", event: "update_outcome", counters },
      { requestId },
      exporter.stamps.host,
      { id: requestId, keepFirstUpdate: true },
    ),
  );
}
