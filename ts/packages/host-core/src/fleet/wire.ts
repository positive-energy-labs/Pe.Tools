import {
  addressSchema,
  documentActTargetSchema,
  documentKeySchema,
  documentLineageEventSchema,
  nativeReceiptSchema,
  observedSchema,
  openFenceSchema,
  sameOpenFence,
  touchedSchema,
  type Address,
  type DocumentActTarget,
  type DocumentLineageEvent,
  type OpenFence,
} from "@pe/host-contracts/agent";
import {
  BridgeWireCodes,
  BridgeWireRoutes,
  BridgeWireVerdictsAll,
} from "@pe/host-contracts/pe-revit-contract";
import { Effect, Schema } from "effect";
import type { AttemptOutcome, NativeStepEvidence } from "../ports.ts";
import type { ReportedOpening } from "../services.ts";

export const SDK_OP_BODY_LIMIT = 16 * 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8");
const utf8Encoder = new TextEncoder();

export const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

export const sdkOpPath = (requestId: string): string =>
  BridgeWireRoutes.OpPrefix + encodeURIComponent(requestId);

export const sdkOpCancelPath = (requestId: string): string =>
  sdkOpPath(requestId) + BridgeWireRoutes.OpCancelSuffix;

export const sdkEventsPath = (
  cursor?: { readonly incarnationId: string; readonly seq: number } | null,
): string =>
  cursor
    ? `${BridgeWireRoutes.Events}?${new URLSearchParams({
        [BridgeWireRoutes.IncarnationQuery]: cursor.incarnationId,
        [BridgeWireRoutes.AfterSeqQuery]: String(cursor.seq),
      })}`
    : BridgeWireRoutes.Events;

const WIRE_VERDICTS = [...BridgeWireVerdictsAll, "running"] as const;

const opWireBaseFields = {
  verdict: Schema.Literals(WIRE_VERDICTS),
  requestId: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  result: Schema.optional(Schema.Unknown),
  touched: Schema.optional(Schema.Unknown),
  evidence: Schema.optional(Schema.Unknown),
  nativeEvidence: Schema.optional(Schema.Unknown),
  opReceipt: Schema.optional(Schema.Unknown),
  transport: Schema.optional(Schema.Literals(["bridge", "sdk"])),
  ranOn: Schema.optional(Schema.Unknown),
} as const;

const lateWireFrameSchema = Schema.Struct({
  ...opWireBaseFields,
  settledUtc: Schema.String,
});

export const opWireFrameSchema = Schema.Struct({
  ...opWireBaseFields,
  late: Schema.optional(Schema.Unknown),
});
export type OpWireFrame = typeof opWireFrameSchema.Type;

const openFenceWireSchema = Schema.Struct({
  incarnationId: Schema.String,
  openId: Schema.String,
  keyEpoch: Schema.Int,
});

const optionalNullableString = Schema.optional(Schema.NullOr(Schema.String));

const sseDocumentWireSchema = Schema.Struct({
  openId: Schema.String,
  key: Schema.String,
  fence: openFenceWireSchema,
  title: Schema.String,
  isActive: Schema.Boolean,
  changeRevision: Schema.Int,
  source: Schema.String,
  isFamily: Schema.optional(Schema.Boolean),
  isFamilyDocument: Schema.optional(Schema.Boolean),
  path: optionalNullableString,
  centralPath: optionalNullableString,
  persistence: Schema.optional(
    Schema.NullOr(Schema.Literals(["cloud", "local-workshared", "local", "unsaved"])),
  ),
  window: Schema.optional(Schema.NullOr(Schema.Literals(["windowed", "headless"]))),
  isDetached: Schema.optional(Schema.NullOr(Schema.Boolean)),
  modelGuid: optionalNullableString,
  projectGuid: optionalNullableString,
  address: optionalNullableString,
  projectHome: optionalNullableString,
  isModified: Schema.optional(Schema.NullOr(Schema.Boolean)),
  stamp: Schema.optional(Schema.Struct({ isModified: Schema.Boolean })),
  hosts: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

const nullWhenOmitted = Schema.NullOr(Schema.String).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(null)),
);

export const projectBindingSchema = Schema.Struct({
  state: Schema.Literals(["unbound", "rebind", "bound", "moved-or-copy"]),
  path: nullWhenOmitted,
  set: nullWhenOmitted,
  from: nullWhenOmitted,
  username: Schema.String,
});
export type ProjectBinding = typeof projectBindingSchema.Type;
export const liveProjectHome = ({ state, path }: ProjectBinding): string | null =>
  state === "bound" || state === "moved-or-copy" ? path : null;

