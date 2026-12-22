import {
  callerSchema,
  readingRequestSchema,
  receiptReasonCodeSchema,
  safeMcpMetadataSchema,
  type Caller,
} from "@pe/host-contracts/agent";
import {
  jsonAtom,
  maskLiterals,
  orderedSecrets,
  pair,
  redacted,
  redactTokens,
} from "@pe/host-contracts/agent/diagnostic-redaction";
import { productPathNames } from "@pe/host-contracts/contracts";
import { diagnosticSecrets, reveal } from "@pe/host-contracts/credential-read";
import { commandCodes as nativeCommandCodes } from "@pe/host-contracts/native-commands";
import { AuthorityDb, HostConfig, HostFactStart, type CoreDb } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { peRoutes } from "@pe/product-catalog/catalog";
import { isAnyOperationKey, isTsOnlyOperationKey } from "@pe/product-catalog/operations";
import { analyticsConfig, readOrCreateInstallId } from "@pe/runtime/analytics";
import { and, asc, eq, gt, lte, max, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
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
  receiptSchema,
  receiptStampSchema,
  type Receipt,
  type ReceiptFact,
  type ReceiptJoin,
  type ReceiptProducer,
  type ReceiptStamp,
} from "./host-facts.ts";
import type { Lane } from "./local-ops.ts";
import type { UpdateFact } from "./update-reader-contract.ts";
import { readUpdateStandby } from "./update-standby.ts";
import {
  installerCounters,
  updateDiagnostic,
  updateDurations,
  updatePhaseCounters,
  type UpdateTimingsReader,
} from "./update-timings.ts";

const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const words = (text: string) => text.split(" ");
const snakeKeys = (obj: Record<string, unknown>, mapValue?: (v: unknown) => unknown) =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [snake(k), mapValue ? mapValue(v) : v]));
const defined = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

const maskReceiptText = (text: string, known: readonly string[]) =>
  redactTokens(
    maskLiterals(text, known).replace(pair, (match, name, quote) =>
      !quote && name && /^(?:[\w-]*(?:key|token|secret|password)|credential)$/i.test(name)
        ? redacted
        : match,
    ),
  );

/** Mask a serialized outbound JSON payload without cutting escapes or producing invalid JSON. */
export function maskSerializedSecrets(json: string): string {
  const known = orderedSecrets(diagnosticSecrets.current());
  return json.replace(jsonAtom, (literal, prefix?: string, number?: string) => {
    if (number !== undefined)
      return known.includes(number) ? prefix + JSON.stringify(redacted) : literal;
    const decoded: unknown = literal.includes("\\") ? JSON.parse(literal) : literal.slice(1, -1);
    if (typeof decoded !== "string") return literal;
    const masked = maskReceiptText(decoded, known);
    return masked === decoded ? literal : JSON.stringify(masked);
  });
}

const mcpFields = Object.keys(safeMcpMetadataSchema.shape)
  .filter((k) => k !== "faultCode")
  .map((k) => (k === "sessionId" ? "$session_id" : `$mcp_${snake(k)}`));

const eventFields = {
  revit_document_open: words("revit_version open_document_count phase outcome duration_ms"),
  revit_closing: ["revit_version"],
  revit_process_exit: words("revit_version revit_process_session_id exit_code"),
  revit_watch_failed: words("revit_version revit_process_session_id"),
  provider_setup: words("harness setup_status duration_ms count"),
  app_boot: words(
    "revit_version foreign_addin_count foreign_addin_years boot_to_listen_ms claim_ms claim_attempts post_update",
  ),
  version_mismatch: ["host_version"],
  host_op: words("op origin_class ts_only outcome fault_code duration_ms status"),
  bridge_queue: words("op phase queue_depth wait_ms"),
  ribbon_click: ["command_code"],
  palette_action: words("palette tab item_kind mode outcome"),
  reading_timeout: words("reading_kind reading_leg elapsed_ms"),
  reading_failure: words("reading_kind reading_leg fault_code"),
  stream_fault: words("stream_kind fault_code elapsed_ms"),
  host_fault: words("route_code fault_code status claim_ms claim_attempts"),
  telemetry_dropped: words("producer count"),
  refusal_count: words("reason_code count"),
  update_outcome: [
    ...words(
      "phase outcome fault_code duration_ms standby_ms outside_standby_ms candidate_version from_version update_diagnostic update_over_budget mode failed_leg exit_code failed_host_start_ms failed_install_ms files_copied files_removed journal_span_ms download_to_handoff_ms handoff_to_install_ms handoff_to_host_ready_ms install_wall_ms install_result_to_done_ms revit_start_before_install_result",
    ),
    ...Object.values(updatePhaseCounters).map(snake),
    ...Object.values(installerCounters).map(snake),
  ],
  $exception: [...words("fault_code $exception_fingerprint $exception_list"), ...mcpFields],
  $mcp_tool_call: mcpFields,
  $mcp_initialize: mcpFields,
  ui_feedback: words(
    "feedback_id comment url selector ui_component components html rect viewport picture picture_error",
  ),
  // Owner ruling 2026-10-14: Pea's own report on its tooling leaves the machine automatically while
  // users are coworkers. It rides beside the ui_feedback exception in ADR 0018.
  agent_feedback: words(
    "feedback_id surface expected observed workaround refs caller_kind thread_id turn_id harness_provider harness_model",
  ),
} as const;

