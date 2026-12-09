import { nativeReceiptResponseSchema, observedSchema, touchedSchema } from "@pe/agent-contracts";
import {
  BridgeWireCodes,
  BridgeWireRoutes,
  BridgeWireVerdictsAll,
} from "@pe/host-contracts/pe-revit-contract";
import { Deferred, Effect, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import { z } from "zod";
import { sdkInventoryFrame, type SdkInventory } from "./bridge-inventory.ts";
import type { BridgeNativeTerminalFields } from "./action-dispatch.ts";
import type { VerifiedNativeEvidence } from "@pe/host-internal/native-evidence";
import { mintTransportEvidence } from "./native-evidence-seal.ts";

export type SdkEndpoint = { readonly port: number; readonly token: string };
export type SdkOpAvailability = "reached" | "not-sent" | "uncertain";
export const SDK_OP_BODY_LIMIT = 16 * 1024 * 1024;

class SdkBridgeExchange extends Schema.TaggedError<SdkBridgeExchange>()("SdkBridgeExchange", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {}

const opFrame = z.object({
  verdict: z.enum(BridgeWireVerdictsAll),
  requestId: z.string().optional(),
  key: z.string().optional(),
  code: z.string().optional(),
  detail: z.string().optional(),
  result: z.unknown(),
  touched: z.unknown(),
  evidence: z.unknown(),
});
const lateFrame = opFrame.extend({ settledUtc: z.iso.datetime() });
export const sdkOpFrame = opFrame.extend({ late: z.unknown().optional() });
export type SdkOpFrame = z.infer<typeof sdkOpFrame>;

/** Project a validated SDK receipt into the product journal's existing terminal facts. */
export function decodeSdkTerminal(frame: SdkOpFrame): BridgeNativeTerminalFields | undefined {
  if (frame.verdict === "ok" && frame.touched !== undefined) {
    const receipt = nativeReceiptResponseSchema.safeParse({
      payload: frame.result,
      touched: frame.touched,
      ...(frame.evidence !== undefined ? { evidence: frame.evidence } : {}),
    });
    if (!receipt.success || !("payload" in receipt.data)) return undefined;
    const { touched, evidence } = receipt.data;
    return { bridgeReply: "touched", touched, ...(evidence ? { nativeEvidence: evidence } : {}) };
  }
  const evidence = observedSchema.optional().safeParse(frame.evidence);
  const touched = touchedSchema.optional().safeParse(frame.touched);
  if (
    !evidence.success ||
    !touched.success ||
    (frame.verdict === "ok" && frame.result === undefined)
  )
    return undefined;
  return {
    ...(touched.data
      ? { bridgeReply: "touched", touched: touched.data }
      : { bridgeReply: "missing-touched" }),
    ...(evidence.data ? { nativeEvidence: evidence.data } : {}),
  };
}

const fetchBridge = (endpoint: SdkEndpoint, path: string, init: RequestInit) =>
  fetch(`http://127.0.0.1:${endpoint.port}${path}`, {
    ...init,
    redirect: "error",
    headers: { ...init.headers, [BridgeWireRoutes.TokenHeader]: endpoint.token },
  });

const utf8Decoder = new TextDecoder("utf-8");

const parseUtf8Json = (raw: Uint8Array): unknown => JSON.parse(utf8Decoder.decode(raw));

const sdkBridgeBytes = Effect.fn("RevitBridge.exchangeBytes")(function* (
  endpoint: SdkEndpoint,
  path: string,
  method = "GET",
  body?: string,
) {
  return yield* Effect.tryPromise({
    try: async (signal): Promise<Uint8Array> => {
      const response = await fetchBridge(endpoint, path, {
        method,
        body,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        signal,
      });
      return new Uint8Array(await response.arrayBuffer());
    },
    catch: (cause) => new SdkBridgeExchange({ path, cause }),
  }).pipe(Effect.timeout("7 seconds"));
});

export const sdkBridgeJson = Effect.fn("RevitBridge.exchange")(function* (
  endpoint: SdkEndpoint,
  path: string,
  method = "GET",
  body?: string,
) {
  const raw = yield* sdkBridgeBytes(endpoint, path, method, body);
  return yield* Effect.try({
    try: (): unknown => parseUtf8Json(raw),
    catch: (cause) => new SdkBridgeExchange({ path, cause }),
  });
});

export const sdkOpPath = (requestId: string) =>
  BridgeWireRoutes.OpPrefix + encodeURIComponent(requestId);

interface SdkBridgeOpWireReply {
  readonly frame: SdkOpFrame;
  readonly raw: Uint8Array;
}

interface FollowedSdkBridgeReply extends SdkBridgeOpWireReply {
  readonly terminal: BridgeNativeTerminalFields | undefined;
  readonly wireEvidence: VerifiedNativeEvidence | undefined;
}

export const sdkBridgeOp = Effect.fn("RevitBridge.op")(function* (
  endpoint: SdkEndpoint,
  path: string,
  method?: string,
  body?: string,
) {
  const raw = yield* sdkBridgeBytes(endpoint, path, method, body);
  const decoded = yield* Effect.try({
    try: (): unknown => parseUtf8Json(raw),
    catch: (cause) => new SdkBridgeExchange({ path, cause }),
  });
  const parsed = sdkOpFrame.safeParse(decoded);
  if (!parsed.success) return yield* new SdkBridgeExchange({ path, cause: parsed.error });
  return { frame: parsed.data, raw } satisfies SdkBridgeOpWireReply;
});

/**
 * Module-private bridge wire decoder: mints `VerifiedNativeEvidence` strictly from the untouched
 * raw HTTP response bytes (`Uint8Array`, preserving any UTF-8 BOM) received by `sdkBridgeOp`.
 */
function decodeBridgeWireReply(
  rawBody: Uint8Array,
  requestId: string,
  key: string,
): {
  readonly terminal: BridgeNativeTerminalFields | undefined;
  readonly wireEvidence: VerifiedNativeEvidence | undefined;
} {
  let json: unknown;
  try {
    json = parseUtf8Json(rawBody);
  } catch {
    return { terminal: undefined, wireEvidence: undefined };
  }
  const parsed = sdkOpFrame.safeParse(json);
  if (!parsed.success) return { terminal: undefined, wireEvidence: undefined };
  const matched = matchingSdkFrame(parsed.data, requestId, key);
  if (!matched || isUnresolvedSdkFrame(matched))
    return { terminal: undefined, wireEvidence: undefined };
  const terminal = decodeSdkTerminal(matched);
  if (!terminal) return { terminal: undefined, wireEvidence: undefined };
  return {
    terminal,
    wireEvidence: mintTransportEvidence(requestId, "bridge", rawBody),
  };
}

const timedOutBeforeDispatch = (frame: Pick<SdkOpFrame, "verdict" | "code">) =>
  frame.verdict === "timed-out" && frame.code === BridgeWireCodes.TimedOutBeforeDispatch;

const awaitsSdkSettlement = (frame: Pick<SdkOpFrame, "verdict" | "code">) =>
  frame.verdict === "started" ||
  frame.verdict === "abandoned" ||
  (frame.verdict === "timed-out" && !timedOutBeforeDispatch(frame));

export const isUnresolvedSdkFrame = (frame: Pick<SdkOpFrame, "verdict" | "code">) =>
  awaitsSdkSettlement(frame) ||
  frame.code === BridgeWireCodes.AttemptOutcomeUnknown ||
  frame.code === BridgeWireCodes.AttemptConflict ||
  frame.code === BridgeWireCodes.AttemptUnreceipted ||
  frame.code === BridgeWireCodes.AttemptResponseUnavailable ||
  frame.code === BridgeWireCodes.AttemptAnsweredElsewhere ||
  frame.code === BridgeWireCodes.AttemptEnded;

export const sdkNotDispatched = (frame: Pick<SdkOpFrame, "verdict" | "code">) =>
  (frame.verdict === "refused" && !isUnresolvedSdkFrame(frame)) ||
  timedOutBeforeDispatch(frame) ||
  (frame.verdict === "cancelled" && frame.code === BridgeWireCodes.CancelledBeforeDispatch);

export const sdkFailureStatus = ({ verdict, code }: Pick<SdkOpFrame, "verdict" | "code">) =>
  verdict === "cancelled"
    ? 499
    : verdict === "refused"
      ? code === BridgeWireCodes.QueueUnresponsive
        ? 423
        : 409
      : verdict === "timed-out"
        ? 504
        : 502;

/** An eventual result belongs to the receipt only when both frames identify the same attempt. */
export function matchingSdkFrame(frame: SdkOpFrame, requestId: string, key: string) {
  if (frame.requestId !== requestId || frame.key !== key) return undefined;
  const late = lateFrame.safeParse(frame.late).data;
  return late?.requestId === requestId &&
    late.key === key &&
    awaitsSdkSettlement(frame) &&
    !isUnresolvedSdkFrame(late)
    ? late
    : frame;
}

/** An HTTP failure proves nothing about admission. Read the same id before resending the same body. */
export const followSdkOp = Effect.fn("RevitBridge.followOp")(function* (
  endpoint: SdkEndpoint,
  requestId: string,
  key: string,
  body: string,
  available: Deferred.Deferred<SdkOpAvailability>,
  unsettled: (frame: SdkOpFrame) => Effect.Effect<void>,
) {
  let post = true;
  let admitted = false;
  let reportedWait = false;
  while (true) {
    const path = post ? BridgeWireRoutes.OpRun : sdkOpPath(requestId);
    const reply = yield* Effect.result(
      sdkBridgeOp(endpoint, path, post ? "POST" : "GET", post ? body : undefined),
    );
    post = false;
    if (reply._tag === "Success") {
      const { frame, raw } = reply.success;
      if (frame.requestId === requestId && frame.code === BridgeWireCodes.UnknownRequest) {
        post = !admitted;
      } else {
        const terminal = matchingSdkFrame(frame, requestId, key);
        if (
          !terminal &&
          frame.requestId === requestId &&
          frame.verdict === "refused" &&
          frame.code === BridgeWireCodes.RequestIdUnusable
        ) {
          // The SDK refuses an id that cannot name a receipt before it reads the key, so the frame
          // names the route, not this op. No receipt can ever exist under that id: never sent.
          const refusal = { ...frame, key };
          yield* Deferred.succeed(available, "not-sent");
          return {
            frame: refusal,
            raw,
            terminal: decodeSdkTerminal(refusal),
            wireEvidence: undefined,
          } satisfies FollowedSdkBridgeReply;
        }
        if (terminal) {
          yield* Deferred.succeed(available, sdkNotDispatched(terminal) ? "not-sent" : "reached");
          if (!awaitsSdkSettlement(terminal)) {
            const decoded = decodeBridgeWireReply(raw, requestId, key);
            return {
              frame: terminal,
              raw,
              terminal:
                decoded.terminal ??
                (sdkNotDispatched(terminal) ? decodeSdkTerminal(terminal) : undefined),
              wireEvidence: decoded.wireEvidence,
            } satisfies FollowedSdkBridgeReply;
          }
          admitted = true;
          if (!reportedWait && terminal.verdict !== "started") {
            reportedWait = true;
            yield* unsettled(terminal);
          }
        } else if (
          frame.verdict === "refused" &&
          frame.requestId === undefined &&
          frame.code?.startsWith("bridge.")
        ) {
          // The guard chain rejected this exchange. After an ambiguous send it cannot attest the op.
          if (
            path === BridgeWireRoutes.OpRun &&
            !admitted &&
            frame.code === BridgeWireCodes.RequestTooLarge
          ) {
            const refusal = { ...frame, requestId, key };
            return {
              frame: refusal,
              raw,
              terminal: decodeSdkTerminal(refusal),
              wireEvidence: undefined,
            } satisfies FollowedSdkBridgeReply;
          }
        }
      }
    }
    yield* Effect.sleep("250 millis");
  }
});

export const sdkBridgeEvents = (
  endpoint: SdkEndpoint,
  cursor: SdkInventory | undefined,
  connected: Effect.Effect<void>,
) => {
  const path =
    BridgeWireRoutes.Events +
    (cursor
      ? `?${new URLSearchParams({
          [BridgeWireRoutes.IncarnationQuery]: cursor.incarnationId,
          [BridgeWireRoutes.AfterSeqQuery]: String(cursor.seq),
        })}`
      : "");
  return Stream.unwrap(
    Effect.gen(function* () {
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (value) => Effect.sync(() => value.abort()),
      );
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchBridge(endpoint, path, { signal: AbortSignal.any([signal, controller.signal]) }),
        catch: (cause) => new SdkBridgeExchange({ path, cause }),
      }).pipe(Effect.timeout("7 seconds"));
      const body = response.body;
      if (
        !response.ok ||
        !body ||
        !response.headers.get("content-type")?.startsWith("text/event-stream")
      )
        return yield* new SdkBridgeExchange({ path, cause: "Expected an SDK event stream" });
      yield* connected;
      return Stream.fromReadableStream({
        evaluate: () => body,
        onError: (cause) => new SdkBridgeExchange({ path, cause }),
      }).pipe(
        // Keepalive comments count as transport activity even when the document has not changed.
        Stream.timeout("25 seconds"),
        Stream.decodeText(),
        Stream.pipeThroughChannel(Sse.decodeDataSchema(sdkInventoryFrame)),
      );
    }),
  );
};
