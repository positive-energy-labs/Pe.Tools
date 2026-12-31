import {
  addressSchema,
  documentActTargetSchema,
  documentKeySchema,
  documentLineageEventSchema,
  nativeReceiptSchema,
  observedSchema,
  sameOpenFence,
  touchedSchema,
  type Address,
  type DocumentActTarget,
  type DocumentLineageEvent,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { hostOpSafety } from "@pe/host-contracts/generated";
import { isReadEffect } from "@pe/host-contracts/contracts";
import { interpretOpOutcome } from "@positive-energy/sdk-client/outcome";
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
} from "@positive-energy/sdk-client/protocol";
import { Effect, Schema } from "effect";
import type { AttemptOutcome, NativeStepEvidence } from "../ports.ts";
import type { Attempt, FleetDocument, ReportedOpening } from "../services.ts";
import { sha256Hex } from "../sha256.ts";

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

function hashNormalizedPath(rawPath: string): string {
  const s = rawPath.replace(/\//g, "\\");
  const unc = s.startsWith("\\\\");
  const drive = !unc && /^[a-zA-Z]:/.test(s) ? s.slice(0, 2) : "";
  const prefix = unc ? "\\\\" : drive ? `${drive}\\` : s.startsWith("\\") ? "\\" : "";
  const body = unc ? s.slice(2) : (drive ? s.slice(2) : s).replace(/^\\+/, "");
  const parts: string[] = [];
  for (const seg of body.split("\\")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > (unc ? 2 : 0)) parts.pop();
    } else parts.push(seg);
  }
  return sha256Hex(`${prefix}${parts.join("\\")}`.replace(/\\+$/, "").toLowerCase()).slice(0, 24);
}

export function decodeDocumentActTarget(key: string, fence: OpenFence): DocumentActTarget | null {
  const parsedKey = documentKeySchema.safeParse(key);
  if (!parsedKey.success) return null;
  return documentActTargetSchema.safeParse({ key: parsedKey.data, fence }).data ?? null;
}

