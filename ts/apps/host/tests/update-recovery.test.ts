import { productInstallLayout, productPathNames } from "@pe/host-contracts/contracts";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type {
  UpdaterExecutionOutcome,
  UpdaterStatusSnapshot,
} from "@pe/host-contracts/pe-revit-contract";
import type { RevitFleet } from "@pe/host-core";
import { Deferred, Effect, Layer } from "effect";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "../src/desktop-config.ts";
import { RevitOperatorClient, type RevitOperatorService } from "../src/local/revit-transport.ts";
import { machineSources } from "../src/machine.ts";
import { makeSdkReadings } from "../src/session-route.ts";
import {
  automaticOffKind,
  createInstalledUpdateReader,
  type UpdateFact,
} from "../src/update-route.ts";
import { settle } from "./effect-test.ts";

function makeInstalledConfig(
  dir: string,
  options: { readonly includeFeed?: boolean } = {},
): DesktopHostConfigValue {
  const base = resolveDesktopHostConfig();
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, productPathNames.installManifestFileName),
    JSON.stringify({ product: "Pe.Tools", vendor: "Positive Energy", version: "0.7.42" }),
  );
  if (options.includeFeed !== false) {
    writeFileSync(join(dir, "releases.json"), JSON.stringify({ schemaVersion: 1, releases: [] }));
    writeFileSync(join(dir, "releases.json.p7s"), "cms-signature-bytes");
    writeFileSync(
      join(dir, "release-publisher-policy.json"),
      JSON.stringify({
        expectedSubject: "CN=Positive Energy",
        allowedRootThumbprints: [],
        allowedIssuerThumbprints: [],
        requireTimestamp: true,
      }),
    );
  }
  return {
    ...base,
    lane: "installed",
    rootPath: dir,
    installedRoot: dir,
    stateTree: () => stateTree(dir),
  };
}

function makeOperator(handlers: {
  checkUpdate: RevitOperatorService["checkUpdate"];
  applyUpdate: RevitOperatorService["applyUpdate"];
  getUpdateStatus: RevitOperatorService["getUpdateStatus"];
}): RevitOperatorService {
  return handlers as unknown as RevitOperatorService;
}

test("createInstalledUpdateReader refreshes from signed releases.json + .p7s + policy and uses non-blocking shutdown handoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-rec-"));
  const config = makeInstalledConfig(dir);
  const facts: UpdateFact[] = [];
  const events: string[] = [];
  let shutdowns = 0;

  const offered: UpdaterExecutionOutcome = {
    ok: true,
    mode: "check",
    planId: "plan-0743",
    targetSemVer: "0.7.43",
    isRollback: false,
  };
  let status: UpdaterStatusSnapshot = {
    stateRoot: dir,
    productId: "Pe.Tools",
    latestReceipts: null,
  };
  const operator = makeOperator({
    getUpdateStatus: async () => status,
    checkUpdate: async (req) => {
      expect(req.manifestPath).toBe(join(dir, "releases.json"));
      expect(req.signaturePath).toBe(join(dir, "releases.json.p7s"));
      expect(req.policyPath).toBe(join(dir, "release-publisher-policy.json"));
      expect(req.currentVersion).toBe("0.7.42");
      return offered;
    },
    applyUpdate: async (req) => {
      events.push("apply:start");
      expect(shutdowns).toBe(0);
      expect(req.manifestPath).toBe(join(dir, "releases.json"));
      expect(req.signaturePath).toBe(join(dir, "releases.json.p7s"));
      expect(req.policyPath).toBe(join(dir, "release-publisher-policy.json"));
      expect(req.waitForPid).toBe(process.pid);
      expect(req.detach).toBe(true);
      expect(req.verifySuccessorHealth).toBe(true);
      expect(req.launchTargetExecutable).toBe(join(dir, productInstallLayout["VersionedApp:host"]));
      status = {
        stateRoot: dir,
        productId: "Pe.Tools",
        latestReceipts: {
          productId: "Pe.Tools",
          planId: "plan-0743",
          install: {
            succeeded: true,
            msiExitCode: 0,
            targetSemVer: "0.7.43",
            targetMsiProductVersion: "0.7.43",
            isRollback: false,
            stagedMsiSha256: "abc",
            completedAtUtc: new Date().toISOString(),
          },
          launch: {
            attempted: true,
            succeeded: true,
            launchTarget: join(dir, productInstallLayout["VersionedApp:host"]),
            spawnedPid: 4242,
            recordedAtUtc: new Date().toISOString(),
          },
        },
      };
      events.push("apply:done");
      return {
        ok: true,
        mode: "apply",
        planId: "plan-0743",
        targetSemVer: "0.7.43",
        isRollback: false,
      };
    },
  });

  const reader = createInstalledUpdateReader({
    operator,
    config,
    fact: (f) => {
      facts.push(f);
      events.push(`fact:${f.kind}`);
    },
    onShutdownRequested: () => {
      shutdowns += 1;
      events.push("shutdown");
    },
  });

  const checked = await reader.refresh(true);
  expect(checked.check?.planId).toBe("plan-0743");
  expect(checked.currentVersion).toBe("0.7.42");
  expect(checked.planLeg.error).toBeNull();
  expect(checked.planLeg.observedAtUtc).not.toBeNull();
  expect(checked.phase).toBeNull();

  const applied = await reader.apply("plan-0743", "web");
  expect(applied.ok).toBe(true);
  expect(reader.current().phase).toBe("succeeded");
  expect(shutdowns).toBe(1);
  expect(events).toEqual(["apply:start", "apply:done", "fact:settled", "shutdown"]);
  expect(facts).toMatchObject([
    { kind: "settled", requestId: "plan-0743", state: "ok", version: "0.7.43" },
  ]);

  const refreshed = await reader.refresh(false);
  expect(refreshed.phase).toBe("relaunching");
});