export const sseInventoryFrameSchema = Schema.Struct({
  event: Schema.optional(Schema.String),
  incarnationId: Schema.String,
  seq: Schema.Int,
  documents: Schema.Array(sseDocumentWireSchema),
  lineage: Schema.optional(Schema.Array(Schema.Unknown)),
  removedOpenIds: Schema.optional(Schema.Array(Schema.String)),
});
export type SseInventoryFrame = typeof sseInventoryFrameSchema.Type;
export type SseDocumentRow = typeof sseDocumentWireSchema.Type;

export function decodeDocumentAddress(row: SseDocumentRow): Address | null {
  const candidate = row.address ?? row.modelGuid ?? (row.isDetached ? null : row.path) ?? null;
  if (!candidate) return null;
  return addressSchema.safeParse(candidate).data ?? null;
}

const KNOWN_LINEAGE_KINDS = new Set<string>(documentLineageEventSchema.unwrap().shape.kind.options);

function decodeUnknownLineageEvent(item: unknown): DocumentLineageEvent | null {
  if (typeof item !== "object" || item === null) return null;
  const raw = item as Record<string, unknown>;
  if (
    typeof raw.lineageId !== "string" ||
    raw.lineageId.length === 0 ||
    typeof raw.incarnationId !== "string" ||
    raw.incarnationId.length === 0 ||
    typeof raw.seq !== "number" ||
    !Number.isInteger(raw.seq) ||
    raw.seq < 0 ||
    typeof raw.kind !== "string" ||
    raw.kind.length === 0 ||
    KNOWN_LINEAGE_KINDS.has(raw.kind)
  ) {
    return null;
  }
  const fromKey =
    documentKeySchema.safeParse(raw.fromKey).data ?? ("" as DocumentLineageEvent["fromKey"]);
  const toKey =
    documentKeySchema.safeParse(raw.toKey).data ?? ("" as DocumentLineageEvent["toKey"]);
  const fromFence = openFenceSchema.safeParse(raw.fromFence).data ?? null;
  const toFence = openFenceSchema.safeParse(raw.toFence).data ?? null;
  return {
    lineageId: raw.lineageId,
    seq: raw.seq,
    incarnationId: raw.incarnationId,
    kind: raw.kind as DocumentLineageEvent["kind"],
    fromKey,
    toKey,
    fromFence,
    toFence,
  };
}

export function decodeLineageEvents(
  raw: ReadonlyArray<unknown> | undefined,
): ReadonlyArray<DocumentLineageEvent> {
  if (!raw?.length) return [];
  const events: DocumentLineageEvent[] = [];
  for (const item of raw) {
    const parsed = documentLineageEventSchema.safeParse(item);
    if (parsed.success) {
      events.push(parsed.data);
      continue;
    }
    const unknown = decodeUnknownLineageEvent(item);
    if (unknown) events.push(unknown);
  }
  return events;
}

const decodeOpWireSync = Schema.decodeUnknownSync(opWireFrameSchema);
const decodeLateWireSync = Schema.decodeUnknownSync(lateWireFrameSchema);
const decodeSseFrameSync = Schema.decodeUnknownSync(sseInventoryFrameSchema);

export function decodeOpFrame(bytes: Uint8Array): OpWireFrame | null {
  try {
    const parsed: unknown = JSON.parse(utf8Decoder.decode(bytes));
    return decodeOpWireSync(parsed);
  } catch {
    return null;
  }
}

export function decodeSseFrame(jsonText: string): SseInventoryFrame | null {
  try {
    const parsed: unknown = JSON.parse(jsonText);
    return decodeSseFrameSync(parsed);
  } catch {
    return null;
  }
}

export function decodeDocumentActTarget(key: string, fence: OpenFence): DocumentActTarget | null {
  const parsedKey = documentKeySchema.safeParse(key);
  if (!parsedKey.success) return null;
  const parsed = documentActTargetSchema.safeParse({ key: parsedKey.data, fence });
  return parsed.success ? parsed.data : null;
}

const timedOutBeforeDispatch = (frame: Pick<OpWireFrame, "verdict" | "code">): boolean =>
  frame.verdict === "timed-out" && frame.code === BridgeWireCodes.TimedOutBeforeDispatch;

