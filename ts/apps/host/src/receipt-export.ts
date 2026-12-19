import {
  callerSchema,
  canonicalRouteInput,
  maskLiterals,
  orderedSecrets,
  pair,
  readingRequestSchema,
  receiptReasonCodeSchema,
  redactTokens,
  type Caller,
  type DocumentActTarget,
} from "@pe/host-contracts/agent";
import { diagnosticSecrets } from "@pe/host-contracts/credential-read";
import { redacted } from "@pe/host-contracts/agent/diagnostic-redaction";
import { reveal } from "@pe/host-contracts/credential-read";
import { commandCodes as nativeCommandCodes } from "@pe/host-contracts/native-commands";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { peRoutes } from "@pe/product-catalog/catalog";
import { and, asc, eq, gt, lte, max, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Clock, Context, Effect, FiberSet, Layer, Schedule } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { productPathNames } from "@pe/host-contracts/contracts";
import { readActivity } from "./activity.ts";
import { receiptBuildStamp, servedWebStamp } from "./build-stamp.ts";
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

import { hostname, userInfo } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { PostHog } from "posthog-node";
import { z } from "zod";

import {
  ActionJournal,
  AuthorityDb,
  HostConfig,
  HostFactStart,
  RequestIdentity,
  type CoreDb,
} from "@pe/host-core";
import { isAnyOperationKey, isTsOnlyOperationKey } from "@pe/product-catalog/operations";
import { analyticsConfig, readOrCreateInstallId } from "@pe/runtime/analytics";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import type { UpdateFact } from "./update-reader.ts";
import { updateDiagnostic, updateDurations, type UpdateTimingsReader } from "./update-timings.ts";
import { readUpdateStandby } from "./update-standby.ts";

/** Mask a serialized outbound JSON payload without cutting escapes or producing invalid JSON. */
export function maskSerializedSecrets(json: string): string {
  const known = orderedSecrets(diagnosticSecrets.current());
  const exact = new Set(known);
  return json.replace(
    /"(?:\\.|[^"\\])*"|[\[,:]\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}\]])/g,
    (literal, number?: string) => {
      if (number !== undefined)
        return exact.has(number)
          ? literal.slice(0, -number.length) + JSON.stringify(redacted)
          : literal;
      const decoded: unknown = literal.includes("\\") ? JSON.parse(literal) : literal.slice(1, -1);
      if (typeof decoded !== "string") return literal;
      const masked = redactOutputPatterns(maskLiterals(decoded, known));
      return masked === decoded ? literal : JSON.stringify(masked);
    },
  );
}

const redactOutputPatterns = (text: string) =>
  redactTokens(
    text.replace(pair, (match, name, quote) =>
      !quote && name && /^(?:[\w-]*(?:key|token|secret|password)|credential)$/i.test(name)
        ? redacted
        : match,
    ),
  );

