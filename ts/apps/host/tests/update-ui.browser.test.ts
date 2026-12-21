import { NodeHttpServer } from "@effect/platform-node";
import { openBrowser } from "@pe/browser";
import { hostProcessIdentity } from "@pe/host-contracts/contracts";
import { stateKind } from "@pe/host-contracts/node/kinds";
import {
  serviceCredentials,
  serviceFilePath,
  type ServiceHostHandle,
} from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type { Envelope } from "@pe/host-contracts/pe-revit-contract";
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
import { z } from "zod";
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
import { updateAdmissionKind, validateReceipt } from "../src/update-record.ts";
import { settle } from "./effect-test.ts";

const webRoot = process.env.PE_UPDATE_WEB_ROOT ?? "";

const automaticOffKind = stateKind({
  schema: z.string(),
  place: () => "Automatic update pause",
  segments: () => ["host-update-automatic-off"],
});

const env = <T>(result: T, exitCode = 0): Envelope<T> =>
  ({
    result,
    resolved: null,
    diagnostics: [],
    binary: {
      origin: "installed-global",
      assembly: "Pe.Revit.Cli.dll",
      sha256: "0".repeat(64),
      informationalVersion: "0.1.0-beta.249",
      hostExecutable: "pe-revit.exe",
    },
    command: {
      cwd: ".",
      commandRoot: ".",
      commandRule: "installed-executable",
      commandManifest: "product.payloads.json",
    },
    nextSteps: [],
    guide: "install",
    related: [],
    exitCode,
    contract: { hash: "0".repeat(64), sdkVersion: "0.1.0-beta.249" },
    effect: { state: "read", name: "update" },
  }) as unknown as Envelope<T>;

