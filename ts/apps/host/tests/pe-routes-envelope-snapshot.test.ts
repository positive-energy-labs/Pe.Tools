import { describe, expect, test } from "vite-plus/test";
import { Context, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { memoryLanding } from "@pe/runtime";
import { StateUnavailable } from "@pe/host-contracts/kinds";
import { NoRevitSession } from "@pe/host-internal/bridge";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type { RequestIdentity as RequestIdentityKey } from "@pe/host-internal/request-contracts";
import { admittedRequestIdentity, RequestIdentity } from "@pe/host-internal/request-identity";
import {
  addCapabilityIconRoutes,
  addPeHttpRoutes,
  createPeRoutes,
  peApiErrorsLayer,
  peCoreRoutes,
  peOwnerHandler,
  type PeInvocationFactory,
  type PeMatchedRoute,
  type PeRoutesOptions,
} from "../src/pe-routes.ts";
import { createShellState } from "../src/shell-state.ts";
import { httpProblems } from "../src/http-problems.ts";
import { PackageDiscoveryExceeded } from "../src/pod-capture.ts";
import { routeViewRoutes, type Caller } from "@pe/host-contracts/agent";
import { actAs, human as HUMAN, pea } from "./callers.ts";
import { readRequestIdentity, requestIdentityLayer } from "../src/request-identity.ts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { placesKind } from "../src/places.ts";
import { mcpRoute } from "../src/mcp-route.ts";
import { testInputContext } from "./effect-test.ts";

const PEA = pea("thread-1");
const VIEW_ROUTE = routeViewRoutes[0]!;
const CONTRIB_KEY = "skill:@acme/skills/demo";
const SHA_64 = "a".repeat(64);
const SHA_64_B = "b".repeat(64);

function makeStore() {
  return {
    ...memoryLanding(),
    getState: async () => null,
    moveState: async () => false,
    setState: async () => {},
  };
}

function makeTestApp(
  options: Partial<PeRoutesOptions> = {},
  extra: {
    inputs?: ReturnType<typeof testInputContext>;
    withErrorsLayer?: boolean;
    withIcons?: boolean;
    withMcp?: boolean;
    caller?: Caller;
    customHandlers?: Record<
      string,
      (request: Request, context: Context.Context<RequestIdentityKey>) => Promise<Response>
    >;
  } = {},
) {
  const routes = createPeRoutes({
    registrations: [],
    store: makeStore(),
    ...options,
  });
  const baseLayer = HttpRouter.use((router) => {
    const pe = peOwnerHandler(routes);
    return addPeHttpRoutes(router, { pe, ...extra.customHandlers }, extra.inputs);
  }).pipe(Layer.provide(httpProblems));

  const withIconsLayer = extra.withIcons
    ? Layer.merge(
        baseLayer,
        HttpRouter.use((router) => addCapabilityIconRoutes(router, routes)),
      )
    : baseLayer;
  const withMcpLayer = extra.withMcp
    ? Layer.merge(
        withIconsLayer,
        mcpRoute(() => "http://127.0.0.1:5180"),
      )
    : withIconsLayer;
  const layer =
    extra.withErrorsLayer !== false
      ? withMcpLayer.pipe(Layer.provide(peApiErrorsLayer))
      : withMcpLayer;

  const web = HttpRouter.toWebHandler(layer);
  const caller = extra.caller ?? HUMAN;
  const ctx = Context.make(RequestIdentity, admittedRequestIdentity(caller, {}));
  return {
    routes,
    send: async (input: string, init?: RequestInit) =>
      actAs(caller, () => web.handler(new Request(`http://127.0.0.1:5180${input}`, init), ctx)),
    dispose: () => web.dispose(),
  };
}

async function snap(response: Response) {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    refusalHeader: response.headers.get("x-pe-refusal"),
    sourceHeader: response.headers.get("x-pe-source"),
    body,
  };
}