const awaitsSettlement = (frame: Pick<OpWireFrame, "verdict" | "code">): boolean =>
  frame.verdict === "started" ||
  frame.verdict === "running" ||
  frame.verdict === "abandoned" ||
  (frame.verdict === "timed-out" && !timedOutBeforeDispatch(frame));

const UNRESOLVED_CODES = new Set<string>([
  BridgeWireCodes.AttemptOutcomeUnknown,
  BridgeWireCodes.AttemptConflict,
  BridgeWireCodes.AttemptUnreceipted,
  BridgeWireCodes.AttemptResponseUnavailable,
  BridgeWireCodes.AttemptAnsweredElsewhere,
  BridgeWireCodes.AttemptEnded,
]);

const isUnresolvedFrame = (frame: Pick<OpWireFrame, "verdict" | "code">): boolean =>
  awaitsSettlement(frame) || (frame.code !== undefined && UNRESOLVED_CODES.has(frame.code));

const isNotDispatched = (frame: Pick<OpWireFrame, "verdict" | "code">): boolean =>
  (frame.verdict === "refused" && !isUnresolvedFrame(frame)) ||
  timedOutBeforeDispatch(frame) ||
  (frame.verdict === "cancelled" && frame.code === BridgeWireCodes.CancelledBeforeDispatch);

const failureStatus = (
  httpStatus: number,
  frame: Pick<OpWireFrame, "verdict" | "code">,
): number => {
  if (frame.verdict === "cancelled") return 499;
  if (frame.verdict === "refused") {
    return frame.code === BridgeWireCodes.QueueUnresponsive ? 423 : 409;
  }
  if (frame.verdict === "timed-out") return 504;
  return httpStatus >= 400 ? httpStatus : 502;
};

function promoteLateFrame(
  frame: OpWireFrame,
  expectedRequestId: string,
  expectedKey?: string,
): OpWireFrame {
  if (!awaitsSettlement(frame) || frame.late === undefined) return frame;
  try {
    const late = decodeLateWireSync(frame.late);
    if (
      late.requestId === expectedRequestId &&
      (expectedKey === undefined || late.key === undefined || late.key === expectedKey) &&
      !isUnresolvedFrame(late)
    ) {
      return late;
    }
  } catch {}
  return frame;
}

export const isUnknownRequestFrame = (
  frame: Pick<OpWireFrame, "verdict" | "code" | "requestId">,
  requestId: string,
): boolean =>
  frame.requestId === requestId &&
  frame.verdict === "refused" &&
  frame.code === BridgeWireCodes.UnknownRequest;

export function acceptsReportedOpening(
  target: DocumentActTarget,
  report: ReportedOpening,
): boolean {
  if (report.ranOn === null) return !report.ranOnMalformed;
  return report.ranOn.key === target.key && sameOpenFence(report.ranOn.fence, target.fence);
}

function decodeReportedOpening(value: unknown): ReportedOpening {
  if (value === undefined) return { ranOn: null };
  const parsed = documentActTargetSchema.safeParse(value);
  return parsed.success ? { ranOn: parsed.data } : { ranOn: null, ranOnMalformed: true };
}

export type ClassifiedWireReply = ReportedOpening & {
  readonly outcome: AttemptOutcome;
  readonly requiresEvidence: boolean;
  readonly storeEvidence: boolean;
  readonly awaitsSettlement: boolean;
};

