import { NativeReadRecorder } from "@pe/host-internal/dispatch";
import { recordRead } from "./read-fences.ts";
/**
 * HostNativeRead's live admission, lifted from call-route's `/pe/reads/resolve` and
 * `prepareNativeRead`. Generated operation metadata is the only authority: a live `host.ops.catalog`
 * answer never admits an operation, including itself.
 */
import { Context, Effect, Layer } from "effect";
import { HostNativeRead, type NativeReadInput } from "@pe/host-internal/native-read";
import { prepareRead } from "../../../packages/host-internal/src/read-admission.ts";
import { assertExplicitDocumentKey, gatewayTarget } from "./gateway-catalog.ts";
import { admitNativeCaller, admitted, readRefusal as refusal } from "./native-read-policy.ts";
import { NativeReads } from "./native-reads.ts";
import { ReadFreshness, createReadSchemas } from "./request-services.ts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { SdkSession } from "./sdk-session.ts";

export const HostNativeReadLive = Layer.effect(
  HostNativeRead,
  Effect.gen(function* () {
    const sessions = yield* SdkSession;
    const freshness = yield* ReadFreshness;
    const reads = yield* NativeReads;
    const readSchemas = createReadSchemas();
    // Admission is per call: a shared flight never lends one caller another's permission.
    const admit = Effect.fn("HostNativeRead.admit")(function* (request: NativeReadInput) {
      const definition = yield* admitNativeCaller(request.key);
      yield* admitted(() =>
        assertExplicitDocumentKey(request.key, definition.needs, request.scope.documentKey),
      );
      const session = yield* sessions.resolve(
        request.admittedFence
          ? { ...request.scope, documentFence: request.admittedFence }
          : request.scope,
      );
      const target = yield* admitted(() =>
        gatewayTarget(request.key, definition.needs, session, session.document?.key),
      );
      // gatewayTarget answers a document only as the key with its full fence.
      const lifetime =
        target.kind === "document" && "fence" in target
          ? { key: target.key, fence: target.fence }
          : undefined;
      const documentKey = lifetime?.key ?? null;
      const schemas = yield* readSchemas(request.key);
      const prepared = yield* prepareRead(
        {
          operationKey: request.key,
          operation: { key: request.key, intent: "Read" },
          processIncarnation: { pid: session.processId, startedAt: session.processStartUtcUnixMs },
          openDocumentLifetime: lifetime ?? { kind: "session-only" },
          freshnessGeneration: freshness.current(),
          representation:
            typeof request.input === "object" &&
            request.input !== null &&
            "contextRepresentation" in request.input &&
            request.input.contextRepresentation !== undefined &&
            request.input.contextRepresentation !== "overview"
              ? "detail"
              : "overview",
          responseSchemaVersion: schemas.version,
        },
        request.input,
        schemas.request,
        schemas.response,
      ).pipe(
        Effect.mapError(() =>
          refusal("Native input violates its operation Schema", "read.input", 400),
        ),
      );
      return { prepared, session: session.sessionId, documentKey };
    });
    return {
      resolve: (request) =>
        admit(request).pipe(
          Effect.map(({ prepared }) => {
            const { operation: _, responseSchemaVersion: __, ...descriptor } = prepared.descriptor;
            return descriptor;
          }),
        ),
      read: (request) =>
        admit(request).pipe(
          Effect.flatMap(({ prepared, session, documentKey }) =>
            Effect.gen(function* () {
              const identity = yield* RequestIdentity;
              const recorder = Context.getOrUndefined(yield* Effect.context(), NativeReadRecorder);
              return yield* reads
                .join(
                  prepared,
                  session,
                  documentKey,
                  identity,
                  request.waitForRetirement,
                  request.demand,
                  request.label,
                  request.scope.bridgeSessionId,
                )
                .pipe(
                  Effect.provideService(
                    NativeReadRecorder,
                    recorder === undefined ? (act) => recordRead(identity.caller, act) : recorder,
                  ),
                );
            }),
          ),
        ),
    };
  }),
);
