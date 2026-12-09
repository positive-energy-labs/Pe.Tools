import { BridgeWireCodes, BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import { Deferred, Effect, Stream } from "effect";
import { Sse } from "effect/encoding";
import { sdkInventoryFrame, type SdkInventory } from "./bridge-inventory.ts";
import type { BridgeNativeTerminalFields } from "./action-dispatch.ts";
import type { VerifiedNativeEvidence } from "@pe/host-internal/native-evidence";
import { fetchBridgeBytes, fetchBridgeOp, type BridgeOpWireReply } from "./native-wire.ts";
import {
  awaitsSdkSettlement,
  decodeSdkTerminal,
  isUnresolvedSdkFrame,
  matchingSdkFrame,
  SdkBridgeExchange,
  sdkFailureStatus,
  sdkNotDispatched,
  sdkOpPath,
  SDK_OP_BODY_LIMIT,
  type SdkEndpoint,
  type SdkOpAvailability,
  type SdkOpFrame,
} from "./sdk-bridge-frame.ts";

export {
  decodeSdkTerminal,
  isUnresolvedSdkFrame,
  sdkFailureStatus,
  sdkNotDispatched,
  sdkOpPath,
  SDK_OP_BODY_LIMIT,
  type SdkEndpoint,
  type SdkOpAvailability,
  type SdkOpFrame,
};

const fetchBridge = (endpoint: SdkEndpoint, path: string, init: RequestInit) =>
  fetch(`http://127.0.0.1:${endpoint.port}${path}`, {
    ...init,
    redirect: "error",
    headers: { ...init.headers, [BridgeWireRoutes.TokenHeader]: endpoint.token },
  });

const utf8Decoder = new TextDecoder("utf-8");

export const sdkBridgeJson = Effect.fn("RevitBridge.exchange")(function* (
  endpoint: SdkEndpoint,
  path: string,
  method = "GET",
  body?: string,
) {
  const raw = yield* fetchBridgeBytes(endpoint, path, method, body);
  return yield* Effect.try({
    try: (): unknown => JSON.parse(utf8Decoder.decode(raw)),
    catch: (cause) => new SdkBridgeExchange({ path, cause }),
  });
});

interface FollowedSdkBridgeReply {
  readonly frame: SdkOpFrame;
  readonly terminal: BridgeNativeTerminalFields | undefined;
  readonly wireEvidence: VerifiedNativeEvidence | undefined;
}

export const sdkBridgeOp = Effect.fn("RevitBridge.op")(function* (
  endpoint: SdkEndpoint,
  path: string,
  method?: string,
  body?: string,
) {
  return yield* fetchBridgeOp(endpoint, path, { method, body });
});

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
      fetchBridgeOp(endpoint, path, {
        method: post ? "POST" : "GET",
        body: post ? body : undefined,
        attest: { requestId, key },
      }),
    );
    post = false;
    if (reply._tag === "Success") {
      const { frame, terminal: attestedTerminal, wireEvidence } = reply.success;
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
            terminal: decodeSdkTerminal(refusal),
            wireEvidence: undefined,
          } satisfies FollowedSdkBridgeReply;
        }
        if (terminal) {
          yield* Deferred.succeed(available, sdkNotDispatched(terminal) ? "not-sent" : "reached");
          if (!awaitsSdkSettlement(terminal)) {
            return {
              frame: terminal,
              terminal:
                attestedTerminal ??
                (sdkNotDispatched(terminal) ? decodeSdkTerminal(terminal) : undefined),
              wireEvidence,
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