const makePlan = (planId: string, blockedByRevit: boolean) => {
  const now = new Date().toISOString();
  return {
    installedRoot: "/installed/pe",
    available: true,
    // Intentionally empty global blockers when blockedByRevit=true to prove per-Revit blocker refusal.
    blockers: [],
    current: "0.7.42",
    effects: {
      close: [{ pid: 4242, processStartUtc: now }],
      reopen: ["C:\\Hospital.rvt"],
      restartYears: [2026],
    },
    feed: "https://feed.invalid",
    latest: "0.7.43",
    msi: {
      digest: "sha256:abc",
      name: "Pe.Tools-0.7.43.msi",
      size: 12 * 1_048_576,
      url: "https://msi.invalid",
    },
    observedAtUtc: now,
    planId,
    product: "Pe.Tools",
    quiet: true,
    revits: [
      {
        kind: "identified",
        answering: true,
        blockers: blockedByRevit
          ? [{ code: "revit.unsaved", detail: "Save Hospital.rvt before updating." }]
          : [],
        custody: "controlled",
        documents: [
          {
            central: null,
            isModified: blockedByRevit,
            openId: "open-1",
            path: "C:\\Hospital.rvt",
            persistence: "file",
            reopenSource: "C:\\Hospital.rvt",
            title: "Hospital.rvt",
          },
        ],
        idle: !blockedByRevit,
        modal: null,
        pid: 4242,
        processStartUtc: now,
        queue: null,
        sessionId: "sess-1",
        unknown: false,
        year: 2026,
      },
    ],
  };
};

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
  "B6 Settings UpdateGroup and app-wide InstallScrim handle per-Revit blockers, automatic toggle, disconnect outside Settings, same-version PID recovery and double-rAF shown",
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

      const navigate = async (url: string) => {
        const loaded = new Promise<void>((resolve) => {
          const stop = page.subscribe((event) => {
            if (event.method === "Page.loadEventFired") {
              stop();
              resolve();
            }
          });
        });
        await page.send("Page.navigate", { url });
        await loaded;
      };

      const bodyText = () => page.evaluate(() => document.body.innerText);
      const clickAt = async (point: { x: number; y: number }) => {
        for (const type of ["mousePressed", "mouseReleased"] as const)
          await page.send("Input.dispatchMouseEvent", {
            type,
            x: point.x,
            y: point.y,
            button: "left",
            clickCount: 1,
          });
      };
      const clickButton = async (match: string) => {
        const point = await page.evaluate((needle: string) => {
          const btn = [...document.querySelectorAll("button")].find((el) =>
            el.textContent?.toLowerCase().includes(needle),
          );
          if (!btn) throw Error(`Missing button matching: ${needle}`);
          btn.scrollIntoView({ block: "center" });
          const box = btn.getBoundingClientRect();
          return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
        }, match);
        await clickAt(point);
      };
      const clickSwitch = async () => {
        const point = await page.evaluate(() => {
          const sw = document.querySelector<HTMLElement>('input[role="switch"]');
          if (!sw) throw Error("Missing automatic updates switch");
          sw.scrollIntoView({ block: "center" });
          const box = sw.getBoundingClientRect();
          return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
        });
        await clickAt(point);
      };

      // 1. Settings UpdateGroup renders per-Revit blocker and refuses consent even with empty global plan.blockers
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

      // 2. Recheck clears blocker -> shows close/reopen consequences and enabled commit button
      blockedByRevit = false;
      await clickButton("recheck");
      await expect
        .poll(bodyText)
        .toContain("Closes 1 Revit keeping their work, installs, then reopens 1 document.");

      // 3. Toggle automatic updates off -> marker file written on disk -> wait for UI roundtrip -> toggle back on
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

      // 4. Press commit button -> persists admission on disk and shows InstallScrim dialog
      await clickButton("close 1 revit and update");
      await expect.poll(() => admittedRequestId).toBeTruthy();
      await expect.poll(bodyText).toContain("Updating to 0.7.43");

      // 5. Navigate OUTSIDE Settings (to `/`) -> app-wide InstallScrim survives
      await navigate(`${base}/`);
      await expect.poll(bodyText).toContain("Updating to 0.7.43");

      // 6. Stop origin host -> InstallScrim detects disconnect and displays recovery notice
      const port = host1.port;
      applyGate.resolve();
      await host1.close();
      await expect
        .poll(bodyText, { timeout: 15_000 })
        .toContain("This window lost its connection. The update may still be running.");

      // 7. Start successor host on SAME port, SAME version, NEW PID (process.pid), with terminal ok receipt
      const doneAt = new Date().toISOString();
      const terminalReceipt = validateReceipt(
        {
          state: "ok",
          requestId: admittedRequestId!,
          planId: admittedPlanId!,
          readerPath: null,
          receiptPath: join(isolatedDir, `${admittedRequestId!}.${process.pid}-1.started.json`),
          reopen: ["C:\\Hospital.rvt"],
          restartYears: [2026],
          legs: [
            {
              name: "download",
              status: "ok",
              observedAtUtc: doneAt,
              argument: null,
              detail: null,
              exitCode: null,
            },
            {
              name: "handoff",
              status: "ok",
              observedAtUtc: doneAt,
              argument: null,
              detail: null,
              exitCode: null,
            },
            {
              name: "install",
              status: "ok",
              observedAtUtc: doneAt,
              argument: null,
              detail: null,
              exitCode: null,
            },
            {
              name: "relaunch",
              status: "ok",
              observedAtUtc: doneAt,
              argument: null,
              detail: null,
              exitCode: null,
            },
            {
              name: "reopen",
              status: "ok",
              observedAtUtc: doneAt,
              argument: "C:\\Hospital.rvt",
              detail: null,
              exitCode: null,
            },
            {
              name: "successor",
              status: "ok",
              observedAtUtc: doneAt,
              argument: null,
              detail: null,
              exitCode: null,
            },
            {
              name: "done",
              status: "ok",
              observedAtUtc: doneAt,
              argument: null,
              detail: null,
              exitCode: null,
            },
          ],
          stub: { pid: 9999, processStartUtc: doneAt },
          outcome: { installation: "ok", restoration: "ok", successor: "ok" },
          timings: null,
          timingsStatus: "none",
        },
        admittedRequestId!,
        admittedPlanId!,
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
          if (args.includes("result"))
            return env({
              requestId: admittedRequestId!,
              response: {
                requestId: admittedRequestId!,
                key: "update.apply",
                result: terminalReceipt,
              },
            });
          return env({ ...makePlan(randomUUID(), false), available: false, latest: null });
        },
      });

      // 8. 2-second probeSuccessor detects same-version PID change and reloads
      await reloaded;
      await expect.poll(bodyText, { timeout: 15_000 }).toContain("Updated to 0.7.43.");
      await expect.poll(bodyText).toContain("Revit started.");
      await expect.poll(bodyText).toContain("Revit documents reopened.");
      await expect.poll(bodyText).toContain("Pe.Tools restarted.");

      // 9. Double-rAF ResultBanner sends `shown` -> persisted to host-update.json on disk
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