type EventName = keyof typeof eventFields;
type ExportEvent = {
  event: EventName;
  distinctId: string;
  timestamp: Date;
  properties: Record<string, unknown>;
  /** A fixed event id, so a replayed send is the same PostHog event. */
  uuid?: string;
};

// Compiled Pe.App command types, never ribbon labels or authored task/Pod ids. C# emits the list.
const commandCodes: ReadonlySet<string> = new Set(nativeCommandCodes);
const readings = new Set(
  readingRequestSchema.options.flatMap((s) =>
    "shape" in s && "kind" in s.shape ? [s.shape.kind.value as string] : ["work"],
  ),
);
const streams = new Set(words("readings machine bridge notices"));
const routes = new Set(words("call actions feedback diagnostics mcp resources update host"));
const reasons = new Set<string>(receiptReasonCodeSchema.options);
const exceptionCodes = new Set(
  words("pane.failed parts.failed native.failed process.uncaught process.unhandled-rejection"),
);
const diagnosticEvents: Partial<Record<string, EventName>> = {
  "reading.timeout": "reading_timeout",
  "reading.failed": "reading_failure",
  "stream.failed": "stream_fault",
};

const actionFault = (error: string) => {
  const code = /^(?:\w*Error: )?([a-z][a-z.-]*):/.exec(error)?.[1];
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

// The journal publishes each action transition to host_fact. Export only the fields this event owns.
const actionTelemetry = z.object({
  id: z.string().min(1),
  key: z.string(),
  startedAt: z.string(),
  state: z.enum(["running", "succeeded", "failed", "cancelled", "incomplete", "unknown"]),
  caller: callerSchema,
  status: z.number().optional(),
  error: z.string().optional(),
});
const actionPublication = z.object({ receipt: actionTelemetry });

function projectAction(
  action: z.infer<typeof actionTelemetry>,
  at: Date,
  stamp: ReceiptStamp,
  join: ReceiptJoin,
): ExportEvent | null {
  if (!isAnyOperationKey(action.key) || action.state === "running") return null;
  const k = action.caller.kind;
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
      ts_only: isTsOnlyOperationKey(action.key),
      origin_class:
        k === "pea" || k === "human" || k === "page"
          ? k
          : k === "external-mcp"
            ? "external"
            : "system",
    },
    at,
    stamp,
    join,
  );
}

/** Construct, rather than redact, the only remote event shape. Unknown identity stays local. */
function projectReceipt(receipt: Receipt, feedback?: Record<string, unknown>): ExportEvent | null {
  const parsed = receiptSchema.safeParse(receipt);
  if (!parsed.success || !parsed.data.stamp) return null;
  const { at, body, join, stamp } = parsed.data;
  const ts = new Date(at);
  switch (body.kind) {
    case "action":
      return projectAction(body.value, ts, stamp, join);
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
          : snakeKeys(c),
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
            Object.entries(body.metadata).map(([k, v]) => [
              k === "sessionId" ? "$session_id" : `$mcp_${snake(k)}`,
              v,
            ]),
          ),
          ...(body.event === "$exception" ? exception("mcp.failed", stamp.component, true) : {}),
        },
        ts,
        stamp,
        join,
      );
    case "feedback":
      return body.explicitHumanSubmit && feedback && stamp.component === "web"
        ? stamped(
            "ui_feedback",
            { ...feedback, feedback_id: body.localRef.feedbackId },
            ts,
            stamp,
            join,
          )
        : null;
    default:
      // Includes retired `turn` receipts: retained locally, never exported.
      return null;
  }
}

/** The one remote event shape: allowlisted fields, then the host's stamps. */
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

/** The PC and Windows account an installed host runs as (ADR 0073). */
export type InstalledPerson = { machine_name: string; windows_user: string };
const personName = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);

