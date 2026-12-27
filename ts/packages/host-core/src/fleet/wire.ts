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
  type DocumentMark,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { interpretOpOutcome } from "@pe/revit-client/outcome";
import {
  DocumentLineageEventSchema,
  ERROR_CODES,
  ERROR_CODE_METADATA,
  type JsonValue,
  type OpEnvelope,
  type OpRequestEnvelope,
  type OpenFence as SdkOpenFence,
  type PeErrorCode,
  type TrackedDocumentSummary,
} from "@pe/revit-client/protocol";
import { Effect, Schema } from "effect";
import type { AttemptOutcome, NativeStepEvidence } from "../ports.ts";
import type { Attempt, FleetDocument, ReportedOpening } from "../services.ts";

export const PE_TOOLS_PRODUCT_ID = "Pe.Tools" as const;
export const SDK_OP_BODY_LIMIT = 16 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
export const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).byteLength;
export const encodeOpEnvelopeBytes = (envelope: OpEnvelope): Uint8Array =>
  utf8Encoder.encode(JSON.stringify(envelope));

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

export function decodeDocumentActTarget(key: string, fence: OpenFence): DocumentActTarget | null {
  const parsedKey = documentKeySchema.safeParse(key);
  if (!parsedKey.success) return null;
  const parsed = documentActTargetSchema.safeParse({ key: parsedKey.data, fence });
  return parsed.success ? parsed.data : null;
}

export function trackedDocumentToFleet(
  sessionId: string,
  doc: TrackedDocumentSummary,
  cached?: { readonly path: string | null; readonly binding?: ProjectBinding },
): FleetDocument | null {
  const openId = String(doc.fence.openSequence);
  const act = decodeDocumentActTarget(doc.key.id, {
    incarnationId: doc.fence.openIncarnationId,
    openId,
    keyEpoch: 0,
  });
  if (!act) return null;
  const isFamily = doc.key.kind === "family";
  const path = doc.key.modelPath ?? doc.basis?.opening.pathName ?? null;
  const centralPath = doc.key.centralPath ?? doc.basis?.opening.centralModelPath ?? null;
  const isCloud = Boolean(doc.key.cloudModelGuid || doc.basis?.opening.isModelInCloud);
  const persistence = isCloud
    ? ("cloud" as const)
    : doc.key.isWorkshared
      ? ("local-workshared" as const)
      : path
        ? ("local" as const)
        : ("unsaved" as const);
  const candidateAddress = doc.key.cloudModelGuid ?? (doc.key.isDetached ? null : path);
  const address: Address | null = candidateAddress
    ? (addressSchema.safeParse(candidateAddress).data ?? null)
    : null;
  const cachedProjectHome = isFamily ? null : cached?.path;
  return {
    sessionId,
    act,
    sdkFence: doc.fence,
    title: doc.key.title ?? doc.basis?.opening.title ?? doc.key.id,
    isActive: doc.isActive,
    changeRevision: doc.fence.revisionSequence,
    source: act.key,
    isFamilyDocument: isFamily,
    address,
    ...(cachedProjectHome !== undefined ? { projectHome: cachedProjectHome } : {}),
    ...(!isFamily && cached?.binding ? { projectBinding: cached.binding } : {}),
    path,
    centralPath,
    persistence,
  };
}

export function buildExpectedFence(
  target: DocumentActTarget,
  liveDoc?: FleetDocument,
  reviewed?: DocumentMark,
): SdkOpenFence {
  if (liveDoc?.sdkFence && sameOpenFence(liveDoc.act.fence, target.fence)) {
    return {
      documentKeyId: liveDoc.sdkFence.documentKeyId,
      openIncarnationId: liveDoc.sdkFence.openIncarnationId,
      openSequence: liveDoc.sdkFence.openSequence,
      revisionSequence: reviewed?.changeRevision ?? liveDoc.sdkFence.revisionSequence,
    };
  }
  const openSequence = Number.parseInt(target.fence.openId, 10);
  if (!Number.isSafeInteger(openSequence) || openSequence < 1) {
    throw new Error(`OpenFence openId '${target.fence.openId}' is not a valid openSequence.`);
  }
  return {
    documentKeyId: target.key,
    openIncarnationId: target.fence.incarnationId,
    openSequence,
    revisionSequence: reviewed?.changeRevision ?? target.fence.keyEpoch,
  };
}

