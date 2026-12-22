import { NodeHttpServer } from "@effect/platform-node";
import { gestures, openBrowser } from "@pe/browser";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import {
  serviceCredentials,
  serviceFilePath,
  type ServiceHostHandle,
} from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Deferred, Effect, Layer, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { resolveHostVersion } from "../src/host-lifecycle.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { createUpdateReader, type UpdateRunner } from "../src/update-reader.ts";
import { updateAdmissionKind } from "../src/update-record.ts";
import { settle } from "./effect-test.ts";

const webRoot = process.env.PE_UPDATE_WEB_ROOT ?? "";

import { automaticOffKind } from "../src/update-route.ts";
import { env, makePlan, leg, makeReceipt, opResultEnvelope } from "./update-fixture.ts";

async function startHostServer(options: {
  readonly isolatedDir: string;
  readonly port: number;
  readonly processId: number;
  readonly run: UpdateRunner;
}) {
  const baseOwnership = resolveDesktopHostConfig();
  const tree = stateTree(options.isolatedDir);
  const hostOwnership = {
    ...baseOwnership,
    processId: options.processId,
    rootPath: options.isolatedDir,
    stateTree: () => tree,
  };
  const updateFile = updateAdmissionKind.in(tree);
  const automaticOff = automaticOffKind.in(tree);
  const server = createServer();
  const actualPort = () => (server.address() as AddressInfo).port;
  const reader = createUpdateReader({
    file: updateFile,
    automaticOff,
    run: options.run,
    installed: true,
    pid: options.processId,
    boundPort: () => actualPort(),
  });
  await reader.refresh(true);

  const scope = await settle(Scope.make());
  const handle = await settle(Deferred.make<ServiceHostHandle>());
  const readRuntime: DesktopReadRuntime = {};
  const coreLayer = desktopHostLayer(hostOwnership, {
    readRuntime,
    ports: {
      authorityDb: { path: desktopPeDbPath(hostOwnership) },
      cacheDb: { path: join(options.isolatedDir, "cache.db") },
      blobs: { rootDir: join(options.isolatedDir, "blobs") },
      principalVerifier: { port: actualPort },
    },
  });
  const { routes, services } = makePeAppLayer(
    {
      config: hostOwnership,
      coreLayer,
      readRuntime,
      capabilities: { ...toDesktopCapabilities(hostOwnership), revit: false },
      lifecycle: { handle },
      updateReader: reader,
      webRoot,
    },
    actualPort,
  );
  await settle(
    Effect.provideService(
      Layer.build(
        HttpRouter.serve(routes).pipe(
          Layer.provide(
            Layer.mergeAll(
              services,
              NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: options.port }),
            ),
          ),
        ),
      ),
      Scope.Scope,
      scope,
    ),
  );

  const claimed = await serviceCredentials.claimServiceHost(options.isolatedDir, {
    name: hostOwnership.serviceName,
    port: actualPort(),
    version: resolveHostVersion(hostOwnership),
    lane: hostOwnership.lane,
    sourceRoot: hostOwnership.sourceRoot ?? undefined,
    executablePath: process.execPath,
    shutdown: hostProcessIdentity.shutdownPath,
    health: hostProcessIdentity.healthPath,
    policy: { evicts: [] },
  });
  if (!claimed.claimed) throw Error(`Failed to claim test service host: ${claimed.reason}`);
  if (options.processId !== process.pid) {
    const file = serviceFilePath(options.isolatedDir, hostOwnership.serviceName);
    const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...data, pid: options.processId }));
  }
  Deferred.doneUnsafe(handle, Effect.succeed(claimed.handle));

  return {
    port: actualPort(),
    reader,
    updateFile,
    automaticOff,
    async close() {
      await claimed.handle.release().catch(() => {});
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await settle(Scope.close(scope, undefined as never));
      closeSharedPeDb(desktopPeDbPath(hostOwnership));
    },
  };
}