const mcpFields = [
  "$session_id",
  "$mcp_source",
  "$mcp_tool_name",
  "$mcp_duration_ms",
  "$mcp_is_error",
  "$mcp_input_keys",
  "$mcp_client_name",
  "$mcp_client_version",
  "$mcp_protocol_version",
  "$mcp_server_name",
  "$mcp_server_version",
  "$mcp_server_build",
] as const;
const eventFields = {
  revit_document_open: ["revit_version", "open_document_count", "phase", "outcome", "duration_ms"],
  revit_closing: ["revit_version"],
  revit_process_exit: ["revit_version", "revit_process_session_id", "exit_code"],
  revit_watch_failed: ["revit_version", "revit_process_session_id"],
  provider_setup: ["harness", "setup_status", "duration_ms", "count"],
  app_boot: [
    "revit_version",
    "foreign_addin_count",
    "foreign_addin_years",
    "boot_to_listen_ms",
    "claim_ms",
    "claim_attempts",
    "post_update",
  ],
  version_mismatch: ["host_version"],
  host_op: ["op", "origin_class", "ts_only", "outcome", "fault_code", "duration_ms", "status"],
  bridge_queue: ["op", "phase", "queue_depth", "wait_ms"],
  ribbon_click: ["command_code"],
  palette_action: ["palette", "tab", "item_kind", "mode", "outcome"],
  reading_timeout: ["reading_kind", "reading_leg", "elapsed_ms"],
  reading_failure: ["reading_kind", "reading_leg", "fault_code"],
  stream_fault: ["stream_kind", "fault_code", "elapsed_ms"],
  host_fault: ["route_code", "fault_code", "status", "claim_ms", "claim_attempts"],
  telemetry_dropped: ["producer", "count"],
  refusal_count: ["reason_code", "count"],
  update_outcome: [
    "phase",
    "outcome",
    "fault_code",
    "duration_ms",
    "standby_ms",
    "outside_standby_ms",
    "candidate_version",
    "from_version",
    "download_ms",
    "handoff_wait_ms",
    "install_ms",
    "package_verification_ms",
    "file_removal_ms",
    "file_copy_ms",
    "host_start_ms",
    "tray_ready_ms",
    "package_digest_ms",
    "first_run_unpack_ms",
    "revit_bridge_wait_ms",
    "document_reopen_ms",
    "last_revit_addin_ready_ms",
    "download_to_handoff_ms",
    "handoff_to_install_ms",
    "install_wall_ms",
    "install_result_to_done_ms",
    "install_validate_ms",
    "process_components_ms",
    "update_diagnostic",
    "update_over_budget",
    "handoff_to_host_ready_ms",
    "journal_span_ms",
    "failed_host_start_ms",
    "failed_install_ms",
    "files_copied",
    "files_removed",
    "install_finalize_ms",
    "cost_finalize_ms",
    "write_registry_ms",
    "remove_registry_ms",
    "revit_start_before_install_result",
    "mode",
    "failed_leg",
    "exit_code",
  ],
  $exception: ["fault_code", "$exception_fingerprint", "$exception_list", ...mcpFields],
  $mcp_tool_call: mcpFields,
  $mcp_initialize: mcpFields,
  ui_feedback: [
    "feedback_id",
    "comment",
    "url",
    "selector",
    "ui_component",
    "components",
    "html",
    "rect",
    "viewport",
    "picture",
    "picture_error",
  ],
  // Owner ruling 2026-10-14: Pea's own report on its tooling leaves the machine automatically while
  // users are coworkers. It rides beside the ui_feedback exception in ADR 0018; counsel amends the ADR.
  agent_feedback: [
    "feedback_id",
    "surface",
    "expected",
    "observed",
    "workaround",
    "refs",
    "caller_kind",
    "thread_id",
    "turn_id",
    "harness_provider",
    "harness_model",
  ],
} as const;
type ExportEvent = {
  event: keyof typeof eventFields;
  distinctId: string;
  timestamp: Date;
  properties: Record<string, unknown>;
  /** A fixed event id, so a replayed send is the same PostHog event. */
  uuid?: string;
};
// Compiled Pe.App command types, never ribbon labels or authored task/Pod ids. C# emits the list.
const commandCodes: ReadonlySet<string> = new Set(nativeCommandCodes);
const readings = new Set(
  readingRequestSchema.options.flatMap((s) => {
    const shape = "shape" in s ? s.shape : null;
    return shape && "kind" in shape ? [shape.kind.value as string] : ["work"];
  }),
);
const streams = new Set(["readings", "machine", "bridge", "notices"]);
const routes = new Set([
  "call",
  "actions",
  "feedback",
  "diagnostics",
  "mcp",
  "resources",
  "update",
  "host",
]);
const reasons = new Set<string>(receiptReasonCodeSchema.options);
/** A failed action's closed code: the refusal it carries (`Refused` says `code: reason`), else generic. */
const actionFault = (error: string) => {
  const code = /^(?:\w*Error: )?([a-z][a-z.-]*):/.exec(error)?.[1];
  return code && reasons.has(code) ? code : "action.failed";
};
/** Whole milliseconds between two ISO stamps; absent when either is unreadable. */
const elapsed = (from: string, to: string) => {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
};
const validVersion = (v: string) =>
  v.length <= 128 && /^(dev|\d{4}|\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)$/.test(v);
