import {
  ADMISSION_DOOR_KINDS,
  admitRequest,
  DoorRegistry,
  isAdmissionDoorKind,
  matchAdmissionDoor,
  mountDoorRoute,
  RequestIdentity,
  RunRegistry,
  type AdmissionDoorKind,
  type RequestIdentityValue,
} from "@pe/host-core";
import {
  composeProductRoutes,
  ProductHostPort,
  type HostOffers,
  type ProductRoutesLayer,
} from "@pe/host-internal/product";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { describe, expect, test } from "vite-plus/test";
import { declaredDoorAdmissions } from "../src/command-registry.ts";
import { productRoutes } from "../src/product-executors.generated.ts";
import { effectTest } from "./effect-test.ts";

const makeIdentity = (
  caller: RequestIdentityValue["caller"],
  readOnly: boolean,
): RequestIdentityValue => ({
  requestId: crypto.randomUUID(),
  caller,
  readOnly,
});

const anonymousId = makeIdentity({ kind: "anonymous" }, true);
const readOnlyHumanId = makeIdentity({ kind: "human", via: "local" }, true);
const localOwnerId = makeIdentity({ kind: "human", via: "local" }, false);
const remoteOwnerId = makeIdentity({ kind: "human", via: "tailnet" }, false);
const peaWriterId = makeIdentity({ kind: "pea", context: "t3:t1", thread: "t1" }, false);
const serviceId = makeIdentity({ kind: "service", service: "pe-dev" }, false);

const noopRunRegistry = Layer.succeed(RunRegistry, {
  open: () => Effect.void,
  apply: () => Effect.void,
  assertRunAdmission: () => Effect.void,
});