export function buildOpRequestEnvelope(
  attempt: Attempt,
  liveDoc?: FleetDocument,
): OpRequestEnvelope {
  const via = attempt.via?.trim();
  const metadata: Record<string, JsonValue> = {};
  if (via) metadata.via = via;
  if (attempt.reviewed) {
    metadata.changeRevision = attempt.reviewed.changeRevision;
    metadata.source = attempt.reviewed.source;
  }
  if (attempt.target) metadata.key = attempt.target.key;
  return {
    requestId: attempt.requestId,
    opName: attempt.key,
    input: (attempt.body ?? {}) as JsonValue,
    expectedFence: attempt.target
      ? buildExpectedFence(attempt.target, liveDoc, attempt.reviewed)
      : null,
    expectedProductId: PE_TOOLS_PRODUCT_ID,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

export function decodeLineagePayload(raw: unknown): DocumentLineageEvent | null {
  const direct = documentLineageEventSchema.safeParse(raw);
  if (direct.success) return direct.data;
  if (typeof raw === "object" && raw !== null) {
    const obj = raw as Record<string, unknown>;
    if (
      typeof obj.lineageId === "string" &&
      obj.lineageId.length > 0 &&
      typeof obj.incarnationId === "string" &&
      obj.incarnationId.length > 0 &&
      typeof obj.seq === "number" &&
      Number.isInteger(obj.seq) &&
      obj.seq >= 0 &&
      typeof obj.kind === "string" &&
      obj.kind.length > 0
    ) {
      return {
        lineageId: obj.lineageId,
        seq: obj.seq,
        incarnationId: obj.incarnationId,
        kind: obj.kind as DocumentLineageEvent["kind"],
        fromKey: (documentKeySchema.safeParse(obj.fromKey).data ??
          "") as DocumentLineageEvent["fromKey"],
        toKey: (documentKeySchema.safeParse(obj.toKey).data ?? "") as DocumentLineageEvent["toKey"],
        fromFence: openFenceSchema.safeParse(obj.fromFence).data ?? null,
        toFence: openFenceSchema.safeParse(obj.toFence).data ?? null,
      };
    }
  }
  const sdk = DocumentLineageEventSchema.safeParse(raw);
  if (!sdk.success || !sdk.data.document) return null;
  const doc = sdk.data.document;
  const toKey = documentKeySchema.safeParse(doc.key.id).data;
  if (!toKey) return null;
  const kind =
    sdk.data.kind === "save-as" || sdk.data.kind === "detach" || sdk.data.kind === "clone"
      ? sdk.data.kind
      : "save-as";
  return {
    lineageId: `${doc.fence.openIncarnationId}:${doc.fence.openSequence}`,
    seq: doc.fence.revisionSequence,
    incarnationId: doc.fence.openIncarnationId,
    kind,
    fromKey: toKey,
    toKey,
    fromFence: null,
    toFence: {
      incarnationId: doc.fence.openIncarnationId,
      openId: String(doc.fence.openSequence),
      keyEpoch: doc.fence.revisionSequence,
    },
  };
}

export const isUnknownRequestEnvelope = (envelope: OpEnvelope, requestId: string): boolean =>
  envelope.requestId === requestId &&
  envelope.verdict === "rejected" &&
  envelope.error?.code === ERROR_CODES.OP_NOT_FOUND;

export function acceptsReportedOpening(
  target: DocumentActTarget,
  report: ReportedOpening,
): boolean {
  if (report.ranOn === null) return !report.ranOnMalformed;
  return report.ranOn.key === target.key && sameOpenFence(report.ranOn.fence, target.fence);
}

function parseMetadataObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function decodeReportedOpening(meta: Record<string, unknown> | null): ReportedOpening {
  if (!meta || meta.ranOn === undefined) return { ranOn: null };
  const parsed = documentActTargetSchema.safeParse(meta.ranOn);
  return parsed.success ? { ranOn: parsed.data } : { ranOn: null, ranOnMalformed: true };
}

function extractStepEvidence(meta: Record<string, unknown> | null): NativeStepEvidence {
  if (!meta) return {};
  const parsedTouched = meta.touched !== undefined ? touchedSchema.safeParse(meta.touched) : null;
  const rawEvidence = meta.nativeEvidence ?? meta.evidence;
  const parsedEvidence = rawEvidence !== undefined ? observedSchema.safeParse(rawEvidence) : null;
  const parsedReceipt =
    meta.opReceipt !== undefined ? nativeReceiptSchema.safeParse(meta.opReceipt) : null;
  const touched = parsedTouched?.success ? parsedTouched.data : undefined;
  const nativeEvidence = parsedEvidence?.success ? parsedEvidence.data : undefined;
  const opReceipt = parsedReceipt?.success ? parsedReceipt.data : undefined;
  const transport =
    meta.transport === "bridge" || meta.transport === "sdk" ? meta.transport : undefined;
  if (opReceipt !== undefined && touched !== undefined) {
    return {
      ...(transport ? { transport } : {}),
      opReceipt,
      touched,
      ...(nativeEvidence !== undefined ? { nativeEvidence } : {}),
    };
  }
  if (touched !== undefined || nativeEvidence !== undefined || meta.touched !== undefined) {
    return {
      transport: transport ?? "bridge",
      bridgeReply:
        meta.touched === undefined
          ? "missing-touched"
          : parsedTouched?.success
            ? "touched"
            : "invalid-touched",
      ...(touched !== undefined ? { touched } : {}),
      ...(nativeEvidence !== undefined ? { nativeEvidence } : {}),
    };
  }
  return transport ? { transport } : {};
}

const statusForPeError = (code: string | undefined): number =>
  code && code in ERROR_CODE_METADATA ? ERROR_CODE_METADATA[code as PeErrorCode].httpStatus : 502;

export type ClassifiedWireReply = ReportedOpening & {
  readonly outcome: AttemptOutcome;
  readonly requiresEvidence: boolean;
  readonly storeEvidence: boolean;
  readonly awaitsSettlement: boolean;
};

export function classifyOpEnvelope(
  envelope: OpEnvelope,
  expected: { readonly requestId: string; readonly opName?: string },
): ClassifiedWireReply {
  const isCorrupt = envelope.error?.code === ERROR_CODES.CORRUPT_CLAIM;
  if (
    !isCorrupt &&
    (envelope.requestId !== expected.requestId ||
      (envelope.productId && envelope.productId !== PE_TOOLS_PRODUCT_ID) ||
      (expected.opName !== undefined && envelope.opName !== expected.opName))
  ) {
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

  const interpreted = interpretOpOutcome(envelope);
  const meta = parseMetadataObject(interpreted.metadata);
  const opening = decodeReportedOpening(meta);
  const stepEvidence = extractStepEvidence(meta);

  switch (interpreted.kind) {
    case "in_flight":
      return {
        outcome: { kind: "unknown", dispatched: true, message: interpreted.summary },
        ...opening,
        requiresEvidence: false,
        storeEvidence: false,
        awaitsSettlement: true,
      };
    case "committed":
      if (!interpreted.hasResult) {
        return {
          outcome: { kind: "unknown", dispatched: true, message: interpreted.summary },
          ...opening,
          requiresEvidence: false,
          storeEvidence: true,
          awaitsSettlement: false,
        };
      }
      return {
        outcome: {
          kind: "succeeded",
          result: interpreted.result ?? null,
          ...stepEvidence,
        },
        ...opening,
        requiresEvidence: true,
        storeEvidence: true,
        awaitsSettlement: false,
      };
    case "refused_pre_effect":
      return {
        outcome: {
          kind: "refused",
          message: interpreted.error?.message ?? interpreted.summary,
        },
        ranOn: null,
        requiresEvidence: false,
        storeEvidence: true,
        awaitsSettlement: false,
      };
    case "cancelled_unchanged":
      return {
        outcome: { kind: "cancelled", ...stepEvidence },
        ...opening,
        requiresEvidence: true,
        storeEvidence: true,
        awaitsSettlement: false,
      };
    case "failed_unchanged": {
      const payload =
        envelope.result !== undefined && envelope.result !== null
          ? envelope.result
          : interpreted.error?.detail;
      return {
        outcome: {
          kind: "failed",
          status: statusForPeError(interpreted.error?.code),
          message: interpreted.error?.message ?? interpreted.summary,
          ...(payload !== undefined && payload !== null ? { payload } : {}),
          ...stepEvidence,
        },
        ...opening,
        requiresEvidence: true,
        storeEvidence: true,
        awaitsSettlement: false,
      };
    }
    case "confirmed_noncommit":
      return {
        outcome: {
          kind: "unknown",
          dispatched: true,
          message: interpreted.error?.message ?? interpreted.summary,
        },
        ...opening,
        requiresEvidence: false,
        storeEvidence: true,
        awaitsSettlement: false,
      };
    case "uncertain_effect":
      return {
        outcome: {
          kind: "unknown",
          dispatched: true,
          message: interpreted.error?.message ?? interpreted.summary,
        },
        ...opening,
        requiresEvidence: false,
        storeEvidence: false,
        awaitsSettlement: false,
      };
  }
}