export function trackedDocumentToFleet(
  sessionId: string,
  doc: TrackedDocumentSummary,
  cached?: { readonly path: string | null; readonly binding?: ProjectBinding },
): FleetDocument | null {
  const act = decodeDocumentActTarget(doc.key.id, {
    incarnationId: doc.fence.openIncarnationId,
    openId: String(doc.fence.openSequence),
    keyEpoch: doc.fence.keyEpoch ?? 0,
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
  const source =
    !isCloud && doc.key.isWorkshared && !doc.key.isDetached && centralPath
      ? (documentKeySchema.safeParse(`file:${hashNormalizedPath(centralPath)}`).data ?? act.key)
      : act.key;
  const cachedProjectHome = isFamily ? null : cached?.path;
  return {
    sessionId,
    act,
    sdkFence: doc.fence,
    title: doc.key.title ?? doc.basis?.opening.title ?? doc.key.id,
    isActive: doc.isActive,
    changeRevision: doc.fence.revisionSequence,
    source,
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
  pinnedRevision?: number,
): SdkOpenFence {
  if (
    liveDoc?.sdkFence &&
    liveDoc.act.key === target.key &&
    sameOpenFence(liveDoc.act.fence, target.fence)
  ) {
    return {
      ...liveDoc.sdkFence,
      documentKeyId: target.key,
      revisionSequence: pinnedRevision ?? liveDoc.sdkFence.revisionSequence,
      keyEpoch: target.fence.keyEpoch,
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
    revisionSequence: pinnedRevision ?? liveDoc?.changeRevision ?? 0,
    keyEpoch: target.fence.keyEpoch,
  };
}

export const DEFAULT_ACTION_TIMEOUT_MS = 600_000;
const memberActions = new Set(
  Object.entries(hostOpSafety)
    .filter(([, op]) => !isReadEffect(op.effect))
    .map(([key]) => key),
);

export function actionBudgetMs({ key, body }: Attempt) {
  if (!memberActions.has(key)) return undefined;
  if (
    key === "scripting.execute" &&
    body &&
    typeof body === "object" &&
    "timeoutSeconds" in body &&
    typeof body.timeoutSeconds === "number" &&
    body.timeoutSeconds > 0
  )
    return Math.min(body.timeoutSeconds, 3600) * 1000;
  return DEFAULT_ACTION_TIMEOUT_MS;
}

export function buildOpRequestEnvelope(
  attempt: Attempt,
  liveDoc?: FleetDocument,
): OpRequestEnvelope {
  const budget = actionBudgetMs(attempt);
  const scriptOverheadMs = attempt.key === "scripting.execute" ? 60_000 : 0;
  const via = attempt.via?.trim();
  const metadata: Record<string, JsonValue> = {
    ...(via ? { via } : {}),
    ...(attempt.reviewed
      ? { changeRevision: attempt.reviewed.changeRevision, source: attempt.reviewed.source }
      : {}),
    ...(attempt.target ? { key: attempt.target.key } : {}),
  };
  return {
    requestId: attempt.requestId,
    opName: attempt.key,
    ...(budget !== undefined && { timeoutMs: budget + scriptOverheadMs }),
    input: (attempt.body ?? {}) as JsonValue,
    expectedFence: attempt.target
      ? buildExpectedFence(
          attempt.target,
          liveDoc,
          attempt.reviewed?.changeRevision ?? attempt.snapshotRevision,
        )
      : null,
    expectedProductId: PE_TOOLS_PRODUCT_ID,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

const SDK_LINEAGE_KINDS: Readonly<Record<string, DocumentLineageEvent["kind"]>> = {
  saved_as: "save-as",
  "save-as": "save-as",
  key_changed: "save-as",
  detach: "detach",
  detached: "detach",
  clone: "clone",
  cloned: "clone",
};

export function decodeLineagePayload(
  raw: unknown,
  context?: {
    readonly seq?: number;
    readonly cursor?: number;
  },
): DocumentLineageEvent | null {
  const direct = documentLineageEventSchema.safeParse(raw);
  if (direct.success) return direct.data;
  const sdk = DocumentLineageEventSchema.safeParse(raw);
  if (!sdk.success || !sdk.data.document) return null;
  const kind = SDK_LINEAGE_KINDS[sdk.data.kind];
  if (!kind) return null;
  const doc = sdk.data.document;
  const toKey = documentKeySchema.safeParse(doc.key.id).data;
  if (!toKey) return null;
  const prevKey = documentKeySchema.safeParse(
    sdk.data.previousDocumentKeyId ?? sdk.data.previousFence?.documentKeyId,
  ).data;
  if (kind === "save-as" && (!prevKey || prevKey === toKey)) return null;
  const prev = sdk.data.previousFence;
  const fromFence: OpenFence | null = prev
    ? {
        incarnationId: prev.openIncarnationId,
        openId: String(prev.openSequence),
        keyEpoch: prev.keyEpoch ?? 0,
      }
    : null;
  const seq = context?.seq && context.seq >= 1 ? context.seq : 1;
  const tag = context?.cursor !== undefined ? `${context.cursor}:${seq}` : String(seq);
  return {
    lineageId: `${doc.fence.openIncarnationId}:${doc.fence.openSequence}:${tag}`,
    seq,
    incarnationId: doc.fence.openIncarnationId,
    kind,
    fromKey: prevKey ?? toKey,
    toKey,
    fromFence,
    toFence: {
      incarnationId: doc.fence.openIncarnationId,
      openId: String(doc.fence.openSequence),
      keyEpoch: doc.fence.keyEpoch ?? 0,
    },
  };
}

export const isUnknownRequestEnvelope = (envelope: OpEnvelope, requestId: string): boolean =>
  envelope.requestId === requestId &&
  envelope.verdict === "rejected" &&
  envelope.error?.code === ERROR_CODES.OP_NOT_FOUND;

export const acceptsReportedOpening = (
  target: DocumentActTarget,
  report: ReportedOpening,
): boolean =>
  report.ranOn === null
    ? !report.ranOnMalformed
    : report.ranOn.key === target.key && sameOpenFence(report.ranOn.fence, target.fence);

function parseMetadataObject(raw: unknown): Record<string, unknown> | null {
  const val =
    typeof raw === "string"
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return null;
          }
        })()
      : raw;
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractStepEvidence(meta: Record<string, unknown> | null): NativeStepEvidence {
  if (!meta) return {};
  const touched =
    meta.touched !== undefined ? touchedSchema.safeParse(meta.touched).data : undefined;
  const rawEvidence = meta.nativeEvidence ?? meta.evidence;
  const nativeEvidence =
    rawEvidence !== undefined ? observedSchema.safeParse(rawEvidence).data : undefined;
  const opReceipt =
    meta.opReceipt !== undefined ? nativeReceiptSchema.safeParse(meta.opReceipt).data : undefined;
  const transport = meta.transport === "sdk" ? ("sdk" as const) : undefined;
  return {
    ...(transport ? { transport } : {}),
    ...(opReceipt !== undefined ? { opReceipt } : {}),
    ...(touched !== undefined ? { touched } : {}),
    ...(nativeEvidence !== undefined ? { nativeEvidence } : {}),
  };
}

const statusForPeError = (code: string | undefined): number =>
  code && code in ERROR_CODE_METADATA ? ERROR_CODE_METADATA[code as PeErrorCode].httpStatus : 502;

const unknownWithEvidence = (message: string, evidence: NativeStepEvidence): AttemptOutcome =>
  Object.assign({ kind: "unknown" as const, dispatched: true, message }, evidence);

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
  const ranOnParsed =
    meta && meta.ranOn !== undefined ? documentActTargetSchema.safeParse(meta.ranOn) : null;
  const opening: ReportedOpening = !ranOnParsed
    ? { ranOn: null }
    : ranOnParsed.success
      ? { ranOn: ranOnParsed.data }
      : { ranOn: null, ranOnMalformed: true };
  const ev = extractStepEvidence(meta);
  const reply = (
    outcome: AttemptOutcome,
    requiresEvidence: boolean,
    storeEvidence: boolean,
    awaitsSettlement = false,
    op: ReportedOpening = opening,
  ): ClassifiedWireReply => ({
    outcome,
    ...op,
    requiresEvidence,
    storeEvidence,
    awaitsSettlement,
  });

  switch (interpreted.kind) {
    case "in_flight":
      return reply(
        { kind: "unknown", dispatched: true, message: interpreted.summary },
        false,
        false,
        true,
      );
    case "committed":
      return interpreted.hasResult
        ? reply({ kind: "succeeded", result: interpreted.result ?? null, ...ev }, true, true)
        : reply(
            unknownWithEvidence(
              interpreted.error
                ? `${interpreted.summary} (${interpreted.error.code}: ${interpreted.error.message})`
                : interpreted.summary,
              ev,
            ),
            false,
            true,
          );
    case "refused_pre_effect":
      return reply(
        { kind: "refused", message: interpreted.error?.message ?? interpreted.summary },
        false,
        true,
        false,
        { ranOn: null },
      );
    case "cancelled_unchanged":
      return reply({ kind: "cancelled", ...ev }, true, true);
    case "failed_unchanged": {
      const payload =
        envelope.result !== undefined && envelope.result !== null
          ? envelope.result
          : interpreted.error?.detail;
      return reply(
        {
          kind: "failed",
          status: statusForPeError(interpreted.error?.code),
          message: interpreted.error?.message ?? interpreted.summary,
          ...(payload !== undefined && payload !== null ? { payload } : {}),
          ...ev,
        },
        true,
        true,
      );
    }
    case "confirmed_noncommit":
    case "uncertain_effect":
      return reply(
        unknownWithEvidence(interpreted.error?.message ?? interpreted.summary, ev),
        false,
        true,
      );
  }
}
