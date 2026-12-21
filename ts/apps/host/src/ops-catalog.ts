import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import { Effect } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { HOST_CONTRACT_VERSION } from "./build-stamp.ts";

import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { Refused, RevitFleet, RevitRead } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { requireHostMount } from "./command-registry.ts";
import { boundOperations } from "./gateway-catalog.ts";
import { resolveSessionInRoster, readSessionScope } from "./session-inventory.ts";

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

/** The merged public catalog: public native rows less host-local keys, then every host-local row. */
export const operationRows = (native: ReturnType<typeof boundOperations>["operations"]) => [
  ...native.filter((op) => !op.internal && !isTsOnlyOperationKey(op.key)),
  ...tsOnlyOperationCatalog,
];

const unavailableCatalog = (error: Refused) => ({
  operations: operationRows(hostOpCatalog),
  bridgeCatalogError: error.message,
});

export const readOpsCatalog = Effect.fn("OpsCatalog.read")(
  function* (scope: HostSessionScope) {
    const { sessionId } = yield* resolveSessionInRoster(
      yield* (yield* RevitFleet).roster,
      scope,
    ).pipe(
      Effect.mapError((error) =>
        refused(
          scope.bridgeSessionId && error.problem === "no-revit-session"
            ? "The exact bridge attachment is no longer available"
            : error.message,
          error.problem,
          error.status,
        ),
      ),
    );
    const answer = yield* (yield* RevitRead)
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
    const bound = yield* Effect.try({
      try: () => boundOperations(answer.body),
      catch: (error) => refused(error instanceof Error ? error.message : String(error)),
    });
    return {
      operations: operationRows(bound.operations),
      bridgeSessionId: sessionId,
      nativeBoundKeys: bound.keys,
    };
  },
  Effect.catch((error) => Effect.succeed(unavailableCatalog(error))),
);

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
      const catalog = yield* Effect.try({
        try: () => readSessionScope(req.headers),
        catch: (error) =>
          refused(error instanceof Error ? error.message : String(error), "invalid.scope", 400),
      }).pipe(
        Effect.flatMap((scope) =>
          readOpsCatalog({
            ...scope,
            bridgeSessionId: sessionHeader ?? sessionParam ?? scope.bridgeSessionId,
          }),
        ),
        Effect.catch((error) => Effect.succeed(unavailableCatalog(error))),
      );
      return Response.jsonUnsafe(catalog);
    }),
  );
