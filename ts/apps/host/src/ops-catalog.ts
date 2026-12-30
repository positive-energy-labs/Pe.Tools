import type { RefusalCode } from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { Effect } from "effect";
import type { HttpServerRequest, HttpServerResponse as Response } from "effect/http";

import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { Refused, RevitFleet, RevitRead } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { boundOperations } from "./gateway-catalog.ts";
import { resolveSessionInRoster } from "./session-inventory.ts";

export type SpaFallback = (
  req: HttpServerRequest.HttpServerRequest,
) => Effect.Effect<Response.HttpServerResponse, unknown, never>;
export const isNavigation = (req: HttpServerRequest.HttpServerRequest) =>
  (req.headers.accept ?? "").includes("text/html");

const refused = (message: string, problem: RefusalCode = "domain.refused", status = 409) =>
  new Refused({ next: { kind: "again" }, problem, status, message });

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
      .pipe(Effect.provide(FeedDepsNoopLayer));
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