/** Read by this host process from the OS, never from a caller; dev and any failure name nobody. */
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

/**
 * The outbound properties: these person keys are written last, so no producer field can supply or
 * override them. Without a person they are cleared and PostHog keeps no person profile.
 */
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

type AgentReportContext = { turnId: string | null; provider: string | null; model: string | null };

const feedbackSchema = peRoutes["feedback.submit"].body;
const feedbackRef = (id: string) => `pe.db#feedback/${id}`;
const diagnosticsSchema = peRoutes["diagnostics.submit"].body;
const agentFeedbackSchema = peRoutes["agent-feedback.submit"].body;

// A restart loses the writer's credentials. Mask only exportable text here, before adding
// local join keys and stamps. The sender still checks for credentials learned after enqueue.
function maskFeedback<T>(schema: z.ZodType<T>, content: T) {
  const known = orderedSecrets(diagnosticSecrets.current());
  const json = JSON.stringify(content, (key, value) => {
    if (typeof value !== "string") return value;
    const masked = maskReceiptText(value, known);
    if (key === "picture" && masked !== value) return null;
    // Even a full field of short tokens must fit the original bound without losing its suffix.
    return masked.length > value.length ? masked.replaceAll(redacted, "*") : masked;
  });
  return { ...schema.parse(JSON.parse(json)), masked: true as const };
}

// Only pre-masking rows can lack the marker. Leave those originals unacknowledged on disk.
const feedbackMarker = { masked: z.literal(true).optional() };
const feedbackRowSchema = feedbackSchema.extend(feedbackMarker);
const nullableText = z.string().nullable();
const agentFeedbackContent = agentFeedbackSchema.extend({
  callerKind: z.string(),
  harnessProvider: nullableText,
  harnessModel: nullableText,
});
const agentFeedbackRowSchema = agentFeedbackContent.extend({
  ...feedbackMarker,
  feedbackId: z.uuid(),
  at: z.iso.datetime(),
  commit: nullableText,
  version: nullableText,
  installId: nullableText,
  threadId: nullableText,
  turnId: nullableText,
});
type AgentFeedbackRow = z.infer<typeof agentFeedbackRowSchema>;
type ProducerStamps = { host: ReceiptStamp | null; web: ReceiptStamp | null };

const DEADLINE_MS = 2000;
function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => void Promise.resolve().then(onTimeout).then(resolve, reject), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
const bounded = <T>(work: Promise<T>, ms = DEADLINE_MS) =>
  withTimeout(work, ms, () => {
    throw Error("Telemetry deadline exceeded");
  });

type FeedbackDelivery =
  | { feedbackId: string; delivery: "accepted" }
  | { feedbackId: string; delivery: "failed" | "uncertain"; error: string };

const { command, hostFact, kv, opAttempt } = peDbSchema;
const receiptId = sql<string>`json_extract(${hostFact.payloadJson}, '$.id')`;
const receiptKind = sql<string>`json_extract(${hostFact.payloadJson}, '$.body.kind')`;
const feedbackReceiptId = sql<string>`json_extract(${hostFact.payloadJson}, '$.body.localRef.feedbackId')`;
const pendingUpdate = "update.pending";

const isDurableUpdate = (body: Receipt["body"]) =>
  body.kind === "usage" &&
  body.event === "update_outcome" &&
  Boolean(body.counters.updateDiagnostic);
const decodeReceipt = (json: string) => receiptSchema.safeParse(JSON.parse(json)).data;
const lookupKv = (db: CoreDb, ns: string, key: string) =>
  db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, ns), eq(kv.key, key)))
    .get()?.value;
const insertKv = (db: CoreDb, ns: string, key: string, value: string) =>
  db.insert(kv).values({ ns, key, value }).onConflictDoNothing().returning({ key: kv.key }).get();
const readKvPage = (db: CoreDb, ns: string, cursor: string, excludeNs?: string) => {
  const done = excludeNs ? alias(kv, "done") : undefined;
  const exclude =
    done && excludeNs
      ? [
          notExists(
            db
              .select({ key: done.key })
              .from(done)
              .where(and(eq(done.ns, excludeNs), eq(done.key, kv.key))),
          ),
        ]
      : [];
  return db
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, ns), gt(kv.key, cursor), ...exclude))
    .orderBy(asc(kv.key))
    .limit(16)
    .all();
};

