import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import { expect } from "vite-plus/test";
import { openBrowser } from "@pe/browser";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { RequestIdentity, RunRegistry } from "@pe/host-core";
import { effectTest } from "./effect-test.ts";
import { coreRequestIdentityMiddleware, makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { HostLifecycle } from "../src/host-lifecycle.ts";
import { desktopPrincipalVerifierLayer } from "../src/local/principal-verifier.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";

/**
 * The crossing the web's `readmit` (apps/web/src/host/runtime.ts) depends on, on real parts: a real
 * browser, the real admission layer. A tab holding a cookie this host never minted (what a restart
 * leaves) is anonymous and its write is refused; a hidden, script-less frame navigating the origin
 * is admitted as the navigation a fresh load makes, and the same tab's next write is a human's.
 */
effectTest(
  "a tab whose cookie the host forgot is re-admitted by a hidden frame navigation, with no reload",
  () =>
    Effect.gen(function* () {
      const hostOwnership = resolveDesktopHostConfig();
      const server = createServer();
      yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
      const port = () => (server.address() as import("node:net").AddressInfo).port;
      const identity = coreRequestIdentityMiddleware(
        port,
        hostOwnership,
        false,
        Effect.succeed(undefined),
      );
      const lifecycleLayer = Layer.succeed(HostLifecycle, {
        latch: yield* Deferred.make<void>(),
        handle: yield* Deferred.make<ServiceHostHandle>(),
        requestShutdown: () => {},
      });
      const routes = Layer.mergeAll(
        // The page says when its script ran, so a frame that booted the app would show.
        HttpRouter.add("GET", "/", () =>
          Effect.succeed(
            HttpServerResponse.html(
              '<!doctype html><title>idle</title><script>document.title = "booted"</script>',
            ),
          ),
        ),
        HttpRouter.add("PUT", "/pe/route-view/pumps", () =>
          Effect.gen(function* () {
            return HttpServerResponse.jsonUnsafe({ caller: (yield* RequestIdentity).caller.kind });
          }),
        ),
      );
      yield* Layer.build(
        HttpRouter.serve(routes.pipe(Layer.provide(identity))).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 }),
              desktopPrincipalVerifierLayer({ port }),
              Layer.succeed(
                RunRegistry,
                RunRegistry.of({
                  open: () => Effect.void,
                  apply: () => Effect.void,
                  assertRunAdmission: () => Effect.void,
                }),
              ),
              lifecycleLayer,
            ),
          ),
        ),
      );
      yield* Effect.promise(async () => {
        const base = `http://127.0.0.1:${port()}`;
        const browser = await openBrowser({ mode: "headless" });
        try {
          const page = await browser.page();
          await page.send("Page.enable");
          await page.send("Network.enable");
          const loaded = new Promise<void>((resolve) => {
            const stop = page.subscribe((event) => {
              if (event.method === "Page.loadEventFired") (stop(), resolve());
            });
          });
          await page.send("Page.navigate", { url: `${base}/` });
          await loaded;
          const write = async () => {
            const sent = await page.evaluate(
              async (header: string, service: string) => {
                const response = await fetch("/pe/route-view/pumps", {
                  method: "PUT",
                  headers: { [header]: service, "content-type": "application/json" },
                  body: "{}",
                });
                return { status: response.status, body: await response.text() };
              },
              HOST_RUNTIME_SERVICE_HEADER,
              hostOwnership.serviceName,
            );
            return { status: sent.status, body: JSON.parse(sent.body) as unknown };
          };
          // A fresh load runs the page's script, and is a human.
          expect(await page.evaluate(() => document.title)).toBe("booted");
          expect(await write()).toEqual({ status: 200, body: { caller: "human" } });

          // The restart, as the tab holds it: the same cookie, with a value this host never minted.
          await page.send("Network.setCookie", {
            name: `pe-browser-${hostOwnership.serviceName}`,
            value: "minted-by-the-host-that-stopped",
            url: base,
            httpOnly: true,
            sameSite: "Strict",
          });
          expect(await write()).toMatchObject({
            status: 403,
            body: { refusal: { code: "context.missing" } },
          });

          // The frame `readmit` makes, attribute for attribute.
          const frame = await page.evaluate(
            () =>
              new Promise<{ ranScript: boolean; pageTitle: string }>((resolve) => {
                document.title = "the page that stayed";
                const frame = document.createElement("iframe");
                frame.hidden = true;
                frame.setAttribute("sandbox", "allow-same-origin");
                frame.addEventListener(
                  "load",
                  () => {
                    const ranScript = frame.contentDocument?.title === "booted";
                    frame.remove();
                    resolve({ ranScript, pageTitle: document.title });
                  },
                  { once: true },
                );
                frame.src = `${window.location.origin}/`;
                document.body.append(frame);
              }),
          );
          // No script ran in the frame, and the page was not reloaded.
          expect(frame).toEqual({ ranScript: false, pageTitle: "the page that stayed" });
          expect(await write()).toEqual({ status: 200, body: { caller: "human" } });
        } finally {
          await browser.close();
        }
      });
    }),
  30_000,
);

