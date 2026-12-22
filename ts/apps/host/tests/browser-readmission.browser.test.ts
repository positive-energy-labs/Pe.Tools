import { NodeHttpServer } from "@effect/platform-node";
import { openBrowser } from "@pe/browser";
import {
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
  hostProcessIdentity,
} from "@pe/host-contracts/contracts";
import { Deferred, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vite-plus/test";
import {
  type ServiceHostHandle,
  serviceCredentials,
} from "@pe/host-contracts/node/service-credentials";

import { stateTree } from "@pe/host-contracts/node/service-identity";
import { RequestIdentity, RunRegistry } from "@pe/host-core";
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
import { effectTest } from "./effect-test.ts";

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
        Effect.succeed(undefined),
      );
      const lifecycleLayer = Layer.succeed(HostLifecycle, {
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
      const firmDir = join(isolatedDir, "firm");
      const webRoot = join(isolatedDir, "web");
      mkdtempSync(join(isolatedDir, "run-"));
      const prevFirm = process.env.PE_TOOLS_SHARED_ROOT;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (prevFirm === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
          else process.env.PE_TOOLS_SHARED_ROOT = prevFirm;
          rmSync(isolatedDir, { recursive: true, force: true });
        }),
      );
      const { mkdirSync } = yield* Effect.promise(() => import("node:fs"));
      mkdirSync(firmDir, { recursive: true });
      process.env.PE_TOOLS_SHARED_ROOT = firmDir;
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
          capabilities: { ...toDesktopCapabilities(hostOwnership), revit: false },
          lifecycle: { handle },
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

      // Machine's first census waits for the listening host's SDK claim.
      const claimed = yield* Effect.promise(() =>
        serviceCredentials.claimServiceHost(isolatedDir, {
          name: hostOwnership.serviceName,
          port: port(),
          version: "0.0.0-test",
          lane: hostOwnership.lane,
          sourceRoot: hostOwnership.sourceRoot ?? undefined,
          executablePath: process.execPath,
          shutdown: hostProcessIdentity.shutdownPath,
          health: hostProcessIdentity.healthPath,
          policy: { evicts: [] },
        }),
      );
      if (!claimed.claimed) throw Error("Failed to claim isolated test service host");
      yield* Effect.addFinalizer(() => Effect.promise(() => claimed.handle.release()));
      yield* Deferred.succeed(handle, claimed.handle);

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
            async (header: string, queryParam: string, service: string) => {
              const readSettings = async () => {
                const res = await fetch("/pe/reads/value", {
                  method: "POST",
                  headers: { [header]: service, "content-type": "application/json" },
                  body: JSON.stringify({ read: "settings.machine", args: {} }),
                });
                return {
                  status: res.status,
                  body: (await res.json()) as {
                    seq: number;
                    deps: string[];
                    value?: {
                      settings?: {
                        ducts?: Array<{
                          tier: string;
                          value?: { designFriction?: number };
                          json?: { designFriction?: number };
                        }>;
                      };
                    };
                  },
                };
              };
              // Wait briefly for initial Machine census frame so `settings.machine` answers 200.
              let held = await readSettings();
              for (let i = 0; i < 60 && held.status !== 200; i++) {
                await new Promise((r) => setTimeout(r, 50));
                held = await readSettings();
              }
              if (held.status !== 200) {
                throw new Error(
                  `settings.machine did not become ready: status=${held.status} body=${JSON.stringify(held.body)}`,
                );
              }
              const expectedDep = "file:firm/Settings";
              const seenEvents: unknown[] = [];
              const invalidated = new Promise<{
                factSeq: number;
                eventKind: string;
                eventDep: string;
              }>((resolve, reject) => {
                const timer = setTimeout(() => {
                  es.close();
                  reject(
                    new Error(
                      `Timed out waiting for /feed settings reading fact (${expectedDep}) with seq > ${held.body.seq}; heldDeps=${JSON.stringify(held.body.deps)}; seen=${JSON.stringify(seenEvents)}`,
                    ),
                  );
                }, 8000);
                const es = new EventSource(
                  `/feed?after=${held.body.seq}&${queryParam}=${encodeURIComponent(service)}`,
                );
                es.addEventListener("fact", (ev) => {
                  const parsed = JSON.parse((ev as MessageEvent).data) as {
                    seq: number;
                    event?: { kind?: string; dep?: string };
                  };
                  seenEvents.push(parsed);
                  // Must be invalidated by the settings save READING fact itself (NOT the command fact)!
                  if (
                    parsed.seq > held.body.seq &&
                    parsed.event?.kind === "reading" &&
                    parsed.event.dep === expectedDep &&
                    held.body.deps.includes(parsed.event.dep)
                  ) {
                    clearTimeout(timer);
                    es.close();
                    resolve({
                      factSeq: parsed.seq,
                      eventKind: parsed.event.kind,
                      eventDep: parsed.event.dep,
                    });
                  }
                });
              });
              const saveRes = await fetch("/actions", {
                method: "POST",
                headers: { [header]: service, "content-type": "application/json" },
                body: JSON.stringify({
                  id: "00000000-0000-4000-8000-000000000303",
                  key: "settings.tiers.write",
                  target: { kind: "host" },
                  input: {
                    owner: "ducts",
                    tier: "firm",
                    path: ["designFriction"],
                    value: 0.14,
                    expectedSha256: null,
                  },
                }),
              });
              const feedFact = await invalidated;
              // Re-read the held settings read after invalidation and read updated value from it directly!
              const fresh = await readSettings();
              const firmTier = fresh.body.value?.settings?.ducts?.find((t) => t.tier === "firm");
              return {
                heldStatus: held.status,
                heldSeq: held.body.seq,
                heldHasSettingsDep: held.body.deps.includes(expectedDep),
                saveStatus: saveRes.status,
                factSeq: feedFact.factSeq,
                factKind: feedFact.eventKind,
                factDep: feedFact.eventDep,
                freshSeq: fresh.body.seq,
                designFriction:
                  firmTier?.value?.designFriction ?? firmTier?.json?.designFriction ?? null,
              };
            },
            HOST_RUNTIME_SERVICE_HEADER,
            HOST_RUNTIME_SERVICE_QUERY,
            hostOwnership.serviceName,
          );

          expect(outcome.heldStatus).toBe(200);
          expect(outcome.heldHasSettingsDep).toBe(true);
          expect([200, 202]).toContain(outcome.saveStatus);
          expect(outcome.factKind).toBe("reading");
          expect(outcome.factDep).toBe("file:firm/Settings");
          expect(outcome.factSeq).toBeGreaterThan(outcome.heldSeq);
          expect(outcome.freshSeq).toBeGreaterThan(outcome.heldSeq);
          expect(outcome.designFriction).toBe(0.14);
        } finally {
          await browser.close();
        }
      });
    }),
  30_000,
);