type OpaqueKind = "thread" | "turn" | "process" | "request" | "action" | "action-request";
const opaqueId = (db: CoreDb, kind: OpaqueKind, localId: string): string => {
  const key = JSON.stringify([kind, localId]);
  const existing = lookupKv(db, "opaque", key);
  if (existing !== undefined) return z.uuid().parse(existing);
  const id = randomUUID();
  insertKv(db, "opaque", key, id);
  return id;
};

const threadTurnJoin = (
  db: CoreDb,
  thread: string | null | undefined,
  turn?: string | null,
): Partial<ReceiptJoin> =>
  thread
    ? {
        threadId: opaqueId(db, "thread", thread),
        ...(turn ? { turnId: opaqueId(db, "turn", `${thread}:${turn}`) } : {}),
      }
    : {};

const callerJoin = (db: CoreDb, caller: Caller): Partial<ReceiptJoin> =>
  caller.kind === "pea"
    ? threadTurnJoin(db, caller.run?.thread ?? caller.thread, caller.run?.turn)
    : {};

const actionJoin = (db: CoreDb, id: string, caller: Caller): ReceiptJoin => ({
  ...callerJoin(db, caller),
  actionId: opaqueId(db, "action", id),
  requestId: opaqueId(db, "action-request", id),
});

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
    const previous = decodeReceipt(saved.payloadJson);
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

export function actionDrainer(
  db: AuthorityDb["Service"],
  after: number,
  stamp: ReceiptStamp | null,
  enqueue: ((event: ExportEvent) => void) | undefined,
) {
  // The exporter owns its cursor independently of browser delivery. Only advance after
  // processing each receipt, so retention cannot overtake the transactional join.
  let cursor = after;
  const drainActions = Effect.fn("ReceiptExport.drainActions")(
    function* () {
      if (!stamp || !enqueue) return;
      const head = yield* db.read(
        (tx) =>
          tx
            .select({ head: max(hostFact.seq) })
            .from(hostFact)
            .get()?.head ?? 0,
      );
      while (cursor < head) {
        const rows = yield* db.read((tx) =>
          tx
            .select({
              seq: hostFact.seq,
              json: hostFact.payloadJson,
              at: hostFact.createdMs,
              admitted: command.firstSeq,
            })
            .from(hostFact)
            .leftJoin(command, eq(command.id, receiptId))
            .where(
              and(eq(hostFact.kind, "receipt"), gt(hostFact.seq, cursor), lte(hostFact.seq, head)),
            )
            .orderBy(asc(hostFact.seq))
            .limit(128)
            .all(),
        );
        for (const row of rows) {
          const action = actionPublication.safeParse(JSON.parse(row.json)).data?.receipt;
          if (
            row.admitted !== null &&
            row.admitted > after &&
            action &&
            action.state !== "running" &&
            isAnyOperationKey(action.key)
          ) {
            const join = yield* db.tx("receipt.action-join", (tx) =>
              actionJoin(tx, action.id, action.caller),
            );
            const event = projectAction(action, new Date(row.at), stamp, join);
            if (event) enqueue(event);
          }
          cursor = row.seq;
        }
        if (rows.length < 128) cursor = head;
      }
    },
    Effect.catch((error) => Effect.logWarning("Receipt action export unavailable", error)),
  );
  return { drainActions, actionCursor: () => (enqueue && stamp ? cursor : Infinity) };
}