describe("pe-routes /pe/* refusal & error envelope contract snapshot", () => {
  test("400 validation errors across /pe/* routes", async () => {
    const app = makeTestApp({
      capabilityCatalog: {
        read: async () => {
          throw new Error("should not reach");
        },
        search: async () => {
          throw new Error("should not reach");
        },
      },
      turnElementNames: async () => ({ elements: [] }) as never,
    });
    try {
      // Malformed JSON body
      const badJson = await snap(
        await app.send("/pe/reading", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        }),
      );
      expect(badJson).toEqual({
        status: 400,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: { error: { code: "route.input", message: "Expected a JSON body" } },
      });

      // Schema validation failure on PUT /pe/places
      const badPlaces = await snap(
        await app.send("/pe/places", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "nope" }),
        }),
      );
      expect(badPlaces.status).toBe(400);
      expect(badPlaces.body).toMatchObject({
        error: { code: "route.input", details: expect.any(Array) },
      });

      // Invalid scene id
      const badScene = await snap(await app.send("/pe/space/scenes/not-a-sha/artifact"));
      expect(badScene).toEqual({
        status: 400,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "Invalid scene id",
            details: { error: "Invalid scene id" },
          },
        },
      });

      // Invalid contribution key
      const badContrib = await snap(await app.send("/pe/contributions?key=invalid"));
      expect(badContrib).toEqual({
        status: 400,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "Expected a canonical contribution key",
            details: { error: "Expected a canonical contribution key" },
          },
        },
      });

      // Invalid work key (?open=1)
      const badWorkKey = await snap(await app.send("/pe/route-state/test?open=1"));
      expect(badWorkKey).toEqual({
        status: 400,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "Provide exactly one of ?target=<document key> or ?file=<home>/<path>",
            details: {
              error: "Provide exactly one of ?target=<document key> or ?file=<home>/<path>",
            },
          },
        },
      });

      // Invalid catalog filters
      const badCatalog = await snap(await app.send("/pe/capabilities?kind=bogus"));
      expect(badCatalog.status).toBe(400);
      expect(badCatalog.body).toMatchObject({
        error: { code: "route.input", message: "Invalid catalog filters" },
      });

      // Invalid reading request (valid object, fails resourceReadingSchema)
      const badReading = await snap(
        await app.send("/pe/reading", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "not-a-reading" }),
        }),
      );
      expect(badReading).toEqual({
        status: 400,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "Invalid reading request",
            details: { ok: false, error: "Invalid reading request" },
          },
        },
      });

      // Invalid agent feedback
      const badAgentFb = await snap(
        await app.send("/pe/agent-feedback", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ surface: "" }),
        }),
      );
      expect(badAgentFb.status).toBe(400);
      expect(badAgentFb.body).toMatchObject({ error: { code: "route.input" } });

      // Invalid route-view open (missing thread)
      const badViewGet = await snap(await app.send(`/pe/route-view/${VIEW_ROUTE}`));
      expect(badViewGet).toEqual({
        status: 400,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "thread required",
            details: { error: "thread required" },
          },
        },
      });
    } finally {
      await app.dispose();
    }
  });

  test("401/403 auth & role refusals (requestIdentityLayer + route caller checks)", async () => {
    // 1. Pea caller hitting human-only feedback & cross-thread view routes
    const peaApp = makeTestApp({}, { caller: PEA });
    try {
      const fb = await snap(
        await peaApp.send("/pe/feedback", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            comment: "hi",
            url: "http://localhost/",
            selector: null,
            component: null,
            components: [],
            html: "",
            rect: { x: 0, y: 0, width: 1, height: 1 },
            viewport: { width: 100, height: 100, dpr: 1 },
            picture: null,
            picture_error: null,
          }),
        }),
      );
      expect(fb).toEqual({
        status: 403,
        contentType: "application/json",
        refusalHeader: "human.only",
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "human.only: Feedback and browser diagnostics require a human caller.",
            details: {
              error: "human.only: Feedback and browser diagnostics require a human caller.",
            },
          },
        },
      });

      const crossView = await snap(
        await peaApp.send(`/pe/route-view/${VIEW_ROUTE}?thread=other-thread`),
      );
      expect(crossView).toEqual({
        status: 403,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "A Pea context may only read a view for its own conversation",
            details: { error: "A Pea context may only read a view for its own conversation" },
          },
        },
      });
    } finally {
      await peaApp.dispose();
    }

    // 2. RequestIdentity middleware (401/403 outside route handler, normalized by peApiErrorsLayer)
    const routes = createPeRoutes({ registrations: [], store: makeStore() });
    const secured = peCoreRoutes(routes, async () => ({})).pipe(
      Layer.provide(
        requestIdentityLayer({
          port: () => 5180,
          frontendOrigin: Effect.succeed(undefined),
        }),
      ),
      Layer.provide(peApiErrorsLayer),
    );
    const web = HttpRouter.toWebHandler(secured);
    try {
      // Cross-origin mutating request without auth -> 403 normalized into peErrorSchema
      const crossOrigin = await snap(
        await web.handler(
          new Request("http://127.0.0.1:5180/pe/places", {
            method: "PUT",
            headers: {
              origin: "http://evil.example",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              kind: "close-place",
              reads: {},
              id: "00000000-0000-4000-8000-000000000001",
            }),
          }),
        ),
      );
      expect(crossOrigin.status).toBe(403);
      expect(crossOrigin.body).toMatchObject({
        error: { code: expect.any(String), message: expect.any(String) },
      });
    } finally {
      await web.dispose();
    }
  });

  test("404 unknown route, missing scene artifact, unknown work route, and icon paths", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const app = makeTestApp(
      {
        revitCommandIcon: (hash) => (hash === SHA_64 ? pngBytes : null),
      },
      { withIcons: true },
    );
    try {
      // Unknown route
      const unknown = await app.send("/pe/does-not-exist");
      expect(unknown.status).toBe(404);

      // Missing scene artifact
      const missingScene = await snap(await app.send(`/pe/space/scenes/${SHA_64}/artifact`));
      expect(missingScene).toEqual({
        status: 404,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "Scene artifact unavailable; capture it again from its document",
            details: {
              error: "Scene artifact unavailable; capture it again from its document",
            },
          },
        },
      });

      // Unknown work route
      const unknownWork = await snap(await app.send("/pe/route-state/nonexistent?target=x"));
      expect(unknownWork).toEqual({
        status: 404,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "unknown route 'nonexistent'",
            details: { error: "unknown route 'nonexistent'" },
          },
        },
      });

      // Icon paths: hit + miss + malformed
      const hitIcon = await app.send(`/pe/revit-command-icons/${SHA_64}.png`);
      expect(hitIcon.status).toBe(200);
      expect(hitIcon.headers.get("content-type")).toBe("image/png");
      expect(hitIcon.headers.get("cache-control")).toBe("private, no-cache");
      expect(hitIcon.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await hitIcon.arrayBuffer())).toEqual(pngBytes);

      const missIcon = await app.send(`/pe/revit-command-icons/${SHA_64_B}.png`);
      expect(missIcon.status).toBe(404);
      expect(await missIcon.text()).toBe("");

      const missPodIcon = await app.send("/pe/pod-icons/missing.png");
      expect(missPodIcon.status).toBe(404);
      expect(await missPodIcon.text()).toBe("");
    } finally {
      await app.dispose();
    }
  });

  test("409 conflict / history / recording / view unavailable / DoorFailure, and 412 precondition", async () => {
    // History point header refusal
    const app = makeTestApp({
      contributionRead: (key) => {
        if (key === "skill:@acme/skills/no-session") {
          throw new NoRevitSession({
            message: "No Revit session connected",
            status: 409,
            problem: "revit.no-session",
          });
        }
        if (key === "skill:@acme/skills/stale-sha") {
          throw new InvalidRead({
            message: "Document changed since read",
            status: 412,
            problem: "precondition.stale-sha",
          });
        }
        return undefined;
      },
      turnElementNames: async () => {
        throw new Error("no turn recorded");
      },
    });
    try {
      const historyRefused = await snap(
        await app.send("/pe/places", {
          headers: { "x-pe-history-point": "point-1" },
        }),
      );
      expect(historyRefused.status).toBe(409);
      expect(historyRefused.body).toEqual({
        error: {
          code: "InvalidRequest",
          message: "needs live Revit",
          details: {
            kind: "InvalidRequest",
            message: "needs live Revit",
            problem: "history.read-only",
            status: 409,
          },
        },
      });

      // Missing contribution -> 409
      const missingContrib = await snap(
        await app.send(`/pe/contributions?key=${encodeURIComponent(CONTRIB_KEY)}`),
      );
      expect(missingContrib).toEqual({
        status: 409,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "Admitted contribution revision unavailable; rediscover before reading.",
            details: {
              error: "Admitted contribution revision unavailable; rediscover before reading.",
            },
          },
        },
      });

      // View unavailable -> 409
      const noView = await snap(await app.send(`/pe/route-view/${VIEW_ROUTE}?thread=t1`));
      expect(noView).toEqual({
        status: 409,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "view unavailable",
            details: { ok: false, error: "view unavailable", instances: [] },
          },
        },
      });

      // DoorFailure 409 NoRevitSession
      const noSession = await snap(
        await app.send(
          `/pe/contributions?key=${encodeURIComponent("skill:@acme/skills/no-session")}`,
        ),
      );
      expect(noSession.status).toBe(409);
      expect(noSession.body).toMatchObject({
        error: {
          code: "NoRevitSession",
          message: "No Revit session connected",
          details: {
            kind: "NoRevitSession",
            problem: "revit.no-session",
            status: 409,
          },
        },
      });

      // DoorFailure 412 stale SHA / precondition
      const staleSha = await snap(
        await app.send(
          `/pe/contributions?key=${encodeURIComponent("skill:@acme/skills/stale-sha")}`,
        ),
      );
      expect(staleSha.status).toBe(412);
      expect(staleSha.body).toEqual({
        error: {
          code: "InvalidRequest",
          message: "Document changed since read",
          details: {
            kind: "InvalidRequest",
            message: "Document changed since read",
            problem: "precondition.stale-sha",
            status: 412,
          },
        },
      });
    } finally {
      await app.dispose();
    }
  });

  test("500 / 502 / 503 unavailable & failure envelopes", async () => {
    const shell = createShellState({
      incarnation: 1,
      initial: { places: { places: [] }, lineage: {}, seen: {} },
      load: () => {
        throw new StateUnavailable(placesKind.in(stateTree("/tmp")).path, new Error("disk locked"));
      },
      persist: () => {},
    });
    const app = makeTestApp({
      contributionRead: (key) => {
        if (key === "skill:@acme/skills/boom") throw new Error("unexpected boom");
        throw new PackageDiscoveryExceeded("too many files", "999");
      },
    });
    const catalogFailApp = makeTestApp({
      capabilityCatalog: {
        read: async () => {
          throw new Error("bridge down");
        },
        search: async () => {
          throw new Error("bridge down");
        },
      },
    });
    const unavailableShellApp = makeTestApp({ shell });
    try {
      // 503 without shell
      const noShell = await snap(await app.send("/pe/places"));
      expect(noShell).toEqual({
        status: 503,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "Shell state unavailable",
            details: { error: "Shell state unavailable" },
          },
        },
      });

      // 503 without capabilityCatalog
      const noCatalog = await snap(await app.send("/pe/capabilities"));
      expect(noCatalog).toEqual({
        status: 503,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "no capability catalog",
            details: { error: "no capability catalog" },
          },
        },
      });

      // 503 PackageDiscoveryExceeded
      const discoveryExceeded = await snap(
        await app.send(`/pe/contributions?key=${encodeURIComponent(CONTRIB_KEY)}`),
      );
      expect(discoveryExceeded.status).toBe(503);
      expect(discoveryExceeded.body).toMatchObject({
        error: {
          code: "pod.discovery.exceeded",
          message:
            "Pod discovery could not complete listing too many files: 999. Try again when the folder is available.",
        },
      });

      // 500 unexpected thrown error
      const boom = await snap(
        await app.send(`/pe/contributions?key=${encodeURIComponent("skill:@acme/skills/boom")}`),
      );
      expect(boom).toEqual({
        status: 500,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.failed",
            message: "unexpected boom",
          },
        },
      });

      // 502 capability catalog failure
      const catalogErr = await snap(await catalogFailApp.send("/pe/capabilities"));
      expect(catalogErr).toEqual({
        status: 502,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "bridge down",
            details: { error: "bridge down" },
          },
        },
      });

      // 503 StateUnavailable on PUT /pe/places
      const lockedPlaces = await snap(
        await unavailableShellApp.send("/pe/places", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "close-place",
            reads: {},
            id: "00000000-0000-4000-8000-000000000001",
          }),
        }),
      );
      expect(lockedPlaces).toEqual({
        status: 503,
        contentType: "application/json",
        refusalHeader: null,
        sourceHeader: null,
        body: {
          error: {
            code: "route.refused",
            message: "Could not read your saved tabs. Trying again.",
            details: { error: "Could not read your saved tabs. Trying again." },
          },
        },
      });
    } finally {
      await app.dispose();
      await catalogFailApp.dispose();
      await unavailableShellApp.dispose();
    }
  });

  test("recorded reads (recordedPeRoutes), Aperture gateway, and /pe/mcp", async () => {
    // 1. Recorded reads
    const recordingInputs = {
      ...testInputContext(),
      lane: { kind: "recording" as const, recordingStore: {} as never, at: null },
      source: { kind: "recording" as const, id: "rec-1", at: null },
    } as unknown as ReturnType<typeof testInputContext>;
    const recApp = makeTestApp({}, { inputs: recordingInputs });
    try {
      const features = await snap(await recApp.send("/pe/features"));
      expect(features.status).toBe(200);
      expect(features.sourceHeader).toBe(JSON.stringify(recordingInputs.source));

      const nonRecordedGet = await snap(await recApp.send("/pe/places"));
      expect(nonRecordedGet.status).toBe(409);
      expect(nonRecordedGet.body).toEqual({
        error: {
          code: "InvalidRequest",
          message: "Recording does not cover this route owner",
          details: {
            kind: "InvalidRequest",
            message: "Recording does not cover this route owner",
            problem: "recording.coverage",
            status: 409,
          },
        },
      });
    } finally {
      await recApp.dispose();
    }

    // 2. Aperture gateway validation refusal
    const app = makeTestApp({}, { withMcp: true });
    try {
      const badAperture = await snap(
        await app.send("/pe/aperture", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "not-a-valid-url" }),
        }),
      );
      expect(badAperture.status).toBe(400);
      expect(badAperture.body).toMatchObject({
        error: { code: expect.any(String), message: expect.any(String) },
      });

      // 3. /pe/mcp mounted alongside peApiErrorsLayer
      const mcpGet = await app.send("/pe/mcp", { method: "GET" });
      expect(mcpGet.status).toBe(403);
    } finally {
      await app.dispose();
    }
  });

  test("single-decode route params preserve percent-encoded literals (%25b and %2541)", async () => {
    const seenCallers: string[] = [];
    const app = makeTestApp({
      noticesPresence: (caller: string) => {
        seenCallers.push(caller);
      },
    });
    try {
      const init = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ thread: null, visible: true, focused: true }),
      };
      const pctB = await app.send("/pe/notices/presence/a%25b", init);
      expect(pctB.status).toBe(200);
      const pct41 = await app.send("/pe/notices/presence/a%2541", init);
      expect(pct41.status).toBe(200);
      expect(seenCallers).toEqual(["a%b", "a%41"]);
    } finally {
      await app.dispose();
    }
  });

  test("router threads single-matched route into invocation and rejects malformed percent-encoding cleanly (P15)", async () => {
    const seen: PeMatchedRoute[] = [];
    const routes = createPeRoutes({
      registrations: [],
      store: makeStore(),
      observeHostResource: (_req, publish) => {
        publish({ kind: "snapshot", key: "machine", value: { ok: true } });
        return () => {};
      },
      readGraph: async () => ({
        key: "k",
        generation: 1,
        version: 1,
        value: null,
        state: "superseded",
      }),
    });
    const invocation: PeInvocationFactory = async (_ctx, _req, _fallback, matched) => {
      seen.push(matched);
      return {};
    };
    const ctx = Context.make(RequestIdentity, admittedRequestIdentity(HUMAN, {}));
    const layer = HttpRouter.use((router) =>
      addPeHttpRoutes(router, { pe: peOwnerHandler(routes, invocation) }),
    ).pipe(Layer.provide(httpProblems), Layer.provide(peApiErrorsLayer));
    const web = HttpRouter.toWebHandler(layer);
    const send = (input: string, init?: RequestInit) =>
      actAs(HUMAN, () => web.handler(new Request(`http://127.0.0.1:5180${input}`, init), ctx));

    const identity = requestIdentityLayer({
      port: () => 5180,
      frontendOrigin: Effect.succeed(undefined),
    });
    const identityLayer = HttpRouter.use((router) =>
      addPeHttpRoutes(router, { pe: peOwnerHandler(routes, invocation) }),
    ).pipe(Layer.provide(httpProblems), Layer.provide(identity), Layer.provide(peApiErrorsLayer));
    const identityWeb = HttpRouter.toWebHandler(identityLayer);
    try {
      // 1. work.get receives single-decoded params and pre-parsed input via router match
      const workRes = await send("/pe/route-state/a%25b?target=w1");
      expect(workRes.status).toBe(404);
      expect(seen.at(-1)).toMatchObject({
        id: "work.get",
        params: { route: "a%b" },
        input: { params: { route: "a%b" }, query: { target: "w1" }, body: undefined },
      });
      expect(seen.at(-1)?.route.path).toBe("/pe/route-state/:route");

      // 2. reading.get receives matched route metadata and pre-parsed body
      const readingRes = await send("/pe/reading", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "machine" }),
      });
      expect(readingRes.status).toBe(200);
      expect(seen.at(-1)).toMatchObject({
        id: "reading.get",
        params: {},
        input: { params: {}, query: {}, body: { kind: "machine" } },
      });

      // 3. graph route (reads.value) receives matched route metadata and pre-parsed body
      const graphBody = {
        read: "families",
        args: {},
        subscription: "s1",
        generation: 1,
      };
      const graphRes = await send("/pe/reads/value", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(graphBody),
      });
      expect(graphRes.status).toBe(200);
      expect(seen.at(-1)).toMatchObject({
        id: "reads.value",
        params: {},
        input: { params: {}, query: {}, body: graphBody },
      });

      // 4. Malformed percent-encoding fails cleanly with HTTP 400 and never reaches invocation
      const seenBeforeMalformed = seen.length;
      const badRouter = await snap(await send("/pe/route-state/%E0%A4%A"));
      expect(badRouter.status).toBe(400);
      expect(badRouter.body).toEqual({
        error: { code: "route.input", message: "Invalid route parameter encoding" },
      });
      expect(seen).toHaveLength(seenBeforeMalformed);

      // 5. Malformed percent-encoding through requestIdentityLayer:
      //    - identity normalization refuses with identity.path (never throws URIError)
      //    - peApiErrorsLayer preserves that 403 refusal instead of masking it as 400
      const loopbackIdentity = await readRequestIdentity(
        { host: "127.0.0.1:5180" },
        "/pe/route-state/%E0%A4%A",
        { port: () => 5180, frontendOrigin: undefined },
        "GET",
        false,
        "127.0.0.1",
      );
      expect(loopbackIdentity).toEqual({
        refusal: { code: "identity.path", detail: "Request path cannot be normalized." },
      });
      const badIdentity = await snap(
        await identityWeb.handler(new Request("http://127.0.0.1:5180/pe/route-state/%E0%A4%A")),
      );
      expect(badIdentity.status).toBe(403);
      expect(badIdentity.refusalHeader).toBe("identity.path");
      expect(seen).toHaveLength(seenBeforeMalformed);

      // 6. Direct routes.fetch also returns HTTP 400 cleanly instead of throwing URIError
      const badFetch = await snap(
        await routes.fetch(new Request("http://127.0.0.1:5180/pe/route-state/%E0%A4%A")),
      );
      expect(badFetch.status).toBe(400);
      expect(badFetch.body).toEqual({
        error: { code: "route.input", message: "Invalid route parameter encoding" },
      });

      // 7. An unrelated typed failure is NOT masked as a 400
      const maskedCheckLayer = HttpRouter.add("GET", "/pe/route-state/ops", () =>
        Effect.fail(
          new InvalidRead({
            message: "Unrelated domain refusal",
            status: 409,
            problem: "domain.refused",
          }),
        ),
      ).pipe(Layer.provide(peApiErrorsLayer), Layer.provide(httpProblems));
      const maskedCheckWeb = HttpRouter.toWebHandler(maskedCheckLayer);
      try {
        const unrelated = await snap(
          await maskedCheckWeb.handler(new Request("http://127.0.0.1:5180/pe/route-state/ops")),
        );
        expect(unrelated.status).toBe(409);
      } finally {
        await maskedCheckWeb.dispose();
      }
    } finally {
      await web.dispose();
      await identityWeb.dispose();
    }
  });
});
