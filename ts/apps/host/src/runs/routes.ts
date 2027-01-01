import {
  admitRequest,
  mountDoorRoute,
  RequestIdentity,
  RunRegistry,
  writer,
  type InProcDoor,
  type RequestIdentityValue,
} from "@pe/host-core";
import { historyHeaders } from "@pe/host-core/selection";
import { sharedPeDb } from "@pe/host-internal/sqlite";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { dirname, join } from "node:path";
import { servedWebStamp } from "../build-stamp.ts";
import { DesktopHostConfig, desktopPeDbPath } from "../desktop-config.ts";
import { refusalJson } from "../http-problems.ts";
import { RevitOperatorClient } from "../local/revit-transport.ts";
import { isNavigation, type SpaFallback } from "../ops-catalog.ts";
import { pageLibrary } from "../pages-route.ts";
import { ReceiptExport } from "../receipt-export.ts";
import { desktopPipe, requestSchema } from "./bridge.ts";
import { makeRunner, runPrincipal, type RunReceipt } from "./runner.ts";
import { sourceSlice } from "./source.ts";

const missing = Response.jsonUnsafe({ error: "Run or source unavailable" }, { status: 404 });
const presentRun = (
  { callerKey, requestHash: _hash, ...clean }: RunReceipt,
  identity: RequestIdentityValue,
) => {
  if (!identity.readOnly || (callerKey && callerKey === runPrincipal(identity))) return clean;
  const {
    result: _r,
    error: _e,
    progress: _p,
    ...safe
  } = clean as RunReceipt & { resultArtifact?: unknown; output?: unknown };
  return (delete safe.resultArtifact, delete safe.output, safe);
};
export const runRoutes = (door: InProcDoor, spa?: SpaFallback) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const config = yield* DesktopHostConfig;
      const operator = yield* RevitOperatorClient;
      const telemetry = Option.getOrUndefined(yield* Effect.serviceOption(ReceiptExport));
      const registry = yield* RunRegistry;
      const installed = config.lane === "installed";
      const root = installed ? dirname(config.executablePath) : config.sourceRoot!;
      const sdk = join(installed ? root : join(root, "ts/apps/host/dist"), "sdk");
      const bridge = {
        operator,
        podlessRuns: config.stateTree().podlessRuns,
        pipe: desktopPipe(operator, config),
        door,
      };
      const onSettled = telemetry
        ? (
            r: Parameters<typeof telemetry.recordRun>[0],
            id: { caller: Parameters<typeof telemetry.recordRun>[1] },
          ) => telemetry.recordRun(r, id.caller)
        : undefined;
      const runner = yield* Effect.acquireRelease(
        Effect.sync(() =>
          makeRunner(sharedPeDb(desktopPeDbPath(config)), sdk, bridge, undefined, onSettled),
        ),
        (service) => Effect.promise(() => service.close()),
      );
      yield* mountDoorRoute(router, "public", "GET", "/pe.d.ts", () =>
        Effect.sync(() =>
          Response.text(pageLibrary("/pages/pe.d.ts", config)!, {
            contentType: "text/plain; charset=utf-8",
          }),
        ),
      );
      yield* mountDoorRoute(router, "read", "GET", "/runs/source", (req) =>
        Effect.tryPromise({
          try: () =>
            sourceSlice(
              new URL(req.url, "http://host").searchParams.get("ref") ?? "",
              root,
              installed
                ? (servedWebStamp?.commit ?? "missing-build-commit")
                : servedWebStamp?.commit,
              installed,
            ),
          catch: () => missing,
        }).pipe(Effect.match({ onFailure: (r) => r, onSuccess: (r) => Response.jsonUnsafe(r) })),
      );
      yield* mountDoorRoute(router, "public", "GET", "/runs", (req) =>
        Effect.gen(function* () {
          if (spa && isNavigation(req)) return yield* spa(req);
          const identity = yield* RequestIdentity;
          const admitted = yield* Effect.result(
            admitRequest("read", identity, historyHeaders(req.headers).point !== null),
          );
          if (admitted._tag === "Failure")
            return Response.jsonUnsafe(...refusalJson("identity", admitted.failure));
          return Response.jsonUnsafe(runner.list().map((row) => presentRun(row, identity)));
        }),
      );
      yield* mountDoorRoute(router, "read", "GET", "/runs/:id", () =>
        Effect.gen(function* () {
          const { id } = yield* HttpRouter.params;
          const identity = yield* RequestIdentity;
          const row = yield* Effect.promise(() => runner.reconcile(id!));
          return row ? Response.jsonUnsafe(presentRun(row, identity)) : missing;
        }),
      );
      yield* mountDoorRoute(router, "writer", "POST", "/runs/:id/cancel", () =>
        Effect.map(HttpRouter.params, ({ id }) =>
          runner.cancel(id!) ? Response.jsonUnsafe({ cancelRequested: true }) : missing,
        ),
      );
      yield* mountDoorRoute(router, "read", "POST", "/runs", (req) =>
        Effect.gen(function* () {
          if (historyHeaders(req.headers).point !== null)
            return Response.jsonUnsafe({ error: "Runs require a live context" }, { status: 403 });
          const identity = yield* RequestIdentity;
          const parsed = requestSchema.safeParse(
            yield* req.json.pipe(Effect.catch(() => Effect.succeed(null))),
          );
          if (!parsed.success)
            return Response.jsonUnsafe({ error: parsed.error.message }, { status: 400 });
          if (parsed.data.source || parsed.data.mode !== "read") {
            const admitted = yield* Effect.result(writer(identity));
            if (admitted._tag === "Failure")
              return Response.jsonUnsafe(...refusalJson("permission", admitted.failure));
          }
          return yield* Effect.tryPromise({
            try: async (signal) => {
              const { runId, result } = runner.start(parsed.data, identity);
              const stop = () => runner.cancel(runId);
              signal.addEventListener("abort", stop, { once: true });
              const unsubscribe = registry.onStop?.(identity.caller, stop);
              try {
                return await result;
              } finally {
                signal.removeEventListener("abort", stop);
                unsubscribe?.();
              }
            },
            catch: (err) =>
              err && typeof err === "object" && "status" in err && err.status === 409
                ? Response.jsonUnsafe({ error: "Run id conflict" }, { status: 409 })
                : Response.jsonUnsafe({ error: "Run unavailable" }, { status: 503 }),
          }).pipe(
            Effect.match({
              onFailure: (r) => r,
              onSuccess: (r) => Response.jsonUnsafe(presentRun(r, identity)),
            }),
          );
        }),
      );
    }),
  );