describe("door-kind admission", () => {
  test("every mounted host route declares a valid AdmissionDoorKind", () => {
    const entries = declaredDoorAdmissions();
    expect(entries.length).toBeGreaterThan(40);
    for (const entry of entries) {
      expect(
        isAdmissionDoorKind(entry.admission),
        `${entry.method} ${entry.path} has invalid admission ${String(entry.admission)}`,
      ).toBe(true);
      expect(ADMISSION_DOOR_KINDS).toContain(entry.admission);
    }
    expect(matchAdmissionDoor(entries, "POST", "/admin/shutdown")).toBe("service");
    expect(matchAdmissionDoor(entries, "POST", "/admin/window")).toBe("service");
    expect(matchAdmissionDoor(entries, "POST", "/host/update")).toBe("owner-local");
    expect(matchAdmissionDoor(entries, "POST", "/host/update/automatic")).toBe("owner-local");
    expect(matchAdmissionDoor(entries, "GET", "/pe/history")).toBe("read");
    expect(matchAdmissionDoor(entries, "POST", "/call")).toBe("read");
    expect(matchAdmissionDoor(entries, "POST", "/pe/pages/launch")).toBe("writer");
    expect(matchAdmissionDoor(entries, "GET", "/host/status")).toBe("public");
    expect(matchAdmissionDoor(entries, "GET", "/takeoffs/observations")).toBe("public");
    expect(matchAdmissionDoor(entries, "POST", "/actions")).toBe("writer");
  });

  test("unknown or undeclared routes default to writer", () => {
    expect(matchAdmissionDoor([], "POST", "/pe/undeclared")).toBe("writer");
    expect(matchAdmissionDoor([], "GET", "/pe/undeclared")).toBe("writer");
    expect(
      matchAdmissionDoor(
        [{ method: "GET", path: "/only-get", admission: "public" }],
        "POST",
        "/only-get",
      ),
    ).toBe("writer");
    expect(
      matchAdmissionDoor(
        [
          {
            method: "GET",
            path: "/bad",
            admission: "unknown-tier" as unknown as AdmissionDoorKind,
          },
        ],
        "GET",
        "/bad",
      ),
    ).toBe("writer");
  });

  effectTest("enforces all five admission tiers and defaults unknown to writer()", () =>
    Effect.gen(function* () {
      const check = (tier: AdmissionDoorKind, id: RequestIdentityValue, hasHistoryPoint = false) =>
        admitRequest(tier, id, hasHistoryPoint).pipe(
          Effect.as("ok" as const),
          Effect.catchTag("Refused", (error) => Effect.succeed(`${error.status}:${error.problem}`)),
        );

      expect(yield* check("public", anonymousId)).toBe("ok");
      expect(yield* check("public", anonymousId, true)).toBe("401:context.missing");
      expect(yield* check("public", serviceId)).toBe("403:grant.context-cannot-hold");

      expect(yield* check("read", anonymousId)).toBe("401:context.missing");
      expect(yield* check("read", readOnlyHumanId)).toBe("ok");
      expect(yield* check("read", serviceId)).toBe("403:grant.context-cannot-hold");

      expect(yield* check("writer", anonymousId)).toBe("401:context.missing");
      expect(yield* check("writer", readOnlyHumanId)).toBe("403:auth.read-only");
      expect(yield* check("writer", localOwnerId)).toBe("ok");
      expect(yield* check("writer", peaWriterId)).toBe("ok");

      expect(yield* check("owner-local", anonymousId)).toBe("401:context.missing");
      expect(yield* check("owner-local", peaWriterId)).toBe("403:human.only");
      expect(yield* check("owner-local", remoteOwnerId)).toBe("403:human.only");
      expect(yield* check("owner-local", readOnlyHumanId)).toBe("403:auth.read-only");
      expect(yield* check("owner-local", localOwnerId)).toBe("ok");

      expect(yield* check("service", anonymousId)).toBe("403:grant.context-cannot-hold");
      expect(yield* check("service", localOwnerId)).toBe("403:grant.context-cannot-hold");
      expect(yield* check("service", serviceId)).toBe("ok");

      expect(yield* check("undeclared" as unknown as AdmissionDoorKind, anonymousId)).toBe(
        "401:context.missing",
      );
      expect(yield* check("undeclared" as unknown as AdmissionDoorKind, readOnlyHumanId)).toBe(
        "403:auth.read-only",
      );
      expect(yield* check("undeclared" as unknown as AdmissionDoorKind, localOwnerId)).toBe("ok");
    }).pipe(Effect.provide(noopRunRegistry)),
  );
});