test.skipIf(!webRoot || !existsSync(join(webRoot, "index.html")))(
  "Settings blocks unsafe updates, saves consent, and follows a restart outside Settings",
  async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "pe-update-browser-"));
    let blockedByRevit = true;
    let planId = randomUUID();
    const applyGate = Promise.withResolvers<void>();
    let admittedRequestId: string | null = null;
    let admittedPlanId: string | null = null;

    const host1 = await startHostServer({
      isolatedDir,
      port: 0,
      processId: process.pid + 1,
      run: async (args) => {
        if (args.includes("check")) {
          planId = randomUUID();
          return env(makePlan(planId, blockedByRevit));
        }
        if (args.includes("apply")) {
          const saved = JSON.parse(readFileSync(host1.updateFile.path, "utf8")) as {
            requestId: string;
            planId: string;
          };
          admittedRequestId = saved.requestId;
          admittedPlanId = saved.planId;
          await applyGate.promise;
          throw Error("origin closed");
        }
        return env(null, 2);
      },
    });

    let host2: Awaited<ReturnType<typeof startHostServer>> | null = null;
    const browser = await openBrowser({ mode: "headless" });
    try {
      const base = `http://127.0.0.1:${host1.port}`;
      const page = await browser.page();
      await page.send("Page.enable");

      const bodyText = () => page.evaluate(() => document.body.innerText);
      const input = gestures(page);
      const clickButton = async (name: string) =>
        expect(await input.click({ role: "button", name: new RegExp(name, "i") })).toMatchObject({
          outcome: "done",
        });
      // A blocked gesture sends no input. Wait for the switch to be actionable after refresh.
      const clickSwitch = () =>
        expect.poll(() => input.click('input[role="switch"]')).toMatchObject({ outcome: "done" });
      const navigate = async (url: string) => page.send("Page.navigate", { url });

      await navigate(`${base}/settings?section=update`);
      await expect.poll(bodyText).toContain("Blocked by");
      await expect.poll(bodyText).toContain("Hospital.rvt");
      await expect.poll(bodyText).toContain("Consent waits for the blocker above.");

      const blockedBtn = await page.evaluate(() => {
        const btn = [...document.querySelectorAll("button")].find(
          (el) => el.textContent?.trim() === "Update",
        );
        return btn
          ? { disabled: btn.disabled || btn.getAttribute("aria-disabled") === "true" }
          : null;
      });
      expect(blockedBtn).toEqual({ disabled: true });

      blockedByRevit = false;
      await clickButton("recheck");
      await expect
        .poll(bodyText)
        .toContain("Closes 1 Revit keeping their work, installs, then reopens 1 document.");

      const switchState = () =>
        page.evaluate(() => {
          const el = document.querySelector<HTMLInputElement>('input[role="switch"]');
          return el ? { checked: el.checked, busy: el.getAttribute("aria-busy") } : null;
        });
      await clickSwitch();
      await expect.poll(() => existsSync(host1.automaticOff.path)).toBe(true);
      await expect.poll(switchState).toEqual({ checked: false, busy: null });
      await clickSwitch();
      await expect.poll(() => existsSync(host1.automaticOff.path)).toBe(false);
      await expect.poll(switchState).toEqual({ checked: true, busy: null });

      await clickButton("close 1 revit and update");
      await expect.poll(() => admittedRequestId).toBeTruthy();
      await expect.poll(bodyText).toContain("Updating to 0.7.43");

      await navigate(`${base}/`);
      await expect.poll(bodyText).toContain("Updating to 0.7.43");

      const port = host1.port;
      applyGate.resolve();
      await host1.close();
      await expect
        .poll(bodyText, { timeout: 15_000 })
        .toContain("This window lost its connection. The update may still be running.");

      const doneAt = new Date().toISOString();
      const terminalReceipt = makeReceipt(
        admittedRequestId!,
        admittedPlanId!,
        "ok",
        [
          leg("download", "ok", doneAt),
          leg("handoff", "ok", doneAt),
          leg("install", "ok", doneAt),
          leg("relaunch", "ok", doneAt),
          leg("reopen", "ok", doneAt, { argument: "C:\\Hospital.rvt" }),
          leg("successor", "ok", doneAt),
          leg("done", "ok", doneAt),
        ],
        { outcome: { installation: "ok", restoration: "ok", successor: "ok" } },
      );

      const reloaded = new Promise<void>((resolve) => {
        const stop = page.subscribe((event) => {
          if (event.method === "Page.loadEventFired") {
            stop();
            resolve();
          }
        });
      });

      host2 = await startHostServer({
        isolatedDir,
        port,
        processId: process.pid,
        run: async (args) => {
          if (args.includes("result")) return opResultEnvelope(admittedRequestId!, terminalReceipt);
          return env({ ...makePlan(randomUUID(), false), available: false, latest: null });
        },
      });

      await reloaded;
      await expect.poll(bodyText, { timeout: 15_000 }).toContain("Updated to 0.7.43.");
      await expect.poll(bodyText).toContain("Revit started.");
      await expect.poll(bodyText).toContain("Revit documents reopened.");
      await expect.poll(bodyText).toContain("Pe.Tools restarted.");

      await expect
        .poll(() => {
          const persisted = JSON.parse(readFileSync(host2!.updateFile.path, "utf8")) as {
            bannerShownAtUtc?: string | null;
          };
          return persisted.bannerShownAtUtc;
        })
        .toBeTruthy();
    } finally {
      await browser.close();
      await host2?.close().catch(() => {});
      await host1.close().catch(() => {});
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  },
  60_000,
);
