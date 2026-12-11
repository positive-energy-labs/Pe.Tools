import { receiptProducerSchema } from "@pe/host-contracts/agent";
import { computeBridgeSessionId, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { RevitBridge } from "@pe/host-internal/bridge";
import { invocationContext } from "@pe/runtime/context";
import { ByteSize, Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { z } from "zod";
import { requireHostMount } from "./command-registry.ts";
import { hostOwnership } from "./host-ownership.ts";
import { acceptNativeProducer, ReceiptExport } from "./receipt-export.ts";

const nativeReceiptProducerSchema = z.strictObject({
  processId: z.int().positive(),
  processStartUtcUnixMs: z.int().positive(),
  buildStamp: z.string().min(1).max(128),
  fact: receiptProducerSchema,
});

export const nativeReceiptsRoute = Layer.unwrap(
  Effect.gen(function* () {
    const bridge = yield* RevitBridge;
    const exporter = yield* ReceiptExport;
    return HttpRouter.add(
      ...requireHostMount("POST", "/api/revit/receipts", "Act").address,
      (request) => {
        const context = invocationContext();
        return Effect.gen(function* () {
          if (
            context?.principal?.kind !== "local" ||
            context.device !== undefined ||
            context.caller?.kind !== "human" ||
            context.caller.via !== "cli" ||
            request.headers[HOST_RUNTIME_SERVICE_HEADER] !== hostOwnership.serviceName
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
          const session = yield* bridge.snapshot(sessionId);
          if (
            !session.connected ||
            session.runtimeMatch !== "verified" ||
            session.processId !== processId ||
            session.processStartUtcUnixMs !== processStartUtcUnixMs ||
            session.lane !== hostOwnership.lane ||
            session.serviceName !== hostOwnership.serviceName ||
            (session.buildStamp != null && session.buildStamp !== buildStamp)
          )
            return Response.empty({ status: 409 });

          const recorded = yield* Effect.tryPromise(() =>
            acceptNativeProducer(exporter, {
              fact,
              connection: {
                sessionId,
                processId,
                processStartUtcUnixMs,
                lane: hostOwnership.lane,
                buildStamp,
              },
            }),
          ).pipe(Effect.result);
          return Response.empty({ status: recorded._tag === "Success" ? 204 : 503 });
        });
      },
    );
  }),
);
