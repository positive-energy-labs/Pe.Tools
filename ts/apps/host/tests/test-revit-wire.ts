import {
  ERROR_CODES,
  type JsonValue,
  type OpEnvelope,
  type OpRequestEnvelope,
  type PeErrorCode,
  type SseEventEnvelope,
  type TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
import { RevitTransport, TransportLost, type RevitRoster } from "@pe/host-core";
import { Effect, Stream } from "effect";
import {
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";

export { makeOpEnvelope, makeSseEvent, makeTrackedDoc };

const decoder = new TextDecoder();

export interface TestWireRequest {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: string;
}

export interface TestWireReply {
  readonly status: number;
  readonly body: Uint8Array;
}

export type ExchangeFn = (
  sessionId: string,
  request: TestWireRequest,
) => Effect.Effect<TestWireReply> | TestWireReply;

function mapLegacyErrorCode(raw: unknown): PeErrorCode {
  if (typeof raw === "string") {
    if (raw in ERROR_CODES) return raw as PeErrorCode;
    if (raw === "stale-fence" || raw === "document.stale") return ERROR_CODES.DOC_FENCE_MISMATCH;
    if (raw === "op.unknown") return ERROR_CODES.OP_NOT_FOUND;
    if (raw === "cancelled") return ERROR_CODES.CANCELLED;
  }
  return ERROR_CODES.INVALID_REQUEST;
}

function parseMeta(raw: OpRequestEnvelope["metadata"]): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return {};
}

export function legacyRequestFromOp(req: OpRequestEnvelope): TestWireRequest {
  const meta = parseMeta(req.metadata);
  const target = req.expectedFence
    ? {
        key: req.expectedFence.documentKeyId,
        fence: {
          incarnationId: req.expectedFence.openIncarnationId,
          openId: String(req.expectedFence.openSequence),
          keyEpoch: 0,
        },
        ...(typeof meta.changeRevision === "number" ? { changeRevision: meta.changeRevision } : {}),
        ...(typeof meta.source === "string" ? { source: meta.source } : {}),
      }
    : undefined;
  return {
    method: "POST",
    path: "/op/run",
    body: JSON.stringify({
      requestId: req.requestId,
      key: req.opName,
      body: req.input ?? {},
      ...(typeof meta.via === "string" ? { via: meta.via } : {}),
      ...(target ? { target } : {}),
    }),
  };
}

export function legacyReplyToOpEnvelope(
  sessionId: string,
  reply: TestWireReply,
  requestId: string,
  opName: string,
): Effect.Effect<OpEnvelope, TransportLost> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(reply.body));
  } catch {
    return Effect.succeed(
      makeOpEnvelope({
        requestId,
        opName,
        verdict: "abandoned",
        effectKnowledge: "unknown",
        error: {
          code: ERROR_CODES.CORRUPT_CLAIM,
          message: `Malformed op reply (HTTP ${reply.status}).`,
          retryable: false,
        },
      }),
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return Effect.succeed(
      makeOpEnvelope({
        requestId,
        opName,
        verdict: "abandoned",
        effectKnowledge: "unknown",
        error: {
          code: ERROR_CODES.CORRUPT_CLAIM,
          message: `Malformed op reply (HTTP ${reply.status}).`,
          retryable: false,
        },
      }),
    );
  }
  const obj = parsed as Record<string, unknown>;
  const replyRequestId = typeof obj.requestId === "string" ? obj.requestId : requestId;
  const replyOpName = typeof obj.key === "string" ? obj.key : opName;
  if (reply.status === 404 || obj.code === "OP_NOT_FOUND" || obj.code === "op.unknown") {
    return Effect.succeed(
      makeOpEnvelope({
        requestId: replyRequestId,
        opName: replyOpName,
        verdict: "rejected",
        effectKnowledge: "unchanged",
        error: {
          code: ERROR_CODES.OP_NOT_FOUND,
          message: String(obj.detail ?? "Unknown operation."),
          retryable: false,
        },
      }),
    );
  }
  const metadata: Record<string, JsonValue> = {};
  if (obj.touched !== undefined) metadata.touched = obj.touched as JsonValue;
  if (obj.evidence !== undefined) metadata.evidence = obj.evidence as JsonValue;
  if (obj.nativeEvidence !== undefined) metadata.nativeEvidence = obj.nativeEvidence as JsonValue;
  if (obj.opReceipt !== undefined) metadata.opReceipt = obj.opReceipt as JsonValue;
  if (obj.ranOn !== undefined) metadata.ranOn = obj.ranOn as JsonValue;
  if (obj.transport !== undefined) metadata.transport = obj.transport as JsonValue;
  const metaOpt = Object.keys(metadata).length > 0 ? { metadata } : {};
  const errorObj =
    typeof obj.error === "object" && obj.error !== null
      ? (obj.error as Record<string, unknown>)
      : null;
  const detail =
    typeof obj.detail === "string"
      ? obj.detail
      : typeof errorObj?.message === "string"
        ? errorObj.message
        : undefined;
  const verdict = obj.verdict;
  if (verdict === "ok" || verdict === "committed") {
    return Effect.succeed(
      makeOpEnvelope({
        requestId: replyRequestId,
        opName: replyOpName,
        verdict: "committed",
        effectKnowledge: "confirmed",
        ...(obj.result !== undefined ? { result: obj.result as JsonValue } : {}),
        ...metaOpt,
      }),
    );
  }
  if (verdict === "refused" || verdict === "rejected") {
    return Effect.succeed(
      makeOpEnvelope({
        requestId: replyRequestId,
        opName: replyOpName,
        verdict: "rejected",
        effectKnowledge: "unchanged",
        error: {
          code: mapLegacyErrorCode(obj.code ?? errorObj?.code),
          message: detail ?? "Refused",
          retryable: false,
        },
        ...metaOpt,
      }),
    );
  }
  if (verdict === "failed") {
    return Effect.succeed(
      makeOpEnvelope({
        requestId: replyRequestId,
        opName: replyOpName,
        verdict: "failed",
        effectKnowledge:
          obj.effectKnowledge === "unknown" || obj.effectKnowledge === "confirmed"
            ? obj.effectKnowledge
            : "unchanged",
        error: {
          code: mapLegacyErrorCode(obj.code ?? errorObj?.code),
          message: detail ?? "Failed",
          retryable: false,
        },
        ...metaOpt,
      }),
    );
  }
  if (verdict === "cancelled") {
    return Effect.succeed(
      makeOpEnvelope({
        requestId: replyRequestId,
        opName: replyOpName,
        verdict: "cancelled",
        effectKnowledge: "unchanged",
        ...metaOpt,
      }),
    );
  }
  if (verdict === "running" || verdict === "pending" || verdict === "started") {
    return Effect.succeed(
      makeOpEnvelope({
        requestId: replyRequestId,
        opName: replyOpName,
        verdict: verdict === "started" ? "running" : verdict,
        effectKnowledge: "none",
        ...metaOpt,
      }),
    );
  }
  return Effect.succeed(
    makeOpEnvelope({
      requestId: replyRequestId,
      opName: replyOpName,
      verdict: "abandoned",
      effectKnowledge: "unknown",
      error: {
        code: ERROR_CODES.CORRUPT_CLAIM,
        message: `Unrecognized op verdict (HTTP ${reply.status}).`,
        retryable: false,
      },
    }),
  );
}