export function createReceiptExport(
  db: AuthorityDb["Service"],
  stamps: ProducerStamps,
  after: number,
  client: PostHog | undefined,
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
) {
  const person = client && stamps.host ? installedPerson(stamps.host.lane) : null;
  const webStamp = (build: string | null | undefined) =>
    stamps.web && build === stamps.web.build ? stamps.web : null;
  const outboundProperties = z.record(z.string(), z.unknown());
  // The client has a per-request timeout and zero retries. Serialize captureImmediate because its
  // error listener is shared by this client, and keep the wire slot until that capture settles.
  let delivery = Promise.resolve();
  let drained = false;
  const send = client
    ? (event: ExportEvent) => {
        const next = delivery.then(async () => {
          if (drained) throw Error("Receipt exporter is closed");
          const properties = outboundProperties.parse(
            JSON.parse(maskSerializedSecrets(JSON.stringify(withPerson(event.properties, person)))),
          );
          let failure: unknown;
          const release = client.on("error", (error: unknown) => {
            failure = error;
          });
          try {
            await client.captureImmediate({ ...event, properties });
            if (failure) throw failure;
          } finally {
            release();
          }
        });
        delivery = next.catch(() => {});
        return next;
      }
    : undefined;

  const pending = new Set<Promise<unknown>>();
  const flights = new Map<string, Promise<FeedbackDelivery | null>>();
  let closing: Promise<void> | undefined;
  let remotePending = 0;
  let dropped = 0;
  const local = (error: unknown) => console.warn("Receipt telemetry unavailable", error);
  const track = (work: Promise<unknown>) => {
    pending.add(work);
    void work.catch(local).finally(() => pending.delete(work));
  };

  const recordEffect = Effect.fn("ReceiptExport.record")(function* (
    body: ReceiptFact,
    join: ReceiptJoin = { requestId: randomUUID() },
    stamp: ReceiptStamp | null = stamps.host,
    source?: { id: string; at?: string; keepFirstUpdate?: true },
  ) {
    const at = yield* Clock.currentTimeMillis;
    const receipt = makeReceipt(body, join, stamp, at, source);
    const durable = !!(
      source?.keepFirstUpdate &&
      send &&
      stamp?.lane === "installed" &&
      isDurableUpdate(body)
    );
    const inserted = yield* db.tx("receipt.record", (tx) => {
      const stored = storeReceipt(tx, receipt, at, source?.keepFirstUpdate);
      if (stored && durable && stamp) insertKv(tx, pendingUpdate, receipt.id, stamp.installId);
      return stored;
    });
    if (inserted && receipt.body.kind !== "feedback") {
      if (durable) wakeUpdateDelivery();
      else {
        const event = projectReceipt(receipt);
        if (event) enqueue(event);
      }
    }
    return receipt;
  });

  // One serialized durable delivery loop for both `update.pending` (installed update diagnostics)
  // and undelivered `agent-feedback`. Rows commit locally first, page fairly by key, preserve
  // their original UUID across lost acks and restarts, and retry after 60 s on failure.
  let drainingDurable = false;
  let warnedLegacyFeedback = false;
  let drainAgain = false;
  let retryDurable: ReturnType<typeof setTimeout> | undefined;
  function wakeUpdateDelivery() {
    if (!send || closing || !stamps.host) return;
    if (drainingDurable) {
      drainAgain = true;
      return;
    }
    clearTimeout(retryDurable);
    drainingDurable = true;
    drainAgain = false;
    track(
      drainDurable(send, stamps.host)
        .catch((error) => {
          if (!closing) retryDurable = setTimeout(wakeUpdateDelivery, 60_000).unref();
          throw error;
        })
        .finally(() => {
          drainingDurable = false;
          if (drainAgain) wakeUpdateDelivery();
        }),
    );
  }

  const markDelivered = (ns: string, id: string) =>
    run(db.tx("feedback.delivered", (tx) => insertKv(tx, ns, id, new Date().toISOString())));

  async function drainKvOutbox(
    deliverEvent: (event: ExportEvent) => Promise<void>,
    ns: string,
    excludeNs: string | undefined,
    prepare: (row: { key: string; value: string }) => Promise<ExportEvent | "drop" | "skip">,
    ack: (key: string) => Promise<unknown>,
  ) {
    let cursor = "";
    let failed = false;
    while (!closing) {
      const page = await run(db.read((tx) => readKvPage(tx, ns, cursor, excludeNs)));
      if (!page.length) break;
      for (const row of page) {
        if (closing) return failed;
        cursor = row.key;
        const item = await prepare(row);
        if (item === "skip") continue;
        if (item !== "drop") {
          try {
            await deliverEvent(item);
          } catch {
            failed = true;
            continue;
          }
        }
        await ack(row.key);
      }
    }
    return failed;
  }

  async function drainDurable(
    deliverEvent: (event: ExportEvent) => Promise<void>,
    host: ReceiptStamp,
  ) {
    const updateFailed =
      host.lane === "installed" &&
      (await drainKvOutbox(
        deliverEvent,
        pendingUpdate,
        undefined,
        async ({ key: id, value: install }) => {
          const row =
            install === host.installId ? await run(db.read((tx) => findReceipt(tx, id))) : null;
          const receipt = row && decodeReceipt(row.payloadJson);
          const event =
            receipt?.stamp?.lane === "installed" &&
            receipt.stamp.installId === host.installId &&
            receipt.join.requestId === id &&
            isDurableUpdate(receipt.body)
              ? projectReceipt(receipt)
              : null;
          return event ? { ...event, uuid: id } : "drop";
        },
        (id) =>
          run(
            db.tx("update.ack", (tx) =>
              tx
                .delete(kv)
                .where(and(eq(kv.ns, pendingUpdate), eq(kv.key, id)))
                .run(),
            ),
          ),
      ));
    const feedbackFailed = await drainKvOutbox(
      deliverEvent,
      "agent-feedback",
      "agent-feedback.delivered",
      async ({ value }) => {
        let row: AgentFeedbackRow | undefined;
        try {
          row = agentFeedbackRowSchema.safeParse(JSON.parse(value)).data;
        } catch {
          return "skip";
        }
        if (!row || (row.installId && row.installId !== host.installId)) return "skip";
        if (!row.masked) {
          if (!warnedLegacyFeedback) {
            console.warn(
              "Older pending agent feedback kept locally. Review and resubmit to send safely.",
            );
            warnedLegacyFeedback = true;
          }
          return "skip";
        }
        const { threadId, turnId } = await run(
          db.tx("feedback.join", (tx) => threadTurnJoin(tx, row.threadId, row.turnId)),
        );
        const props = snakeKeys(row, (v) => v ?? undefined);
        return {
          ...stamped(
            "agent_feedback",
            { ...props, thread_id: threadId, turn_id: turnId },
            new Date(row.at),
            host,
          ),
          uuid: row.feedbackId,
        };
      },
      (id) => markDelivered("agent-feedback.delivered", id),
    );
    if (updateFailed || feedbackFailed) throw new Error("Durable diagnostics pending delivery");
  }

  /** Best-effort traffic holds at most 64 slots; durable feedback keeps a row for each retry. */
  function enqueue(event: ExportEvent) {
    if (!send || closing) return;
    if (remotePending >= 64) {
      dropped++;
      return;
    }
    remotePending++;
    track(
      send(event).finally(() => {
        remotePending--;
        if (!dropped || closing) return;
        const count = dropped;
        dropped = 0;
        track(
          run(
            recordEffect({
              kind: "usage",
              event: "telemetry_dropped",
              counters: { producer: "host", count },
            }),
          ),
        );
      }),
    );
  }

  const deliver = async (id: string): Promise<FeedbackDelivery | null> => {
    const fail = (delivery: "failed" | "uncertain", error: string): FeedbackDelivery => ({
      feedbackId: id,
      delivery,
      error,
    });
    let event: ExportEvent;
    try {
      const saved = await run(
        db.read((tx) => {
          const row = tx
            .select({ json: hostFact.payloadJson })
            .from(hostFact)
            .where(
              and(
                eq(hostFact.kind, "receipt"),
                eq(receiptKind, "feedback"),
                eq(feedbackReceiptId, id),
              ),
            )
            .get();
          return {
            receipt: row && decodeReceipt(row.json),
            value: lookupKv(tx, "feedback", id),
            delivered: lookupKv(tx, "feedback.delivered", id) !== undefined,
          };
        }),
      );
      if (saved.receipt?.body.kind !== "feedback") return null;
      if (saved.delivered) return { feedbackId: id, delivery: "accepted" };
      if (saved.receipt.body.localRef.path !== feedbackRef(id) || saved.value === undefined)
        throw Error("The saved feedback is missing or disagrees with its receipt");
      const {
        masked,
        component: ui_component,
        ...content
      } = feedbackRowSchema.parse(JSON.parse(saved.value));
      if (!masked)
        return fail(
          "failed",
          "This older note is kept locally. Review and submit a new note to send safely.",
        );
      const projected = projectReceipt(saved.receipt, { ...content, ui_component });
      if (!projected || !send || closing)
        throw Error("Telemetry export is not configured with verified web identity");
      event = { ...projected, uuid: id };
    } catch {
      return fail("failed", "The host could not prepare this feedback for delivery.");
    }
    try {
      await send(event);
      await markDelivered("feedback.delivered", id);
      return { feedbackId: id, delivery: "accepted" };
    } catch (error) {
      // Only an answered refusal proves the note was not taken; a lost connection may follow acceptance.
      return error instanceof Error && error.name === "PostHogFetchHttpError"
        ? fail("failed", "The host kept the feedback. PostHog refused it; try deliver again.")
        : fail(
            "uncertain",
            "The host kept the feedback. PostHog may or may not have received it; delivering again repeats the same note.",
          );
    }
  };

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
    let caller: ReturnType<typeof callerSchema.safeParse>;
    try {
      caller = callerSchema.safeParse((JSON.parse(row.receiptJson) as { caller?: unknown }).caller);
    } catch {
      return { requestId };
    }
    if (!caller.success) return { requestId };
    const parent = yield* db.tx("receipt.request-join", (tx) =>
      actionJoin(tx, row.actionId, caller.data),
    );
    return {
      requestId,
      parentRequestId: parent.requestId,
      actionId: parent.actionId,
      threadId: parent.threadId,
      turnId: parent.turnId,
    };
  });

  return {
    stamps,
    client,
    track,
    wakeUpdateDelivery,
    ...actionDrainer(db, after, stamps.host, send ? enqueue : undefined),
    recordEffect,
    requestJoin,
    opaqueId: (kind: OpaqueKind, value: string) =>
      db.tx("receipt.opaque-id", (tx) => opaqueId(tx, kind, value)),
    updateAvailableId: (version: string) =>
      run(
        db.tx("receipt.opaque-id", (tx) => opaqueId(tx, "request", `update-available:${version}`)),
      ),
    record: (...args: Parameters<typeof recordEffect>) => run(recordEffect(...args)),
    callerReceiptJoin: (caller: Caller) =>
      caller.kind === "pea"
        ? run(db.tx("receipt.caller-join", (tx) => callerJoin(tx, caller)))
        : Promise.resolve({}),
    async submitFeedback(feedback: z.infer<typeof feedbackSchema>, browserBuild?: string | null) {
      const note = maskFeedback(feedbackSchema, feedback);
      if (feedback.picture && !note.picture) note.picture_error ??= "Picture omitted for privacy.";
      const id = randomUUID();
      const body: ReceiptFact = {
        kind: "feedback",
        explicitHumanSubmit: true,
        localRef: { feedbackId: id, path: feedbackRef(id) },
      };
      await run(
        Effect.flatMap(Clock.currentTimeMillis, (at) =>
          db.tx("feedback.save", (tx) => {
            insertKv(tx, "feedback", id, JSON.stringify(note));
            storeReceipt(
              tx,
              makeReceipt(body, { requestId: randomUUID() }, webStamp(browserBuild), at, { id }),
              at,
            );
          }),
        ),
      );
      return (await this.deliverFeedback(id))!;
    },
    async submitAgentFeedback(
      report: z.infer<typeof agentFeedbackSchema>,
      callerKind: string,
      thread: string | null,
      context: AgentReportContext | null,
    ) {
      const feedbackId = randomUUID();
      const { commit = null, version = null, installId = null } = stamps.host ?? {};
      const row: AgentFeedbackRow = {
        ...maskFeedback(agentFeedbackContent, {
          ...report,
          callerKind,
          harnessProvider: context?.provider ?? null,
          harnessModel: context?.model ?? null,
        }),
        feedbackId,
        at: new Date().toISOString(),
        commit,
        version,
        installId,
        threadId: thread,
        turnId: context?.turnId ?? null,
      };
      await run(
        db.tx("agent-feedback.save", (tx) =>
          insertKv(tx, "agent-feedback", feedbackId, JSON.stringify(row)),
        ),
      );
      wakeUpdateDelivery();
      return { feedbackId };
    },
    async deliverFeedback(id: string): Promise<FeedbackDelivery | null> {
      let flight = flights.get(id);
      if (!flight) {
        flight = deliver(id);
        flights.set(id, flight);
        track(flight.finally(() => flights.delete(id)));
      }
      return withTimeout(flight, DEADLINE_MS * 2, () => ({
        feedbackId: id,
        delivery: "uncertain" as const,
        error:
          "The host kept the feedback and is still delivering it; ask again before sending it again.",
      }));
    },
    async diagnostics(batch: z.infer<typeof diagnosticsSchema>, browserBuild?: string | null) {
      const stamp = webStamp(browserBuild);
      const put = (body: ReceiptFact, at?: string) =>
        run(
          recordEffect(
            body,
            { requestId: randomUUID(), browserSessionId: batch.browserSessionId },
            stamp,
            at ? { id: randomUUID(), at } : undefined,
          ),
        );
      for (const fact of batch.facts) await put(fact.body as ReceiptFact, fact.at);
      if (batch.dropped)
        await put({
          kind: "usage",
          event: "telemetry_dropped",
          counters: { producer: "web", count: batch.dropped },
        });
    },
    close: () =>
      (closing ??= (async () => {
        clearTimeout(retryDurable);
        await bounded(Promise.allSettled(pending)).catch(local);
        drained = true;
        if (client) await bounded(client.shutdown()).catch(local);
      })()),
  };
}
/** The exporter a layer built: the Promise face every producer calls until phase 5. */
export type ReceiptExporter = ReturnType<typeof createReceiptExport>;

