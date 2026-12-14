import { NodeHttpServerRequest } from "@effect/platform-node";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { receiptProducerSchema } from "./host-facts.ts";
import { computeBridgeSessionId } from "./sdk-document-identity.ts";

import { HostConfig, RequestIdentity, RevitFleet } from "@pe/host-core";
import { ByteSize, Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { z } from "zod";
import { requireHostMount } from "./command-registry.ts";
import { isDirectLoopback } from "./local/plugin-types.ts";
import { acceptNativeProducer, ReceiptExport } from "./receipt-export.ts";

const nativeReceiptProducerSchema = z.strictObject({
  processId: z.int().positive(),
  processStartUtcUnixMs: z.int().positive(),
  buildStamp: z.string().min(1).max(128),
  fact: receiptProducerSchema,
});

export const nativeReceiptsRoute = Layer.unwrap(
  Effect.gen(function* () {
    const fleet = yield* RevitFleet;
    const host = yield* HostConfig;
    const exporter = yield* ReceiptExport;
    return HttpRouter.add(
      ...requireHostMount("POST", "/api/revit/receipts", "Act").address,
      (request) =>
        Effect.gen(function* () {
          const identity = yield* RequestIdentity;
          const { caller } = identity;
          const socket = NodeHttpServerRequest.toIncomingMessage(request)?.socket;
          // The SDK does not have a T3 credential. Its authority here is the direct socket plus
          // the owned process in the fleet below. The in-process door cannot present that socket.
          if (
            !socket?.localPort ||
            !isDirectLoopback(request.headers, socket.remoteAddress, socket.localPort) ||
            request.headers.origin !== undefined ||
            request.headers["sec-fetch-site"] !== undefined ||
            (caller.kind !== "anonymous" &&
              (caller.kind !== "human" ||
                identity.readOnly ||
                caller.device !== undefined ||
                (caller.via !== "local" && caller.via !== "cli"))) ||
            request.headers[HOST_RUNTIME_SERVICE_HEADER] !== host.serviceName
          )
            return Response.empty({ status: 403 });
          const raw = yield* request.json.pipe(
            Effect.provideService(
              HttpServerRequest.MaxBodySize,
              ByteSize.fromInputUnsafe(256 * 1024),
            ),
            Effect.option,
          );
          if (raw._tag === "None") return Response.empty({ status: 400 });
          const parsed = nativeReceiptProducerSchema.safeParse(raw.value);
          if (!parsed.success || parsed.data.buildStamp !== parsed.data.fact.emitter.build)
            return Response.empty({ status: 400 });
          const { fact, processId, processStartUtcUnixMs, buildStamp } = parsed.data;
          if (fact.body.kind === "native") {
            const { process, requestId } = fact.body.localRef;
            if (
              requestId !== fact.join.requestId ||
              process.pid !== processId ||
              Date.parse(process.processStartUtc) !== processStartUtcUnixMs
            )
              return Response.empty({ status: 400 });
          }
          const sessionId = yield* Effect.promise(() =>
            computeBridgeSessionId({ processId, processStartUtcUnixMs }),
          );
          if (!sessionId) return Response.empty({ status: 400 });
          const { sessions } = yield* fleet.roster;
          const session = sessions.find((entry) => entry.sessionId === sessionId);
          if (
            !session ||
            session.process.id !== processId ||
            session.process.startUtcUnixMs !== processStartUtcUnixMs ||
            session.selector.lane !== host.lane ||
            session.selector.serviceName !== host.serviceName ||
            (session.buildStamp !== null && session.buildStamp !== buildStamp)
          )
            return Response.empty({ status: 409 });

          const recorded = yield* acceptNativeProducer(exporter, {
            fact,
            connection: {
              processId,
              processStartUtcUnixMs,
              lane: host.lane,
              buildStamp,
            },
          }).pipe(
            Effect.as(true),
            Effect.catchCause(() => Effect.succeed(false)),
          );
          return Response.empty({ status: recorded ? 204 : 503 });
        }),
    );
  }),
);