const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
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
  const caller = action.caller.kind;
  return stamped(
    "host_op",
    {
      op: action.key,
      outcome: action.state,
      duration_ms: elapsed(action.startedAt, at.toISOString()),
      ...(action.state === "succeeded" ? {} : { status: action.status }),
      ...(action.state === "succeeded" || action.state === "cancelled" || !action.error
        ? {}
        : { fault_code: actionFault(action.error) }),
      ts_only: isTsOnlyOperationKey(action.key),
      origin_class:
        caller === "pea" || caller === "human" || caller === "page"
          ? caller
          : caller === "external-mcp"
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
  const r = parsed.data;
  const stamp = r.stamp!;
  let event: keyof typeof eventFields;
  let properties: Record<string, unknown> = {};
  const body = r.body;
  switch (body.kind) {
    case "action":
      return projectAction(body.value, new Date(r.at), stamp, r.join);
    case "queue":
      if (!isAnyOperationKey(body.op)) return null;
      event = "bridge_queue";
      properties = {
        op: body.op,
        phase: body.phase,
        queue_depth: body.depth,
        wait_ms: body.waitMs,
      };
      break;
    // Retired: the session engine is the one record of runs. A retained row is never sent.
    case "turn":
      return null;
    case "diagnostic": {
      if (
        (body.readingKind && !readings.has(body.readingKind)) ||
        (body.streamKind && !streams.has(body.streamKind)) ||
        (body.routeCode && !routes.has(body.routeCode))
      )
        return null;
      event =
        body.code === "reading.timeout"
          ? "reading_timeout"
          : body.code === "reading.failed"
            ? "reading_failure"
            : body.code === "stream.failed"
              ? "stream_fault"
              : [
                    "pane.failed",
                    "parts.failed",
                    "native.failed",
                    "process.uncaught",
                    "process.unhandled-rejection",
                  ].includes(body.code)
                ? "$exception"
                : "host_fault";
      properties =
        event === "$exception"
          ? exception(body.code, stamp.component, !body.code.startsWith("process."))
          : {
              fault_code: body.code,
              reading_kind: body.readingKind,
              reading_leg: body.readingLeg,
              stream_kind: body.streamKind,
              route_code: body.routeCode,
              elapsed_ms: body.elapsedMs,
            };
      break;
    }
    case "usage": {
      event = body.event;
      const c = body.counters;
      if (
        (c.op && !isAnyOperationKey(c.op)) ||
        (c.commandCode && !commandCodes.has(c.commandCode)) ||
        (c.readingKind && !readings.has(c.readingKind)) ||
        (c.streamKind && !streams.has(c.streamKind)) ||
        (c.routeCode && !routes.has(c.routeCode)) ||
        (c.reasonCode && !reasons.has(c.reasonCode))
      )
        return null;
      if (
        (c.revitVersion && !validVersion(c.revitVersion)) ||
        (c.hostVersion && !validVersion(c.hostVersion)) ||
        (c.candidateVersion && !validVersion(c.candidateVersion)) ||
        (c.fromVersion && !validVersion(c.fromVersion))
      )
        return null;
      if (
        event === "palette_action" &&
        (c.palette !== "do" ||
          !["commands", "tasks", "scripts"].includes(c.tab ?? "") ||
          !["command", "task", "script"].includes(c.itemKind ?? "") ||
          (c.mode && !["read-only", "write"].includes(c.mode)))
      )
        return null;
      if (event === "update_outcome" && c.mode && !["automatic", "manual"].includes(c.mode))
        return null;
      properties =
        event === "$exception"
          ? exception(c.faultCode ?? "host.failed", stamp.component, true)
          : Object.fromEntries(Object.entries(c).map(([k, v]) => [snake(k), v]));
      break;
    }
    case "mcp": {
      event = body.event;
      const m = body.metadata;
      properties = {
        $session_id: m.sessionId,
        $mcp_source: m.source,
        $mcp_tool_name: m.toolName,
        $mcp_duration_ms: m.durationMs,
        $mcp_is_error: m.isError,
        $mcp_input_keys: m.inputKeys,
        $mcp_client_name: m.clientName,
        $mcp_client_version: m.clientVersion,
        $mcp_protocol_version: m.protocolVersion,
        $mcp_server_name: m.serverName,
        $mcp_server_version: m.serverVersion,
        $mcp_server_build: m.serverBuild,
        ...(event === "$exception" ? exception("mcp.failed", stamp.component, true) : {}),
      };
      break;
    }
    case "feedback":
      if (!body.explicitHumanSubmit || !feedback || stamp.component !== "web") return null;
      event = "ui_feedback";
      properties = { ...feedback, feedback_id: body.localRef.feedbackId };
      break;
    default:
      return null;
  }
  return stamped(event, properties, new Date(r.at), stamp, r.join);
}

/** The one remote event shape: allowlisted fields, then the host's stamps. */
function stamped(
  event: keyof typeof eventFields,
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
      ...Object.fromEntries(Object.entries(join ?? {}).map(([k, v]) => [snake(k), v])),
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

/** The running turn and harness behind a thread, as the host knows them when a report arrives. */
type AgentReportContext = {
  turnId: string | null;
  provider: string | null;
  model: string | null;
};

const feedbackSchema = peRoutes["feedback.submit"].body;
/** Saved feedback is a `pe.db` `kv` row (ns `feedback`); its receipt names it by this ref. */
const feedbackRef = (id: string) => `pe.db#feedback/${id}`;
const diagnosticsSchema = peRoutes["diagnostics.submit"].body;
const agentFeedbackSchema = peRoutes["agent-feedback.submit"].body;
/** One kept agent-feedback row: the report plus the host's stamps and local joins. */
const agentFeedbackRowSchema = agentFeedbackSchema.extend({
  feedbackId: z.uuid(),
  at: z.iso.datetime(),
  commit: z.string().nullable(),
  version: z.string().nullable(),
  installId: z.string().nullable(),
  callerKind: z.string(),
  threadId: z.string().nullable(),
  turnId: z.string().nullable(),
  harnessProvider: z.string().nullable(),
  harnessModel: z.string().nullable(),
});
type AgentFeedbackRow = z.infer<typeof agentFeedbackRowSchema>;
type ProducerStamps = { host: ReceiptStamp | null; web: ReceiptStamp | null };

const DEADLINE_MS = 2000;
async function bounded<T>(work: Promise<T>, ms = DEADLINE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("Telemetry deadline exceeded")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
type FeedbackDelivery =
  | { feedbackId: string; delivery: "accepted" }
  | { feedbackId: string; delivery: "failed" | "uncertain"; error: string };

const { command, hostFact, kv, opAttempt } = peDbSchema;
const receiptId = sql<string>`json_extract(${hostFact.payloadJson}, '$.id')`;
const receiptKind = sql<string>`json_extract(${hostFact.payloadJson}, '$.body.kind')`;
const pendingUpdate = "update.pending";

const decodeReceipt = (json: string) => receiptSchema.safeParse(JSON.parse(json)).data;
const lookupKv = (db: CoreDb, ns: string, key: string) =>
  db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, ns), eq(kv.key, key)))
    .get()?.value;
