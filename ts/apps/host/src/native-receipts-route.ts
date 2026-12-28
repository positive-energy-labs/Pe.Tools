import { NodeHttpServerRequest } from "@effect/platform-node";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { receiptProducerSchema } from "./host-facts.ts";

import { HostConfig, RequestIdentity, RevitFleet } from "@pe/host-core";
import { ByteSize, Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { z } from "zod";
import { requireHostMount } from "./command-registry.ts";
import { isDirectLoopback } from "./local/plugin-types.ts";
import { acceptNativeProducer, ReceiptExport } from "./receipt-export.ts";
import { revitObservationSchema, type RevitObservations } from "./revit-observations.ts";

const producer = z.strictObject({
  launchId: z.string().min(1).max(64).optional(),
  processId: z.int().positive(),
  processStartUtcUnixMs: z.int().positive(),
  buildStamp: z.string().min(1).max(128),
});
const receipt = producer.extend({ fact: receiptProducerSchema });
const observation = producer.extend({ observation: revitObservationSchema });

export const nativeReceiptsRoute = (observations: RevitObservations) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const host = yield* HostConfig;
      const exporter = yield* ReceiptExport;
      const handle =
        (schema: typeof receipt | typeof observation) =>
        (request: HttpServerRequest.HttpServerRequest) =>
          Effect.gen(function* () {
            const identity = yield* RequestIdentity;
            const { caller } = identity;
            const socket = NodeHttpServerRequest.toIncomingMessage(request)?.socket;
            if (
              !socket?.localPort ||
              !isDirectLoopback(request.headers, socket.remoteAddress, socket.localPort) ||
              request.headers.origin !== undefined ||
              request.headers["sec-fetch-site"] !== undefined ||
              (schema === observation && caller.kind === "anonymous") ||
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
                ByteSize.fromInputUnsafe(schema === observation ? 16 * 1024 : 256 * 1024),
              ),
              Effect.option,
            );
            if (raw._tag === "None") return Response.empty({ status: 400 });
            const parsed = schema.safeParse(raw.value);
            if (!parsed.success) return Response.empty({ status: 400 });
            const { launchId, processId, processStartUtcUnixMs, buildStamp } = parsed.data;
            const { sessions, documents } = yield* fleet.roster;
            const session = launchId
              ? sessions.find((entry) => entry.sessionId === launchId)
              : sessions.find(
                  (entry) =>
                    entry.process.id === processId &&
                    entry.process.startUtcUnixMs === processStartUtcUnixMs,
                );
            if (
              !session ||
              session.process.id !== processId ||
              session.process.startUtcUnixMs !== processStartUtcUnixMs ||
              session.selector.lane !== host.lane ||
              session.selector.serviceName !== host.serviceName ||
              (session.buildStamp !== null && session.buildStamp !== buildStamp)
            )
              return Response.empty({ status: 409 });

            if ("observation" in parsed.data) {
              const value = parsed.data.observation;
              const sessionDocs = documents.filter((doc) => doc.sessionId === session.sessionId);
              const matchesDocIncarnation = sessionDocs.some(
                (doc) => doc.act.fence.incarnationId === value.target.fence.incarnationId,
              );
              const matchesClosedAfterRemoval =
                value.event.kind === "closed" &&
                sessionDocs.every((doc) => doc.act.key !== value.target.key);
              if (
                (!matchesDocIncarnation && !matchesClosedAfterRemoval) ||
                value.at < processStartUtcUnixMs
              )
                return Response.empty({ status: 409 });
              const accepted = yield* Effect.tryPromise(() =>
                observations.native(value, {
                  pid: processId,
                  processStartMs: processStartUtcUnixMs,
                }),
              ).pipe(
                Effect.as(true),
                Effect.catch(() => Effect.succeed(false)),
              );
              return Response.empty({ status: accepted ? 204 : 503 });
            }
            const { fact } = parsed.data;
            if (buildStamp !== fact.emitter.build) return Response.empty({ status: 400 });
            if (fact.body.kind === "native") {
              const { process, requestId } = fact.body.localRef;
              if (
                requestId !== fact.join.requestId ||
                process.pid !== processId ||
                Date.parse(process.processStartUtc) !== processStartUtcUnixMs
              )
                return Response.empty({ status: 400 });
            }
            const recorded = yield* acceptNativeProducer(exporter, {
              fact,
              connection: {
                sessionId: session.sessionId,
                lane: host.lane,
                buildStamp,
              },
            }).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            );
            return Response.empty({ status: recorded ? 204 : 503 });
          });
      return Layer.merge(
        HttpRouter.add(
          ...requireHostMount("POST", "/api/revit/receipts", "Act").address,
          handle(receipt),
        ),
        HttpRouter.add(
          ...requireHostMount("POST", "/api/revit/observations", "Act").address,
          handle(observation),
        ),
      );
    }),
  );