effectTest(
  "Drive 3 (P-064/P-066): real settings save against booted cutover host emits /feed fact.seq > held.seq and invalidates held read in real Chromium",
  () =>
    Effect.gen(function* () {
      const isolatedDir = mkdtempSync(join(tmpdir(), "pe-browser-drive3-"));
      const webRoot = join(isolatedDir, "web");
      mkdtempSync(join(isolatedDir, "run-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(isolatedDir, { recursive: true, force: true })),
      );
      const { mkdirSync } = yield* Effect.promise(() => import("node:fs"));
      mkdirSync(webRoot, { recursive: true });
      writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>drive3</title>");

      const baseOwnership = resolveDesktopHostConfig();
      const hostOwnership = {
        ...baseOwnership,
        rootPath: isolatedDir,
        stateTree: () => stateTree(isolatedDir),
      };
      const server = createServer();
      yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
      const port = () => (server.address() as import("node:net").AddressInfo).port;
      const latch = yield* Deferred.make<void>();
      const handle = yield* Deferred.make<ServiceHostHandle>();
      const readRuntime: DesktopReadRuntime = {};
      const coreLayer = desktopHostLayer(hostOwnership, {
        readRuntime,
        ports: {
          authorityDb: { path: desktopPeDbPath(hostOwnership) },
          cacheDb: { path: join(isolatedDir, "cache.db") },
          blobs: { rootDir: join(isolatedDir, "blobs") },
          principalVerifier: { port },
        },
      });
      const { routes, services } = makePeAppLayer(
        {
          config: hostOwnership,
          coreLayer,
          readRuntime,
          port: 0,
          capabilities: { ...toDesktopCapabilities(hostOwnership), revit: false },
          lifecycle: { latch, handle },
          webRoot,
        },
        port,
      );
      yield* Layer.build(
        HttpRouter.serve(routes).pipe(
          Layer.provide(
            Layer.mergeAll(
              services,
              NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 }),
            ),
          ),
        ),
      );

      yield* Effect.promise(async () => {
        const base = `http://127.0.0.1:${port()}`;
        const browser = await openBrowser({ mode: "headless" });
        try {
          const page = await browser.page();
          await page.send("Page.enable");
          const loaded = new Promise<void>((resolve) => {
            const stop = page.subscribe((event) => {
              if (event.method === "Page.loadEventFired") (stop(), resolve());
            });
          });
          await page.send("Page.navigate", { url: `${base}/` });
          await loaded;

          const outcome = await page.evaluate(
            async (header: string, service: string) => {
              const readShell = async () => {
                const res = await fetch("/pe/reads/value", {
                  method: "POST",
                  headers: { [header]: service, "content-type": "application/json" },
                  body: JSON.stringify({ read: "host.resource", args: { kind: "shell" } }),
                });
                return { status: res.status, body: (await res.json()) as { seq: number } };
              };
              const held = await readShell();
              const invalidated = new Promise<{ factSeq: number; eventKind: string }>(
                (resolve, reject) => {
                  const timer = setTimeout(() => {
                    es.close();
                    reject(new Error("Timed out waiting for /feed fact.seq > held.seq"));
                  }, 8000);
                  const es = new EventSource(
                    `/feed?after=${held.body.seq}&service=${encodeURIComponent(service)}`,
                  );
                  es.addEventListener("fact", (ev) => {
                    const parsed = JSON.parse((ev as MessageEvent).data) as {
                      seq: number;
                      event?: { kind?: string; state?: string; dep?: string };
                    };
                    if (
                      parsed.seq > held.body.seq &&
                      ((parsed.event?.kind === "command" && parsed.event.state === "succeeded") ||
                        parsed.event?.dep?.includes("toolbar.json"))
                    ) {
                      clearTimeout(timer);
                      es.close();
                      resolve({ factSeq: parsed.seq, eventKind: parsed.event?.kind ?? "unknown" });
                    }
                  });
                },
              );
              const saveRes = await fetch("/actions?wait=1", {
                method: "POST",
                headers: { [header]: service, "content-type": "application/json" },
                body: JSON.stringify({
                  id: "00000000-0000-4000-8000-000000000303",
                  key: "settings.tiers.write",
                  target: { kind: "host" },
                  input: {
                    owner: "toolbar",
                    tier: "user",
                    path: ["ribbon"],
                    value: "page:@pages/chromium-drive3",
                    expectedSha256: null,
                  },
                }),
              });
              const feedFact = await invalidated;
              // Re-read after invalidation and read updated setting tier back!
              const fresh = await readShell();
              const settingRes = await fetch("/call", {
                method: "POST",
                headers: { [header]: service, "content-type": "application/json" },
                body: JSON.stringify({ key: "settings.tiers.read", request: { owner: "toolbar" } }),
              });
              const settingBody = (await settingRes.json()) as {
                tiers?: Array<{
                  tier: string;
                  json?: { ribbon?: string };
                  value?: { ribbon?: string };
                }>;
              };
              const userTier = settingBody.tiers?.find((t) => t.tier === "user");
              return {
                heldStatus: held.status,
                heldSeq: held.body.seq,
                saveStatus: saveRes.status,
                factSeq: feedFact.factSeq,
                freshSeq: fresh.body.seq,
                ribbonValue: userTier?.value?.ribbon ?? userTier?.json?.ribbon ?? null,
              };
            },
            HOST_RUNTIME_SERVICE_HEADER,
            hostOwnership.serviceName,
          );

          expect(outcome.heldStatus).toBe(200);
          expect([200, 202]).toContain(outcome.saveStatus);
          expect(outcome.factSeq).toBeGreaterThan(outcome.heldSeq);
          expect(outcome.freshSeq).toBeGreaterThan(outcome.heldSeq);
          expect(outcome.ribbonValue).toBe("page:@pages/chromium-drive3");
        } finally {
          await browser.close();
        }
      });
    }),
  30_000,
);