// H bakes these into the actual host module graph and served web artifact. Missing evidence is local-only.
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
/** The diagnostics collection already takes `host*.log.txt` from the product logs folder. */
export const activityExportPath = (rootPath: string) =>
  join(rootPath, productPathNames.logsDirectoryName, "host-activity.log.txt");

/** ADR 0076: the whole activity record, window titles included, one JSON row per line, for the
 * diagnostics export only. Nothing here reaches PostHog. Replaced atomically so a collection
 * never reads half a file. */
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

/** One exporter, client, and action cursor per desktop host scope. */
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
        const after = yield* HostFactStart;
        const activityFile = activityExportPath(desktop.rootPath);
        let lastActivity: string | undefined;
        const syncActivity = Effect.suspend(() =>
          writeActivityExport(db, activityFile, lastActivity).pipe(
            Effect.tap((text) => Effect.sync(() => (lastActivity = text))),
            Effect.catchCause((cause) => Effect.logWarning("Activity export unavailable", cause)),
          ),
        );
        // Existing Promise-shaped HTTP and startup callers enter through this layer-owned fiber set.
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
          Effect.sync(() => createReceiptExport(db, admitted, after, client, run)),
          (exp) =>
            exp
              .drainActions()
              .pipe(
                Effect.andThen(syncActivity),
                Effect.andThen(Effect.promise(() => exp.close())),
              ),
        );
        if (analytics)
          yield* Effect.forkScoped(
            exporter.drainActions().pipe(Effect.repeat(Schedule.spaced("250 millis"))),
          );
        yield* Effect.forkScoped(syncActivity.pipe(Effect.repeat(Schedule.spaced("5 minutes"))));
        exporter.wakeUpdateDelivery();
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
    processId: number;
    processStartUtcUnixMs: number;
    lane: Lane;
    buildStamp: string | null;
  }>;
};

