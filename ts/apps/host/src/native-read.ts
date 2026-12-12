/**
 * HostNativeRead's live admission over `@pe/host-core` `RevitFleet` + `NativeReads`.
 * Generated operation metadata is the only authority: a live `host.ops.catalog`
 * answer never admits an operation, including itself.
 */
import { sameOpenFence, type DocumentActTarget } from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  RevitFleet,
  type FleetDocument,
  type FleetRoster,
  type RevitSessionRef,
} from "@pe/host-core";
import { HostNativeRead, type NativeReadInput } from "@pe/host-internal/native-read";
import type { DoorFailure } from "@pe/host-internal/request-contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { Context, Effect, Layer } from "effect";
import { prepareRead } from "../../../packages/host-internal/src/read-admission.ts";
import { assertExplicitDocumentKey } from "./gateway-catalog.ts";
import { admitNativeCaller, admitted, readRefusal as refusal } from "./native-read-policy.ts";
import { NativeReadRecorder, NativeReads } from "./native-reads.ts";
import { recordRead } from "./read-fences.ts";
import { createReadSchemas, ReadFreshness } from "./request-services.ts";

function matchesSessionSelector(
  session: RevitSessionRef,
  selector: NonNullable<HostSessionScope["session"]>,
): boolean {
  if ("id" in selector) return session.sdkSessionId === selector.id;
  if ("pid" in selector) return session.process.id === selector.pid;
  return (
    session.sdkSessionId === selector.session &&
    session.process.id === selector.processIncarnation.pid &&
    session.process.startUtcUnixMs === selector.processIncarnation.startedAt
  );
}

function resolveFleetScope(
  roster: FleetRoster,
  scope: HostSessionScope,
  needs: "document" | "family-document" | "nothing" | "project-document",
):
  | {
      readonly ok: true;
      readonly session: RevitSessionRef;
      readonly document: FleetDocument | undefined;
    }
  | { readonly ok: false; readonly failure: DoorFailure } {
  const filterSessions = (candidates: ReadonlyArray<RevitSessionRef>) => {
    let filtered = candidates;
    if (scope.bridgeSessionId) {
      filtered = filtered.filter(
        (s) => s.sessionId === scope.bridgeSessionId || s.sdkSessionId === scope.bridgeSessionId,
      );
    }
    if (scope.session) {
      const sel = scope.session;
      filtered = filtered.filter((s) => matchesSessionSelector(s, sel));
    }
    return filtered;
  };

  if (scope.documentKey) {
    const allowedSessions = new Set(filterSessions(roster.sessions).map((s) => s.sessionId));
    const docs = roster.documents.filter(
      (doc) => doc.act.key === scope.documentKey && allowedSessions.has(doc.sessionId),
    );
    if (docs.length === 0) {
      return {
        ok: false,
        failure: refusal("No open Revit document holds this document key", "document-closed", 409),
      };
    }
    if (docs.length > 1) {
      return {
        ok: false,
        failure: refusal(
          "More than one open Revit document holds this document key",
          "ambiguous",
          409,
        ),
      };
    }
    const doc = docs[0]!;
    if (scope.documentFence && !sameOpenFence(doc.act.fence, scope.documentFence)) {
      return {
        ok: false,
        failure: refusal("The document opening changed before read admission", "stale-fence", 409),
      };
    }
    const session = roster.sessions.find((s) => s.sessionId === doc.sessionId);
    if (!session) {
      return {
        ok: false,
        failure: refusal(
          "Connected Revit session for this document is unavailable",
          "no-revit-session",
          503,
        ),
      };
    }
    return { ok: true, session, document: doc };
  }

  const sessions = filterSessions(roster.sessions);
  if (sessions.length === 0) {
    return {
      ok: false,
      failure: refusal(
        "No connected Revit session matches the requested scope",
        "no-revit-session",
        503,
      ),
    };
  }
  if (sessions.length > 1) {
    return {
      ok: false,
      failure: refusal(
        "Multiple Revit sessions match the requested scope; specify a session or document",
        "session-ambiguous",
        409,
      ),
    };
  }
  const session = sessions[0]!;
  if (needs === "nothing") {
    return { ok: true, session, document: undefined };
  }
  const sessionDocs = roster.documents.filter((d) => d.sessionId === session.sessionId);
  const active =
    sessionDocs.find((d) => d.isActive) ?? (sessionDocs.length === 1 ? sessionDocs[0] : undefined);
  if (!active) {
    return {
      ok: false,
      failure: refusal("No open Revit document is active in this session", "document-closed", 409),
    };
  }
  return { ok: true, session, document: active };
}

export const HostNativeReadLive: Layer.Layer<
  HostNativeRead,
  never,
  RevitFleet | ReadFreshness | NativeReads
> = Layer.effect(
  HostNativeRead,
  Effect.gen(function* () {
    const fleet = yield* RevitFleet;
    const freshness = yield* ReadFreshness;
    const reads = yield* NativeReads;
    const readSchemas = createReadSchemas();
    // Admission is per call: a shared flight never lends one caller another's permission.
    const admit = Effect.fn("HostNativeRead.admit")(function* (request: NativeReadInput) {
      const definition = yield* admitNativeCaller(request.key);
      yield* admitted(() =>
        assertExplicitDocumentKey(request.key, definition.needs, request.scope.documentKey),
      );
      const roster = yield* fleet.roster;
      const effectiveScope: HostSessionScope = request.admittedFence
        ? { ...request.scope, documentFence: request.admittedFence }
        : request.scope;
      const resolved = resolveFleetScope(roster, effectiveScope, definition.needs);
      if (!resolved.ok) return yield* resolved.failure;

      const lifetime: DocumentActTarget | undefined = resolved.document?.act;
      const documentKey = lifetime?.key ?? null;
      const schemas = yield* readSchemas(request.key);
      const prepared = yield* prepareRead(
        {
          operationKey: request.key,
          operation: { key: request.key, intent: "Read" },
          processIncarnation: {
            pid: resolved.session.process.id,
            startedAt: resolved.session.process.startUtcUnixMs,
          },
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
      return { prepared, session: resolved.session.sessionId, documentKey };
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
                    recorder === undefined
                      ? (act: DocumentActTarget) => recordRead(identity.caller, act)
                      : recorder,
                  ),
                );
            }),
          ),
        ),
    };
  }),
);
