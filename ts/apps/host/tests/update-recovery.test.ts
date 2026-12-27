import { stateTree } from "@pe/host-contracts/node/service-identity";
import type {
  UpdaterExecutionOutcome,
  UpdaterStatusSnapshot,
} from "@pe/host-contracts/pe-revit-contract";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "../src/desktop-config.ts";
import type { RevitOperatorService } from "../src/local/revit-transport.ts";
import {
  automaticOffKind,
  createInstalledUpdateReader,
  type UpdateFact,
} from "../src/update-route.ts";

function makeInstalledConfig(dir: string): DesktopHostConfigValue {
  const base = resolveDesktopHostConfig();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "product.payloads.json"), "{}");
  writeFileSync(join(dir, "update-policy.json"), "{}");
  writeFileSync(join(dir, "version.json"), JSON.stringify({ version: "0.7.42" }));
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

test("createInstalledUpdateReader refreshes from SDK check/status and settles apply via SDK", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-rec-"));
  const config = makeInstalledConfig(dir);
  const facts: UpdateFact[] = [];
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
    checkUpdate: async () => offered,
    applyUpdate: async (req) => {
      expect(req.verifySuccessorHealth).toBe(true);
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
          successorHealth: {
            checked: true,
            healthy: true,
            observedVersion: "0.7.43",
            recordedAtUtc: new Date().toISOString(),
          },
        },
      };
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
    fact: (f) => facts.push(f),
    onShutdownRequested: () => {
      shutdowns += 1;
    },
  });

  const checked = await reader.refresh(true);
  expect(checked.check?.planId).toBe("plan-0743");
  expect(checked.phase).toBeNull();

  const applied = await reader.apply("plan-0743", "web");
  expect(applied.ok).toBe(true);
  expect(reader.current().phase).toBe("succeeded");
  expect(shutdowns).toBe(1);
  expect(facts).toMatchObject([
    { kind: "settled", requestId: "plan-0743", state: "ok", version: "0.7.43" },
  ]);

  const refreshed = await reader.refresh(false);
  expect(refreshed.phase).toBe("succeeded");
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
