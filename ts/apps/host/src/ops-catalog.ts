import { Effect } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { HOST_RPC_BRIDGE_SESSION_HEADER } from "@pe/host-contracts/operation-types";
import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { Refused, RevitFleet, RevitRead } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { matchRosterDocument } from "@pe/host-internal/target-homes";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { requireHostMount } from "./command-registry.ts";
import { boundOperations } from "./gateway-catalog.ts";
import { readSessionScope } from "./session-inventory.ts";

// A selected bridge names the operations it binds and the generated catalog supplies their rows.
// Without one, the generated catalog keeps the vocabulary discoverable; bridgeCatalogError reports
// availability, never permission to execute.
/** A browser navigation (Accept: text/html) to an API path belongs to the SPA, not the JSON. */
export type SpaFallback = (
  req: HttpServerRequest.HttpServerRequest,
) => Effect.Effect<Response.HttpServerResponse, unknown, never>;
export const isNavigation = (req: HttpServerRequest.HttpServerRequest) =>
  (req.headers.accept ?? "").includes("text/html");

const refused = (message: string, problem = "domain.refused", status = 409) =>
  new Refused({ problem, status, message });

export const opsCatalogRoute = (spa: SpaFallback) =>
  HttpRouter.add(...requireHostMount("GET", "/ops", "Reading").address, (req) =>
    Effect.gen(function* () {
      if (isNavigation(req)) return yield* spa(req);
      const sessionParam =
        new URL(req.url, "http://localhost").searchParams.get("session") ?? undefined;
      const sessionHeader = req.headers[HOST_RPC_BRIDGE_SESSION_HEADER]?.trim() || undefined;
      if (sessionParam && sessionHeader && sessionParam !== sessionHeader)
        return Response.jsonUnsafe(
          { error: "Conflicting bridge session selectors in header and query." },
          { status: 400 },
        );
      const fleet = yield* RevitFleet;
      const revitRead = yield* RevitRead;
      const result = yield* Effect.result(
        Effect.gen(function* () {
          const scope = yield* Effect.try({
            try: () => readSessionScope(req.headers),
            catch: (error) =>
              refused(error instanceof Error ? error.message : String(error), "invalid.scope", 400),
          });
          // A live catalog names its session; without one the static catalog answers, with
          // `bridgeCatalogError` saying why. The host never picks the sole attached Revit.
          const bridgeSessionId = sessionHeader ?? sessionParam ?? scope.bridgeSessionId;
          if (!bridgeSessionId && !scope.documentKey && !scope.session) {
            return yield* refused(
              "session-required: name the Revit session (bridge session id, SDK session, or document key); the host never picks one for you",
              "session-required",
              409,
            );
          }
          const roster = yield* fleet.roster;
          let candidates = roster.sessions;
          if (bridgeSessionId) {
            candidates = candidates.filter(
              (s) => s.sessionId === bridgeSessionId || s.sdkSessionId === bridgeSessionId,
            );
          }
          if (scope.session) {
            const sdk = scope.session;
            candidates = candidates.filter((s) =>
              "id" in sdk
                ? sdk.id === s.sdkSessionId
                : "pid" in sdk
                  ? sdk.pid === s.process.id
                  : sdk.session === s.sdkSessionId &&
                    sdk.processIncarnation.pid === s.process.id &&
                    sdk.processIncarnation.startedAt === s.process.startUtcUnixMs,
            );
          }
          let sessionId: string | undefined;
          if (scope.documentKey) {
            const key = documentKeySchema.safeParse(scope.documentKey).data;
            if (!key) return yield* refused("Invalid document key.", "invalid.scope", 400);
            const allowed = new Set(candidates.map((s) => s.sessionId));
            const doc = matchRosterDocument(
              roster.documents.filter((d) => allowed.has(d.sessionId)),
              key,
              scope.documentFence,
            );
            if (!doc) return yield* refused("No connected Revit session holds this document.");
            sessionId = doc.sessionId;
          } else {
            if (candidates.length === 0)
              return yield* refused(
                bridgeSessionId
                  ? "The exact bridge attachment is no longer available"
                  : "No connected Revit session matches the requested selector.",
                "no-revit-session",
                503,
              );
            if (candidates.length > 1)
              return yield* refused(
                "Session selector matches more than one Revit session.",
                "session-ambiguous",
                409,
              );
            sessionId = candidates[0]!.sessionId;
          }

          const answer = yield* revitRead
            .native("host.ops.catalog", {
              via: null,
              request: {},
              target: { kind: "session", session: sessionId },
            })
            .pipe(
              Effect.provide(FeedDepsNoopLayer),
              Effect.mapError((error) =>
                error.problem === "read.response"
                  ? refused(
                      `Revit returned an invalid host.ops.catalog response. Expected host contract ${HOST_CONTRACT_VERSION} and native bound keys. ${error.message}`,
                    )
                  : error,
              ),
            );
          const operations = yield* Effect.try({
            try: () => boundOperations(answer.body),
            catch: (error) => refused(error instanceof Error ? error.message : String(error)),
          });
          return { operations, sessionId };
        }),
      );
      // A host-local op is canonical; its bridge namesake (pod.member.compose) is listed once.
      const nativeOps = result._tag === "Success" ? result.success.operations : hostOpCatalog;
      const bridgeOps = nativeOps.filter((op) => !isTsOnlyOperationKey(op.key));
      const body: {
        operations: unknown[];
        bridgeSessionId?: string;
        nativeBoundKeys?: string[];
        bridgeCatalogError?: string;
      } = {
        operations: [...bridgeOps, ...tsOnlyOperationCatalog],
        ...(result._tag === "Success"
          ? {
              bridgeSessionId: result.success.sessionId,
              nativeBoundKeys: result.success.operations.map((op) => op.key),
            }
          : {}),
      };
      if (result._tag === "Failure") {
        body.bridgeCatalogError = result.failure.message;
      }
      return Response.jsonUnsafe(body);
    }),
  );