const insertKv = (db: CoreDb, ns: string, key: string, value: string) =>
  db.insert(kv).values({ ns, key, value }).onConflictDoNothing().returning({ key: kv.key }).get();

type OpaqueKind =
  | "thread"
  | "turn"
  | "process"
  | "request"
  | "action"
  | "action-request"
  | "turn-document-read";
const opaqueId = (db: CoreDb, kind: OpaqueKind, localId: string): string => {
  const key = JSON.stringify([kind, localId]);
  const existing = lookupKv(db, "opaque", key);
  if (existing !== undefined) return z.uuid().parse(existing);
  const id = randomUUID();
  insertKv(db, "opaque", key, id);
  return id;
};

const callerJoin = (db: CoreDb, caller: Caller): Partial<ReceiptJoin> =>
  caller.kind === "pea"
    ? {
        threadId: opaqueId(db, "thread", caller.run?.thread ?? caller.thread),
        ...(caller.run
          ? { turnId: opaqueId(db, "turn", `${caller.run.thread}:${caller.run.turn}`) }
          : {}),
      }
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
  db.insert(hostFact)
    .values({
      kind: "receipt",
      runRef:
        receipt.body.kind === "document-read"
          ? `${receipt.body.run.thread}:${receipt.body.run.turn}`
          : null,
      payloadJson,
      createdMs: at,
    })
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
  journal: ActionJournal["Service"],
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
    const receipt = receiptSchema.parse({
      schema: 1,
      id: randomUUID(),
      revision: 1,
      at: new Date(at).toISOString(),
      ...(source ? { id: source.id, at: source.at ?? new Date(at).toISOString() } : {}),
      body,
      join,
      stamp,
    });
    const durable = !!(
      source?.keepFirstUpdate &&
      send &&
      stamp?.lane === "installed" &&
      body.kind === "usage" &&
      body.event === "update_outcome" &&
      body.counters.updateDiagnostic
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

  // The pending key and outcome commit together. Re-project from the receipt so
  // retries obey the current allowlist. The SDK request UUID survives a lost ack.
  let deliveringUpdates = false;
  let anotherUpdate = false;
  let retryUpdates: ReturnType<typeof setTimeout> | undefined;
  function wakeUpdateDelivery() {
    if (!send || closing || stamps.host?.lane !== "installed") return;
    if (deliveringUpdates) {
      anotherUpdate = true;
      return;
    }
    clearTimeout(retryUpdates);
    deliveringUpdates = true;
    anotherUpdate = false;
    track(
      drainUpdates(send, stamps.host.installId)
        .catch((error) => {
          if (!closing) retryUpdates = setTimeout(wakeUpdateDelivery, 60_000).unref();
          throw error;
        })
        .finally(() => {
          deliveringUpdates = false;
          if (anotherUpdate) wakeUpdateDelivery();
        }),
    );
  }

  async function drainUpdates(
    deliverEvent: (event: ExportEvent) => Promise<void>,
    installId: string,
  ) {
    // A rejected request must not strand later reports.
    let cursor = "";
    let failed = false;
    while (!closing) {
      const page = await run(
        db.read((tx) =>
          tx
            .select({ id: kv.key, install: kv.value })
            .from(kv)
            .where(and(eq(kv.ns, pendingUpdate), gt(kv.key, cursor)))
            .orderBy(asc(kv.key))
            .limit(16)
            .all(),
        ),
      );
      if (!page.length) break;
      for (const { id, install } of page) {
        if (closing) return;
        cursor = id;
        const row = install === installId ? await run(db.read((tx) => findReceipt(tx, id))) : null;
        const receipt = row && decodeReceipt(row.payloadJson);
        if (
          receipt?.stamp?.lane === "installed" &&
          receipt.stamp.installId === installId &&
          receipt.join.requestId === id &&
          receipt.body.kind === "usage" &&
          receipt.body.event === "update_outcome" &&
          receipt.body.counters.updateDiagnostic
        ) {
          const event = projectReceipt(receipt);
          if (event) {
            try {
              await deliverEvent({ ...event, uuid: id });
            } catch {
              failed = true;
              continue;
            }
          }
        }
        // Also forget orphaned references after fact retention or an install reset.
        await run(
          db.tx("update.ack", (tx) =>
            tx
              .delete(kv)
              .where(and(eq(kv.ns, pendingUpdate), eq(kv.key, id)))
              .run(),
          ),
        );
      }
    }
    if (failed) throw new Error("Update diagnostics pending delivery");
  }

  /** Best-effort traffic holds at most 64 slots; durable feedback keeps a row for each retry. */
  function enqueue(event: ExportEvent, delivered?: () => Promise<unknown>) {
    if (!send || closing) return;
    if (remotePending >= 64) {
      dropped++;
      return;
    }
    remotePending++;
    track(
      send(event)
        .then(delivered)
        .finally(() => {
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

  const markDelivered = (ns: string, id: string) =>
    run(db.tx("feedback.delivered", (tx) => insertKv(tx, ns, id, new Date().toISOString())));

  const deliver = async (id: string): Promise<FeedbackDelivery | null> => {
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
                eq(
                  sql<string>`json_extract(${hostFact.payloadJson}, '$.body.localRef.feedbackId')`,
                  id,
                ),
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
      const { component: ui_component, ...content } = feedbackSchema.parse(JSON.parse(saved.value));
      const projected = projectReceipt(saved.receipt, { ...content, ui_component });
      if (!projected || !send || closing)
        throw Error("Telemetry export is not configured with verified web identity");
      event = { ...projected, uuid: id };
    } catch {
      return {
        feedbackId: id,
        delivery: "failed",
        error: "The host could not prepare this feedback for delivery.",
      };
    }
    try {
      await send(event);
      await markDelivered("feedback.delivered", id);
      return { feedbackId: id, delivery: "accepted" };
    } catch (error) {
      // Only an answered refusal proves the note was not taken; a lost connection may follow acceptance.
      return error instanceof Error && error.name === "PostHogFetchHttpError"
        ? {
            feedbackId: id,
            delivery: "failed",
            error: "The host kept the feedback. PostHog refused it; try deliver again.",
          }
        : {
            feedbackId: id,
            delivery: "uncertain",
            error:
              "The host kept the feedback. PostHog may or may not have received it; delivering again repeats the same note.",
          };
    }
  };

  const exportAgentFeedback = (row: AgentFeedbackRow) => {
    const host = stamps.host;
    if (!host || !send || closing) return;
    track(
      run(
        db.tx("feedback.join", (tx) => ({
          threadId: row.threadId ? opaqueId(tx, "thread", row.threadId) : undefined,
          turnId:
            row.threadId && row.turnId
              ? opaqueId(tx, "turn", `${row.threadId}:${row.turnId}`)
              : undefined,
        })),
      ).then(({ threadId, turnId }) => {
        const event = stamped(
          "agent_feedback",
          {
            ...row,
            feedback_id: row.feedbackId,
            caller_kind: row.callerKind,
            thread_id: threadId,
            turn_id: turnId,
            harness_provider: row.harnessProvider ?? undefined,
            harness_model: row.harnessModel ?? undefined,
          },
          new Date(row.at),
          host,
        );
        enqueue({ ...event, uuid: row.feedbackId }, () =>
          markDelivered("agent-feedback.delivered", row.feedbackId),
        );
      }),
    );
  };

  const replayAgentFeedback = Effect.gen(function* () {
    if (!stamps.host || !send) return;
    const delivered = alias(kv, "delivered");
    const rows = yield* db.read((tx) =>
      tx
        .select({ value: kv.value })
        .from(kv)
        .where(
          and(
            eq(kv.ns, "agent-feedback"),
            notExists(
              tx
                .select({ key: delivered.key })
                .from(delivered)
                .where(
                  and(eq(delivered.ns, "agent-feedback.delivered"), eq(delivered.key, kv.key)),
                ),
            ),
          ),
        )
        .orderBy(kv.key)
        .all(),
    );
    for (const { value } of rows) {
      const row = agentFeedbackRowSchema.safeParse(JSON.parse(value));
      if (row.success) exportAgentFeedback(row.data);
    }
  });

  const requestJoin = Effect.fn("ReceiptExport.requestJoin")(function* (requestId: string) {
    const attempt = yield* db.read((tx) =>
      tx
        .select({ actionId: opAttempt.commandId })
        .from(opAttempt)
        .where(eq(opAttempt.id, requestId))
        .get(),
    );
    if (!attempt) return { requestId };
    // This is the local native producer's verified request, after route-level admission.
    const [action] = yield* journal.read({ id: attempt.actionId }).pipe(
      Effect.provideService(RequestIdentity, {
        requestId,
        caller: { kind: "human", via: "cli" },
        readOnly: true,
      }),
    );
    const caller = callerSchema.safeParse(action?.caller);
    if (!caller.success) return { requestId };
    const parent = yield* db.tx("receipt.request-join", (tx) =>
      actionJoin(tx, attempt.actionId, caller.data),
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
    replayAgentFeedback,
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
    recordTurnDocumentRead: Effect.fn("ReceiptExport.recordTurnDocumentRead")(function* (
      caller: Extract<Caller, { kind: "pea" }>,
      target: DocumentActTarget,
    ) {
      if (!caller.run) return;
      const { thread, turn } = caller.run;
      const run = { thread, turn };
      const at = yield* Clock.currentTimeMillis;
      yield* db.tx("receipt.document-read", (tx) => {
        const id = opaqueId(tx, "turn-document-read", canonicalRouteInput([run, target]));
        if (findReceipt(tx, id)) return;
        const receipt = receiptSchema.parse({
          schema: 1,
          id,
          revision: 1,
          at: new Date(at).toISOString(),
          stamp: stamps.host,
          join: { ...callerJoin(tx, caller), requestId: randomUUID() },
          body: { kind: "document-read", target, run },
        });
        storeReceipt(tx, receipt, at);
      });
    }),
    async submitFeedback(feedback: z.infer<typeof feedbackSchema>, browserBuild?: string | null) {
      const id = randomUUID();
      await run(
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          const receipt = receiptSchema.parse({
            schema: 1,
            id,
            revision: 1,
            at: new Date(at).toISOString(),
            stamp: webStamp(browserBuild),
            join: { requestId: randomUUID() },
            body: {
              kind: "feedback",
              explicitHumanSubmit: true,
              localRef: { feedbackId: id, path: feedbackRef(id) },
            },
          });
          yield* db.tx("feedback.save", (tx) => {
            insertKv(tx, "feedback", id, JSON.stringify(feedback));
            storeReceipt(tx, receipt, at);
          });
        }),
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
      const host = stamps.host;
      const row: AgentFeedbackRow = {
        ...report,
        feedbackId,
        at: new Date().toISOString(),
        commit: host?.commit ?? null,
        version: host?.version ?? null,
        installId: host?.installId ?? null,
        callerKind,
        threadId: thread,
        turnId: context?.turnId ?? null,
        harnessProvider: context?.provider ?? null,
        harnessModel: context?.model ?? null,
      };
      await run(
        db.tx("agent-feedback.save", (tx) =>
          insertKv(tx, "agent-feedback", feedbackId, JSON.stringify(row)),
        ),
      );
      exportAgentFeedback(row);
      return { feedbackId };
    },
    async deliverFeedback(id: string): Promise<FeedbackDelivery | null> {
      let flight = flights.get(id);
      if (!flight) {
        flight = deliver(id);
        flights.set(id, flight);
        track(flight.finally(() => flights.delete(id)));
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          flight,
          new Promise<FeedbackDelivery>((resolve) => {
            timer = setTimeout(
              () =>
                resolve({
                  feedbackId: id,
                  delivery: "uncertain",
                  error:
                    "The host kept the feedback and is still delivering it; ask again before sending it again.",
                }),
              DEADLINE_MS * 2,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async diagnostics(batch: z.infer<typeof diagnosticsSchema>, browserBuild?: string | null) {
      for (const fact of batch.facts)
        await run(
          recordEffect(
            fact.body as ReceiptFact,
            { requestId: randomUUID(), browserSessionId: batch.browserSessionId },
            webStamp(browserBuild),
            { id: randomUUID(), at: fact.at },
          ),
        );
      if (batch.dropped)
        await run(
          recordEffect(
            {
              kind: "usage",
              event: "telemetry_dropped",
              counters: { producer: "web", count: batch.dropped },
            },
            { requestId: randomUUID(), browserSessionId: batch.browserSessionId },
            webStamp(browserBuild),
          ),
        );
    },
    close: () =>
      (closing ??= (async () => {
        clearTimeout(retryUpdates);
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
  const identity = receiptStampSchema
    .unwrap()
    .pick({ version: true, build: true, commit: true })
    .safeParse(metadata);
  if (!identity.success) return null;
  const result = receiptStampSchema.safeParse({
    ...identity.data,
    component,
    installId,
    processSessionId,
    lane,
  });
  return result.success ? result.data : null;
}
export function admittedReceiptStamps(
  {
    lane,
    sourceRoot,
  }: Pick<DesktopHostConfigValue, "lane" | "sourceRoot"> = resolveDesktopHostConfig(),
) {
  const install = readOrCreateInstallId();
  const processSessionId = randomUUID();
  return {
    host: admitBuild(
      "host",
      typeof __PE_HOST_RECEIPT_BUILD__ !== "undefined"
        ? __PE_HOST_RECEIPT_BUILD__
        : lane === "dev"
          ? receiptBuildStamp("dev", sourceRoot ?? undefined)
          : null,
      install,
      processSessionId,
      lane,
    ),
    web: admitBuild("web", servedWebStamp, install, processSessionId, lane),
  };
}
/** The diagnostics collection already takes `host*.log.txt` from the product logs folder. */
export const activityExportPath = (rootPath: string) =>
  join(rootPath, productPathNames.logsDirectoryName, "host-activity.log.txt");

/** ADR 0076: the whole activity record, window titles included, one JSON row per line, for the
 * diagnostics export only. Nothing here reaches PostHog. Replaced atomically so a collection
 * never reads half a file. */
export const writeActivityExport = (db: AuthorityDb["Service"], file: string) =>
  db
    .read((tx) => readActivity(tx, 0, Number.MAX_SAFE_INTEGER))
    .pipe(
      Effect.flatMap((rows) =>
        Effect.try(() => {
          mkdirSync(dirname(file), { recursive: true });
          const temp = `${file}.${randomUUID()}.tmp`;
          writeFileSync(temp, rows.map((row) => JSON.stringify(row) + "\n").join(""));
          renameSync(temp, file);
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
        const journal = yield* ActionJournal;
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
        // Existing Promise-shaped HTTP and startup callers enter through this layer-owned fiber set.
        const run = yield* FiberSet.makeRuntimePromise();
        const exporter = yield* Effect.acquireRelease(
          Effect.sync(() =>
            createReceiptExport(
              db,
              journal,
              admitted,
              after,
              analytics
                ? new PostHog(reveal(analytics.apiKey), {
                    host: analytics.host,
                    disableGeoip: true,
                    flushAt: 1,
                    requestTimeout: DEADLINE_MS,
                    fetchRetryCount: 0,
                    enableExceptionAutocapture: false,
                  })
                : undefined,
              run,
            ),
          ),
          (exporter) =>
            exporter.drainActions().pipe(Effect.andThen(Effect.promise(() => exporter.close()))),
        );
        if (analytics)
          yield* Effect.forkScoped(
            exporter.drainActions().pipe(Effect.repeat(Schedule.spaced("250 millis"))),
          );
        yield* Effect.forkScoped(
          writeActivityExport(db, activityExportPath(desktop.rootPath)).pipe(
            Effect.catchCause((cause) => Effect.logWarning("Activity export unavailable", cause)),
            Effect.repeat(Schedule.spaced("5 minutes")),
          ),
        );
        exporter.wakeUpdateDelivery();
        yield* exporter.replayAgentFeedback.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Agent feedback replay unavailable", cause),
          ),
        );
        if (!admitted.host) {
          yield* exporter
            .recordEffect({ kind: "diagnostic", code: "identity.unavailable" })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Receipt telemetry unavailable", cause),
              ),
            );
        }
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
      const body: ReceiptFact = {
        kind: "usage",
        event: "update_outcome",
        counters:
          fact.kind === "available"
            ? {
                phase: "available",
                candidateVersion: fact.version,
                mode: fact.automatic ? "automatic" : "manual",
              }
            : {
                phase: fact.state === "ok" || fact.state === "warning" ? "finished" : "failed",
                ...(fact.version ? { candidateVersion: fact.version } : {}),
                ...(fact.fromVersion && validVersion(fact.fromVersion)
                  ? { fromVersion: fact.fromVersion }
                  : {}),
                outcome:
                  fact.state === "ok"
                    ? "succeeded"
                    : fact.state === "warning"
                      ? "incomplete"
                      : fact.state,
                ...(fact.state === "failed" ? { faultCode: "update.failed" as const } : {}),
                ...(fact.automatic === null
                  ? {}
                  : { mode: fact.automatic ? "automatic" : "manual" }),
                ...(fact.failedLeg ? { failedLeg: fact.failedLeg } : {}),
                ...(fact.exitCode === null ? {} : { exitCode: fact.exitCode }),
                ...timings,
                ...standby,
                ...updateDiagnostic(fact.state, timings),
              },
      };
      await exporter.record(body, { requestId }, exporter.stamps.host, {
        id: requestId,
        keepFirstUpdate: true,
      });
    })(),
  );
}