describe("Effect v4 HttpRouter.use product barrel composition", () => {
  test("composes product routes, enforces declared door-kinds, and defaults unknown routes to writer()", async () => {
    const productA: ProductRoutesLayer = HttpRouter.use((router) =>
      Effect.gen(function* () {
        const host = yield* ProductHostPort;
        yield* host
          .mount(
            "public",
            "GET",
            "/pe/test-a/health",
            HttpServerResponse.jsonUnsafe({ product: "a", ok: true }),
          )
          .pipe(Effect.provideService(HttpRouter.HttpRouter, router));
      }),
    );
    const productB: ProductRoutesLayer = HttpRouter.use((router) =>
      Effect.gen(function* () {
        const host = yield* ProductHostPort;
        yield* host
          .mount(
            "writer",
            "POST",
            "/pe/test-b/apply",
            HttpServerResponse.jsonUnsafe({ product: "b", applied: true }),
          )
          .pipe(Effect.provideService(HttpRouter.HttpRouter, router));
      }),
    );

    const doorMiddleware = HttpRouter.middleware(
      (handler) =>
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          const identity = yield* RequestIdentity;
          const registry = yield* DoorRegistry;
          const pathname = new URL(req.url, "http://127.0.0.1").pathname;
          const tier = registry.resolve(req.method, pathname);
          const admitted = yield* Effect.result(admitRequest(tier, identity, false));
          if (admitted._tag === "Failure") {
            return HttpServerResponse.jsonUnsafe(
              { problem: admitted.failure.problem },
              { status: admitted.failure.status },
            );
          }
          return yield* handler;
        }),
      { global: true },
    );

    const mountedPaths: Array<{ method: string; path: string; admission: AdmissionDoorKind }> = [];
    const productHostLayer = Layer.effect(
      ProductHostPort,
      Effect.gen(function* () {
        const registry = yield* DoorRegistry;
        return ProductHostPort.of({
          offer: {} as HostOffers,
          mount: (admission, method, path, handler) =>
            Effect.flatMap(HttpRouter.HttpRouter, (router) => {
              mountedPaths.push({ method, path, admission });
              return mountDoorRoute(router, admission, method, path, handler).pipe(
                Effect.provideService(DoorRegistry, registry),
              );
            }),
          mountHttp: (route) =>
            Effect.flatMap(HttpRouter.HttpRouter, (router) => {
              mountedPaths.push({
                method: route.method,
                path: route.path,
                admission: route.admission,
              });
              return mountDoorRoute(
                router,
                route.admission,
                route.method,
                route.path as HttpRouter.PathInput,
                HttpServerResponse.jsonUnsafe({ mounted: route.path }),
              ).pipe(Effect.provideService(DoorRegistry, registry));
            }),
        });
      }),
    );

    const composed = composeProductRoutes([
      { routes: productA },
      { routes: productB },
      { routes: productRoutes },
    ]);
    const services = Layer.mergeAll(DoorRegistry.layer(), noopRunRegistry);
    const appLayer = Layer.mergeAll(composed, doorMiddleware).pipe(
      Layer.provide(productHostLayer),
      Layer.provideMerge(services),
    );

    const { handler, dispose } = HttpRouter.toWebHandler(appLayer);
    try {
      const publicRes = await handler(
        new Request("http://127.0.0.1/pe/test-a/health"),
        Context.make(RequestIdentity, anonymousId),
      );
      expect(publicRes.status).toBe(200);
      expect(await publicRes.json()).toEqual({ product: "a", ok: true });

      const roomsHttpRes = await handler(
        new Request("http://127.0.0.1/takeoffs/observations"),
        Context.make(RequestIdentity, anonymousId),
      );
      expect(roomsHttpRes.status).toBe(200);
      expect(await roomsHttpRes.json()).toEqual({ mounted: "/takeoffs/observations" });

      const writerAnonRes = await handler(
        new Request("http://127.0.0.1/pe/test-b/apply", { method: "POST" }),
        Context.make(RequestIdentity, anonymousId),
      );
      expect(writerAnonRes.status).toBe(401);

      const writerReadOnlyRes = await handler(
        new Request("http://127.0.0.1/pe/test-b/apply", { method: "POST" }),
        Context.make(RequestIdentity, readOnlyHumanId),
      );
      expect(writerReadOnlyRes.status).toBe(403);

      const writerOkRes = await handler(
        new Request("http://127.0.0.1/pe/test-b/apply", { method: "POST" }),
        Context.make(RequestIdentity, localOwnerId),
      );
      expect(writerOkRes.status).toBe(200);
      expect(await writerOkRes.json()).toEqual({ product: "b", applied: true });

      const unknownAnonRes = await handler(
        new Request("http://127.0.0.1/pe/unknown-route", { method: "POST" }),
        Context.make(RequestIdentity, anonymousId),
      );
      expect(unknownAnonRes.status).toBe(401);

      const unknownReadOnlyRes = await handler(
        new Request("http://127.0.0.1/pe/unknown-route", { method: "POST" }),
        Context.make(RequestIdentity, readOnlyHumanId),
      );
      expect(unknownReadOnlyRes.status).toBe(403);

      expect(mountedPaths).toEqual(
        expect.arrayContaining([
          { method: "GET", path: "/pe/test-a/health", admission: "public" },
          { method: "POST", path: "/pe/test-b/apply", admission: "writer" },
          { method: "GET", path: "/takeoffs/observations", admission: "public" },
        ]),
      );
    } finally {
      await dispose();
    }
  });
});