/** The connection admits the native incarnation and payload; raw process/session identity stays local. */
export const acceptNativeProducer = Effect.fn("ReceiptExport.acceptNativeProducer")(function* (
  exporter: ReceiptExporter,
  producer: NativeReceiptProducer,
) {
  const { fact, connection: c } = producer;
  const join = yield* exporter.requestJoin(fact.join.requestId);
  const processSessionId = yield* exporter.opaqueId(
    "process",
    `${c.processId}:${c.processStartUtcUnixMs}`,
  );
  const candidate = receiptStampSchema.safeParse({
    ...fact.emitter,
    installId: exporter.stamps.host?.installId,
    processSessionId,
    component: "revit",
    lane: c.lane,
  });
  const stamp = candidate.success && c.buildStamp === candidate.data.build ? candidate.data : null;
  yield* exporter.recordEffect(fact.body, join, stamp, { id: fact.id, at: fact.at });
});

/** `readTimings` supplies the saved timing sidecar; without it only the receipt's own phases count. */
export function recordUpdateFact(
  exporter: ReceiptExporter,
  fact: UpdateFact,
  readTimings?: UpdateTimingsReader,
) {
  exporter.track(
    (async () => {
      const requestId =
        fact.kind === "settled" ? fact.requestId : await exporter.updateAvailableId(fact.version);
      const timings = fact.kind === "settled" ? await updateDurations(fact, readTimings) : {};
      const standby =
        fact.kind === "settled" && exporter.client && exporter.stamps.host?.lane === "installed"
          ? await readUpdateStandby(fact.receipt?.legs.at(-1)?.observedAtUtc, fact.elapsedMs)
          : {};
      const counters = (
        fact.kind === "available"
          ? {
              phase: "available",
              candidateVersion: fact.version,
              mode: fact.automatic ? "automatic" : "manual",
            }
          : defined({
              phase: fact.state === "ok" || fact.state === "warning" ? "finished" : "failed",
              candidateVersion: fact.version || undefined,
              fromVersion:
                fact.fromVersion && validVersion(fact.fromVersion) ? fact.fromVersion : undefined,
              outcome:
                fact.state === "ok"
                  ? "succeeded"
                  : fact.state === "warning"
                    ? "incomplete"
                    : fact.state,
              faultCode: fact.state === "failed" ? "update.failed" : undefined,
              mode: fact.automatic === null ? undefined : fact.automatic ? "automatic" : "manual",
              failedLeg: fact.failedLeg || undefined,
              exitCode: fact.exitCode ?? undefined,
              ...timings,
              ...standby,
              ...updateDiagnostic(fact.state, timings),
            })
      ) as Extract<ReceiptFact, { kind: "usage" }>["counters"];
      await exporter.record(
        { kind: "usage", event: "update_outcome", counters },
        { requestId },
        exporter.stamps.host,
        { id: requestId, keepFirstUpdate: true },
      );
    })(),
  );
}
