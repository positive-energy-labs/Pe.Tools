import { requireHostMount } from "./command-registry.ts";
import { readSessionScope, SdkSession } from "./sdk-session.ts";
import { Effect } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { HOST_RPC_BRIDGE_SESSION_HEADER } from "@pe/host-contracts/operation-types";
import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/mcps/product-operations";
import { RevitBridge } from "@pe/host-internal/bridge";
import { BridgeError, NoRevitSession } from "@pe/host-internal/dispatch";
import { HostNativeRead } from "@pe/host-internal/native-read";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { boundOperations } from "./gateway-catalog.ts";
import { refused } from "@pe/host-internal/command-executor";
// A selected bridge names the operations it binds and the generated catalog supplies their rows.
// Without one, the generated catalog keeps the vocabulary discoverable; bridgeCatalogError reports
// availability, never permission to execute.
/** A browser navigation (Accept: text/html) to an API path belongs to the SPA, not the JSON. */
export type SpaFallback = (
  req: HttpServerRequest.HttpServerRequest,
) => Effect.Effect<Response.HttpServerResponse, unknown, never>;
export const isNavigation = (req: HttpServerRequest.HttpServerRequest) =>
  (req.headers.accept ?? "").includes("text/html");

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
      const result = yield* Effect.result(
        Effect.gen(function* () {
          const scope = yield* Effect.try(() => readSessionScope(req.headers));
          // ADR 0029 rule 16 exception: bridge.list preserves the no-attachment metadata fallback.
          // Native content dispatch uses HostNativeRead; this observation never launches an op.
          if (!scope.session && !scope.bridgeSessionId && !scope.documentKey && !sessionParam) {
            const bridge = yield* RevitBridge;
            const connected = (yield* bridge.list).filter((s) => s.connected);
            if (connected.length === 0) {
              const rejection = yield* bridge.lastRegistrationRefusal;
              return yield* Effect.fail(rejection ? refused(rejection) : new NoRevitSession());
            }
            if (connected.length > 1)
              return yield* Effect.fail(
                new BridgeError(
                  "Multiple Revit sessions are attached; specify session to query a live catalog.",
                  409,
                  { notDispatched: true },
                ),
              );
          }
          const selected = { ...scope, bridgeSessionId: sessionHeader ?? sessionParam };
          const session = yield* (yield* SdkSession).resolve(selected);
          const result = yield* (yield* HostNativeRead)
            .read({
              key: "host.ops.catalog",
              input: {},
              scope: { ...selected, bridgeSessionId: session.sessionId },
            })
            .pipe(
              Effect.mapError((error) =>
                "problem" in error && error.problem === "read.response"
                  ? refused(
                      `Revit returned an invalid host.ops.catalog response. Expected host contract ${HOST_CONTRACT_VERSION} and native bound keys. ${error.message}`,
                    )
                  : error,
              ),
            );
          const operations = yield* Effect.try({
            try: () => boundOperations(result.value),
            catch: (error) => refused(error instanceof Error ? error.message : String(error)),
          });
          return { operations, sessionId: session.sessionId };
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
        sdk?: unknown;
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
        body.bridgeCatalogError = String(result.failure.message ?? result.failure);
        if ("evidence" in result.failure) body.sdk = result.failure.evidence?.result;
      }
      return Response.jsonUnsafe(body);
    }),
  );