export function classifyWireReply(
  frame: OpWireFrame,
  httpStatus: number,
  expected: {
    readonly requestId: string;
    readonly key?: string;
    readonly isRecoveryRead: boolean;
  },
): ClassifiedWireReply {
  if (
    !expected.isRecoveryRead &&
    frame.verdict === "refused" &&
    frame.requestId === undefined &&
    frame.code?.startsWith("bridge.")
  ) {
    return {
      outcome: {
        kind: "refused",
        message: frame.detail ?? `Revit bridge refused request (${frame.code}).`,
      },
      ranOn: null,
      requiresEvidence: false,
      storeEvidence: true,
      awaitsSettlement: false,
    };
  }

  if (
    frame.requestId === expected.requestId &&
    frame.verdict === "refused" &&
    frame.code === BridgeWireCodes.RequestIdUnusable
  ) {
    return {
      outcome: {
        kind: "refused",
        message: frame.detail ?? "Revit refused an unusable requestId before dispatch.",
      },
      ranOn: null,
      requiresEvidence: false,
      storeEvidence: true,
      awaitsSettlement: false,
    };
  }

  const idMatches = frame.requestId === expected.requestId;
  const keyMatches =
    expected.key === undefined || frame.key === undefined || frame.key === expected.key;
  if (!idMatches || !keyMatches) {
    return {
      outcome: {
        kind: "unknown",
        dispatched: true,
        message: "Revit reply identity did not match the requested attempt.",
      },
      ranOn: null,
      requiresEvidence: false,
      storeEvidence: false,
      awaitsSettlement: false,
    };
  }

  const effective = promoteLateFrame(frame, expected.requestId, expected.key);
  const opening = decodeReportedOpening(effective.ranOn);

  if (isUnresolvedFrame(effective)) {
    return {
      outcome: {
        kind: "unknown",
        dispatched: true,
        message: effective.detail ?? `Revit has not settled this attempt (${effective.verdict}).`,
      },
      ...opening,
      requiresEvidence: false,
      storeEvidence: false,
      awaitsSettlement: awaitsSettlement(effective),
    };
  }

  if (isNotDispatched(effective)) {
    return {
      outcome: {
        kind: "refused",
        message:
          effective.detail ??
          (effective.code === BridgeWireCodes.UnknownRequest
            ? "Revit has no record of this request."
            : `Revit refused this request before dispatch (${effective.code ?? effective.verdict}).`),
      },
      ranOn: null,
      requiresEvidence: false,
      storeEvidence: true,
      awaitsSettlement: false,
    };
  }

  function extractStepEvidence(effective: OpWireFrame): NativeStepEvidence {
    const parsedTouched =
      effective.touched !== undefined ? touchedSchema.safeParse(effective.touched) : null;
    const rawEvidence = effective.nativeEvidence ?? effective.evidence;
    const parsedEvidence = rawEvidence !== undefined ? observedSchema.safeParse(rawEvidence) : null;
    const parsedReceipt =
      effective.opReceipt !== undefined ? nativeReceiptSchema.safeParse(effective.opReceipt) : null;
    const touched = parsedTouched?.success ? parsedTouched.data : undefined;
    const nativeEvidence = parsedEvidence?.success ? parsedEvidence.data : undefined;
    const opReceipt = parsedReceipt?.success ? parsedReceipt.data : undefined;
    if (effective.transport === "bridge") {
      const bridgeReply: NativeStepEvidence["bridgeReply"] =
        effective.touched === undefined
          ? "missing-touched"
          : parsedTouched?.success
            ? "touched"
            : "invalid-touched";
      return {
        transport: "bridge",
        bridgeReply,
        ...(touched !== undefined ? { touched } : {}),
        ...(nativeEvidence !== undefined ? { nativeEvidence } : {}),
      };
    }
    if (opReceipt !== undefined && touched !== undefined) {
      return {
        ...(effective.transport ? { transport: effective.transport } : {}),
        opReceipt,
        touched,
        ...(nativeEvidence !== undefined ? { nativeEvidence } : {}),
      };
    }
    if (touched !== undefined || nativeEvidence !== undefined) {
      return {
        transport: "bridge",
        bridgeReply: touched !== undefined ? "touched" : "missing-touched",
        ...(touched !== undefined ? { touched } : {}),
        ...(nativeEvidence !== undefined ? { nativeEvidence } : {}),
      };
    }
    return effective.transport ? { transport: effective.transport } : {};
  }

  const stepEvidence = extractStepEvidence(effective);
  if (effective.verdict === "ok") {
    return {
      outcome: {
        kind: "succeeded",
        result: effective.result ?? null,
        ...stepEvidence,
      },
      ...opening,
      requiresEvidence: true,
      storeEvidence: true,
      awaitsSettlement: false,
    };
  }

  if (effective.verdict === "cancelled") {
    return {
      outcome: { kind: "cancelled", ...stepEvidence },
      ...opening,
      requiresEvidence: true,
      storeEvidence: true,
      awaitsSettlement: false,
    };
  }

  return {
    outcome: {
      kind: "failed",
      status: failureStatus(httpStatus, effective),
      message: effective.detail ?? `Revit answered ${effective.verdict}.`,
      ...(effective.result !== undefined ? { payload: effective.result } : {}),
      ...stepEvidence,
    },
    ...opening,
    requiresEvidence: true,
    storeEvidence: true,
    awaitsSettlement: false,
  };
}