export function makeLegacyRevitTransport(options: {
  readonly roster: Stream.Stream<RevitRoster>;
  readonly events: (
    sessionId: string,
    sinceCursor?: number,
  ) => Stream.Stream<SseEventEnvelope, TransportLost>;
  readonly listDocs: (
    sessionId: string,
  ) => Effect.Effect<readonly TrackedDocumentSummary[], TransportLost>;
  readonly exchange: ExchangeFn;
  readonly defaultProjectHome?: string | null;
}) {
  const opNames = new Map<string, string>();
  const runExchange = (sessionId: string, req: TestWireRequest) => {
    const out = options.exchange(sessionId, req);
    return Effect.isEffect(out) ? out : Effect.succeed(out);
  };
  return RevitTransport.of({
    roster: options.roster,
    events: options.events,
    listDocs: options.listDocs,
    invokeOp: (sessionId, request) =>
      Effect.gen(function* () {
        opNames.set(request.requestId, request.opName);
        const legacyReq = legacyRequestFromOp(request);
        const reply = yield* runExchange(sessionId, legacyReq);
        return yield* legacyReplyToOpEnvelope(sessionId, reply, request.requestId, request.opName);
      }),
    getOp: (sessionId, requestId) =>
      Effect.gen(function* () {
        const reply = yield* runExchange(sessionId, {
          method: "GET",
          path: `/op/${encodeURIComponent(requestId)}`,
        });
        return yield* legacyReplyToOpEnvelope(
          sessionId,
          reply,
          requestId,
          opNames.get(requestId) ?? "op.unknown",
        );
      }),
    cancelOp: (sessionId, requestId) =>
      Effect.gen(function* () {
        const reply = yield* runExchange(sessionId, {
          method: "POST",
          path: `/op/${encodeURIComponent(requestId)}/cancel`,
          body: JSON.stringify({ requestId }),
        });
        const settled = reply.status === 409;
        return {
          requestId,
          productId: "Pe.Tools",
          cancelRequested: reply.status === 200 || reply.status === 202,
          alreadySettled: settled,
        };
      }),
  });
}
