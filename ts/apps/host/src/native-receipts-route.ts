import { NodeHttpServerRequest } from "@effect/platform-node";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { receiptProducerSchema } from "./host-facts.ts";
import { computeBridgeSessionId } from "./sdk-document-identity.ts";

import {
  HostConfig,
  RequestIdentity,
  RevitFleet,
  SpaceObservations,
  type RememberedLinkHit,
} from "@pe/host-core";
import { ByteSize, Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { z } from "zod";
import { requireHostMount } from "./command-registry.ts";
import { isDirectLoopback } from "./local/plugin-types.ts";
import { acceptNativeProducer, ReceiptExport } from "./receipt-export.ts";
import { revitObservationSchema, type RevitObservations } from "./revit-observations.ts";

const producer = z.strictObject({
  processId: z.int().positive(),
  processStartUtcUnixMs: z.int().positive(),
  buildStamp: z.string().min(1).max(128),
});
const receipt = producer.extend({ fact: receiptProducerSchema });
const observation = producer.extend({ observation: revitObservationSchema });

const encodeHits = (hits: ReadonlyArray<RememberedLinkHit>): Uint8Array => {
  const out = Buffer.allocUnsafe(hits.reduce((n, h) => n + 72 + h.bytes.byteLength, 4));
  out.writeUInt32LE(hits.length, 0);
  let off = 4;
  for (const h of hits) {
    out.writeUInt32LE(h.index, off);
    out.write(h.sha256, off + 4, 64, "ascii");
    out.writeUInt32LE(h.bytes.byteLength, off + 68);
    out.set(h.bytes, off + 72);
    off += 72 + h.bytes.byteLength;
  }
  return out;
};

export const nativeReceiptsRoute = (observations: RevitObservations) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const host = yield* HostConfig;
      const exporter = yield* ReceiptExport;
      const space = yield* SpaceObservations;
      const readLoopback = (
        req: HttpServerRequest.HttpServerRequest,
        max: number,
        anon: boolean,
        ro: boolean,
      ) =>
        Effect.gen(function* () {
          const { caller, readOnly } = yield* RequestIdentity;
          const sock = NodeHttpServerRequest.toIncomingMessage(req)?.socket;
          const h = req.headers;
          const local = caller.kind === "human" && (ro || !readOnly) && !caller.device;
          const via = caller.kind === "human" && (caller.via === "local" || caller.via === "cli");
          const ok =
            !!sock?.localPort &&
            isDirectLoopback(h, sock.remoteAddress, sock.localPort) &&
            h.origin === undefined &&
            h["sec-fetch-site"] === undefined &&
            h[HOST_RUNTIME_SERVICE_HEADER] === host.serviceName &&
            ((local && via) || (anon && caller.kind === "anonymous"));
          if (!ok) return 403 as const;
          const raw = yield* req.json.pipe(
            Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.fromInputUnsafe(max)),
            Effect.option,
          );
          return raw._tag === "None" ? (400 as const) : { value: raw.value };
        });
      const spaceMemory = (req: HttpServerRequest.HttpServerRequest) =>
        Effect.gen(function* () {
          const got = yield* readLoopback(req, 8 * 1024 * 1024, false, true);
          if (typeof got === "number") return Response.empty({ status: got });
          const res = yield* Effect.result(space.lookupLinkMemory(got.value));
          if (res._tag === "Failure") return Response.empty({ status: res.failure.status });
          return Response.uint8Array(encodeHits(res.success), {
            contentType: "application/octet-stream",
          });
        });
      const handle =
        (schema: typeof receipt | typeof observation) =>
        (request: HttpServerRequest.HttpServerRequest) =>
          Effect.gen(function* () {
            const max = schema === observation ? 16 * 1024 : 256 * 1024;
            const got = yield* readLoopback(request, max, schema !== observation, false);
            if (typeof got === "number") return Response.empty({ status: got });
            const parsed = schema.safeParse(got.value);
            if (!parsed.success) return Response.empty({ status: 400 });
            const { processId, processStartUtcUnixMs, buildStamp } = parsed.data;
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

            if ("observation" in parsed.data) {
              const value = parsed.data.observation;
              if (
                value.target.fence.incarnationId !== session.process.instanceId ||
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
          });
      return Layer.mergeAll(
        HttpRouter.add(
          ...requireHostMount("POST", "/api/revit/receipts", "Act").address,
          handle(receipt),
        ),
        HttpRouter.add(
          ...requireHostMount("POST", "/api/revit/observations", "Act").address,
          handle(observation),
        ),
        HttpRouter.add(
          ...requireHostMount("POST", "/api/revit/space-memory", "Reading").address,
          spaceMemory,
        ),
      );
    }),
  );