test("missing feed manifest, detached CMS signature, or publisher policy reports a failed check without bumping observedAtUtc", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-missing-feed-"));
  const config = makeInstalledConfig(dir, { includeFeed: false });
  let checkCalls = 0;

  const reader = createInstalledUpdateReader({
    config,
    operator: makeOperator({
      getUpdateStatus: async () => ({
        stateRoot: dir,
        productId: "Pe.Tools",
        latestReceipts: null,
      }),
      checkUpdate: async () => {
        checkCalls += 1;
        return { ok: true, mode: "check", isRollback: false };
      },
      applyUpdate: async () => ({ ok: true, mode: "apply", isRollback: false }),
    }),
  });

  const missingAll = await reader.refresh(true);
  expect(checkCalls).toBe(0);
  expect(missingAll.planLeg.observedAtUtc).toBeNull();
  expect(missingAll.planLeg.attemptedAtUtc).not.toBeNull();
  expect(missingAll.planLeg.error).toContain("releases.json");
  expect(missingAll.planLeg.error).toContain("releases.json.p7s");
  expect(missingAll.planLeg.error).toContain("release-publisher-policy.json");

  writeFileSync(join(dir, "releases.json"), JSON.stringify({ schemaVersion: 1, releases: [] }));
  writeFileSync(join(dir, "release-publisher-policy.json"), "{}");
  const missingSig = await reader.refresh(true);
  expect(checkCalls).toBe(0);
  expect(missingSig.planLeg.observedAtUtc).toBeNull();
  expect(missingSig.planLeg.error).toContain("releases.json.p7s");

  rmSync(join(dir, "release-publisher-policy.json"));
  writeFileSync(join(dir, "releases.json.p7s"), "cms");
  const missingPolicy = await reader.refresh(true);
  expect(checkCalls).toBe(0);
  expect(missingPolicy.planLeg.observedAtUtc).toBeNull();
  expect(missingPolicy.planLeg.error).toContain("release-publisher-policy.json");
});

test("blocked update plan refuses apply and automatic marker toggles cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-block-"));
  const config = makeInstalledConfig(dir);
  const marker = automaticOffKind.in(config.stateTree());
  let applyCalls = 0;

  const reader = createInstalledUpdateReader({
    config,
    operator: makeOperator({
      getUpdateStatus: async () => ({
        stateRoot: dir,
        productId: "Pe.Tools",
        latestReceipts: null,
      }),
      checkUpdate: async () => ({
        ok: false,
        mode: "check",
        planId: "plan-blocked",
        targetSemVer: "0.7.43",
        errorCode: "REVIT_RUNNING",
        message: "Close Revit first.",
        isRollback: false,
      }),
      applyUpdate: async () => {
        applyCalls += 1;
        return { ok: true, mode: "apply", isRollback: false };
      },
    }),
  });

  await reader.refresh(true);
  await expect(reader.apply("plan-blocked", "web")).rejects.toThrow("Close Revit");
  expect(applyCalls).toBe(0);

  await reader.setAutomatic(false);
  expect(existsSync(marker.path)).toBe(true);
  expect(reader.current().automatic).toBe(false);
  await reader.setAutomatic(true);
  expect(existsSync(marker.path)).toBe(false);
  expect(reader.current().automatic).toBe(true);
});

test("machine years and sdk doctor reading report installed Revit years via listRevitInstalls with zero running sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-revit-installs-"));
  const config: DesktopHostConfigValue = {
    ...makeInstalledConfig(dir),
    revitState: { kind: "machine" },
  };
  let listInstallsCalls = 0;
  const operator = {
    listRevitInstalls: async () => {
      listInstallsCalls += 1;
      return [
        {
          majorYear: 2026,
          productVersion: "26.0.0.0",
          installDir: "C:\\Program Files\\Autodesk\\Revit 2026",
          revitExePath: "C:\\Program Files\\Autodesk\\Revit 2026\\Revit.exe",
          targetFrameworkMoniker: "net8.0-windows",
          hasRuntimeConfig: true,
        },
        {
          majorYear: 2024,
          productVersion: "24.2.0.0",
          installDir: "C:\\Program Files\\Autodesk\\Revit 2024",
          revitExePath: "C:\\Program Files\\Autodesk\\Revit 2024\\Revit.exe",
          targetFrameworkMoniker: "net48",
          hasRuntimeConfig: false,
        },
      ];
    },
    listSessions: async () => [],
  } as unknown as RevitOperatorService;

  const reader = createInstalledUpdateReader({ operator, config });
  const claim = await settle(Deferred.make());
  const sources = machineSources(
    {} as RevitFleet["Service"],
    operator,
    reader,
    config,
    claim as never,
  );
  const years = await settle(sources.years());
  expect(years).toEqual([2024, 2026]);
  expect(listInstallsCalls).toBe(1);

  const doctor = await settle(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* makeSdkReadings(() => {
          throw new Error("unused");
        });
        return yield* read({ kind: "sdk", read: "doctor" });
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          DesktopHostConfig.layer(config),
          Layer.succeed(RevitOperatorClient, operator),
        ),
      ),
    ),
  );
  expect(doctor).toEqual({ revitYears: [2024, 2026], sessionsCount: 0 });
  expect(listInstallsCalls).toBe(2);
});
