import { productInstallLayout, productPathNames } from "@pe/host-contracts/contracts";
import { homesConfigKind, useHomesConfig } from "@pe/host-contracts/node/product-paths";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type {
  UpdaterExecutionOutcome,
  UpdaterStatusSnapshot,
} from "@pe/host-contracts/pe-revit-contract";
import type { RevitFleet } from "@pe/host-core";
import { RevitAgentClient } from "@positive-energy/sdk-client/client";
import { Deferred, Effect, Layer } from "effect";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import { createUpdateFeed, installedKeysPath } from "../src/update-feed.ts";
import { settle } from "./effect-test.ts";
import { throwawayPublisher, writeFeed, writeKeys } from "./release-feed.ts";

const installedFeed = (dir: string) => join(dir, "cache", "updates");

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
  const firm = join(dir, "firm");
  process.env.PE_TOOLS_SHARED_ROOT = firm;
  if (options.includeFeed !== false) {
    writeKeys(dir, { trustedGenerationFloor: 7 });
    writeFeed(firm, "0.7.43");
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
      expect(req.manifestPath).toBe(join(installedFeed(dir), "releases.json"));
      expect(req.signaturePath).toBe(join(installedFeed(dir), "releases.json.p7s"));
      expect(req.keysPath).toBe(installedKeysPath(dir));
      expect(req.currentVersion).toBe("0.7.42");
      expect(req.trustedGenerationFloor).toBe(7);
      return offered;
    },
    applyUpdate: async (req) => {
      events.push("apply:start");
      expect(shutdowns).toBe(0);
      expect(req.manifestPath).toBe(join(installedFeed(dir), "releases.json"));
      expect(req.signaturePath).toBe(join(installedFeed(dir), "releases.json.p7s"));
      expect(req.keysPath).toBe(installedKeysPath(dir));
      expect(
        readFileSync(join(installedFeed(dir), "versions/0.7.43/Pe.Tools-0.7.43.msi"), "utf8"),
      ).toBe("installer bytes");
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
  expect(reader.current().phase).toBe("installing");
  expect(shutdowns).toBe(1);
  expect(events).toEqual(["apply:start", "apply:done", "shutdown"]);
  expect(facts).toEqual([]);

  const refreshed = await reader.refresh(false);
  expect(refreshed.phase).toBe("installing");
});

test("each way the firm folder can fail names what to do, and a partly synced release is never offered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-missing-feed-"));
  const config = makeInstalledConfig(dir, { includeFeed: false });
  const firm = join(dir, "firm");
  let checkCalls = 0;
  let answer: UpdaterExecutionOutcome = {
    ok: true,
    mode: "check",
    planId: "offer",
    targetSemVer: "0.7.43",
    isRollback: false,
  };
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
        return answer;
      },
      applyUpdate: async () => ({ ok: true, mode: "apply", isRollback: false }),
    }),
  });
  const problem = async () => {
    const { check, planLeg } = await reader.refresh(true);
    expect(check).toBeNull();
    expect(planLeg.observedAtUtc).toBeNull();
    return planLeg.error;
  };

  writeKeys(dir, { certificates: [] });
  expect(await problem()).toContain("built without a release key");
  writeKeys(dir);
  expect(await problem()).toContain(`The firm folder ${firm} is not there`);
  mkdirSync(firm);
  expect(await problem()).toContain("No Pe.Tools release is published");
  const { feed, msi } = writeFeed(firm, "0.7.43");
  rmSync(join(feed, "releases.json.p7s"));
  expect(await problem()).toContain("has not finished syncing");
  expect(checkCalls).toBe(0);

  writeFeed(firm, "0.7.43");
  rmSync(msi);
  expect(await problem()).toContain("has not finished syncing its installer");
  writeFileSync(msi, "half");
  expect(await problem()).toContain("has not finished syncing its installer");

  answer = { ok: false, mode: "check", errorCode: "CMS_SIGNATURE_INVALID", isRollback: false };
  expect(await problem()).toContain("does not match its signature");

  rmSync(join(feed, "releases.json"));
  mkdirSync(join(feed, "releases.json"));
  expect(await problem()).toContain("Google Drive did not hand over");
});

test("an offer goes away when Drive does, and a refused update says why and can be tried again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-withdrawn-"));
  const config = makeInstalledConfig(dir);
  const firm = join(dir, "firm");
  let version = "0.7.43";
  let revitOpen = true;
  let status: UpdaterStatusSnapshot = {
    stateRoot: dir,
    productId: "Pe.Tools",
    latestReceipts: null,
  };
  const reader = createInstalledUpdateReader({
    config,
    operator: makeOperator({
      getUpdateStatus: async () => status,
      checkUpdate: async () => ({
        ok: true,
        mode: "check",
        planId: `offer-${version}`,
        targetSemVer: version,
        isRollback: false,
      }),
      applyUpdate: async () =>
        revitOpen
          ? { ok: false, mode: "apply", errorCode: "REVIT_RUNNING", isRollback: false }
          : { ok: true, mode: "apply", planId: "applied", isRollback: false },
    }),
  });
  const offer = async () => (await reader.refresh(true)).check?.planId;

  expect(await offer()).toBe("offer-0.7.43");
  renameSync(firm, `${firm}-gone`);
  await expect(reader.apply("offer-0.7.43")).rejects.toThrow("is not there");
  expect(reader.current().applyRefusal).toContain("is not there");
  expect(await offer()).toBeUndefined();
  expect(reader.current().planLeg.error).toContain("is not there");
  renameSync(`${firm}-gone`, firm);

  expect(await offer()).toBe("offer-0.7.43");
  version = "0.7.44";
  await expect(reader.apply("offer-0.7.43")).rejects.toThrow("A different release is published");
  expect(existsSync(join(installedFeed(dir), "versions"))).toBe(false);
  version = "0.7.43";

  expect(await reader.apply("offer-0.7.43")).toMatchObject({ ok: false });
  expect(reader.current()).toMatchObject({
    applyRefusal: expect.stringContaining("Close Revit"),
    pausedVersion: null,
    check: { planId: "offer-0.7.43" },
  });
  expect(await offer()).toBe("offer-0.7.43");
  expect(reader.current().applyRefusal).toBeNull();

  const install = {
    succeeded: false,
    msiExitCode: 1603,
    targetSemVer: "0.7.43",
    targetMsiProductVersion: "0.7.43",
    isRollback: false,
    stagedMsiSha256: "abc",
    completedAtUtc: new Date().toISOString(),
  };
  status = { ...status, latestReceipts: { productId: "Pe.Tools", planId: "failed", install } };
  expect(await reader.refresh(true)).toMatchObject({ phase: "failed", pausedVersion: "0.7.43" });
  version = "0.7.44";
  expect((await reader.refresh(true)).planLeg.error).toContain("names no installer for 0.7.44");
  writeFeed(firm, "0.7.44");
  expect(await reader.refresh(true)).toMatchObject({ phase: null, planLeg: { error: null } });

  const installed = { ...install, succeeded: true, msiExitCode: 0, targetSemVer: "0.7.44" };
  status = {
    ...status,
    latestReceipts: { productId: "Pe.Tools", planId: "installed", install: installed },
  };
  expect(
    await reader.refresh(true),
    "a version someone replaced with an older one by hand must not come back by itself",
  ).toMatchObject({ pausedVersion: "0.7.44" });

  version = "0.7.43";
  writeFeed(firm, "0.7.43");
  expect(await reader.refresh(true)).toMatchObject({ pausedVersion: null });
  revitOpen = false;
  expect(await reader.apply("offer-0.7.43")).toMatchObject({ ok: true });
});

test("the feed follows the firm folder chosen in Settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-settings-"));
  const config = makeInstalledConfig(dir);
  delete process.env.PE_TOOLS_SHARED_ROOT;
  const chosen = join(dir, "chosen in Settings");
  const file = homesConfigKind.in(config.stateTree());
  const previous = useHomesConfig(file);
  mkdirSync(dirname(file.path), { recursive: true });
  const choose = (firm: string) => writeFileSync(file.path, JSON.stringify({ firm }));
  try {
    const feed = createUpdateFeed(dir);
    choose(chosen);
    await expect(feed.readList()).rejects.toThrow(`The firm folder ${chosen} is not there`);
    writeFeed(chosen, "0.7.44");
    const { manifestPath } = await feed.readList();
    expect(readFileSync(manifestPath, "utf8")).toContain("0.7.44");
  } finally {
    useHomesConfig(previous);
  }
});

test.skipIf(process.platform === "win32")(
  "a Drive that stops answering is reported once and not asked again until it answers",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-update-hung-"));
    makeInstalledConfig(dir);
    const list = join(dir, "firm/Releases/releases.json");
    rmSync(list);
    execFileSync("mkfifo", [list]);
    const feed = createUpdateFeed(dir, { read: 200 });
    await expect(feed.readList()).rejects.toThrow("Google Drive did not hand over");
    const again = Date.now();
    await expect(feed.readList()).rejects.toThrow("Google Drive did not hand over");
    expect(Date.now() - again).toBeLessThan(150);
    writeFileSync(list, "{}");
    rmSync(list);
    writeFeed(join(dir, "firm"), "0.7.43");
    await expect.poll(() => feed.readList().then(() => "read", String)).toBe("read");
  },
);

test("the real updater takes a signed release and refuses tampering and replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-update-trust-"));
  const config = makeInstalledConfig(dir, { includeFeed: false });
  const firm = join(dir, "firm");
  const publisher = throwawayPublisher(join(dir, "publisher"));
  const builtAt = 1_800_000_000;
  writeKeys(dir, { certificates: [publisher.certificate], trustedGenerationFloor: builtAt });
  const operator = new RevitAgentClient({
    cliBinary: "dotnet",
    cliPrefixArgs: ["tool", "run", "pe-sdk", "--"],
    expectedProductId: "Pe.Tools",
    stateRoot: mkdtempSync(join(tmpdir(), "pe-update-sdk-")),
    defaultTimeoutMs: 60_000,
  });
  try {
    const reader = createInstalledUpdateReader({ config, operator });
    const error = async () => (await reader.refresh(true)).planLeg.error;

    publisher.publish(firm, "0.7.41", builtAt - 1);
    expect(await error()).toContain("STALE_SELECTION_GENERATION");
    expect(reader.current().check).toBeNull();

    const old = publisher.publish(firm, "0.7.43", builtAt + 1);
    expect(await error()).toBeNull();
    expect(reader.current().check?.targetSemVer).toBe("0.7.43");
    const replay = [old.manifest, `${old.manifest}.p7s`].map(
      (path) => [path, readFileSync(path)] as const,
    );

    const { manifest, msi } = publisher.publish(firm, "0.7.44", builtAt + 2);
    expect(await error()).toBeNull();
    const planId = reader.current().check!.planId!;
    const good = readFileSync(msi);
    writeFileSync(msi, Buffer.from(good).fill("x", 0, 1));
    expect(await reader.apply(planId)).toMatchObject({
      ok: false,
      errorCode: "SHA256_MISMATCH",
      message: expect.stringContaining("not the one that was published"),
    });

    writeFileSync(manifest, readFileSync(manifest, "utf8").replaceAll("0.7.44", "0.7.45"));
    expect(await error()).toContain("CMS_SIGNATURE_INVALID");
    expect(reader.current().check).toBeNull();

    throwawayPublisher(join(dir, "impostor")).publish(firm, "0.7.46", builtAt + 3);
    expect(await error()).toContain("RELEASE_SIGNER_UNTRUSTED");
    expect(reader.current().check).toBeNull();

    for (const [path, bytes] of replay) writeFileSync(path, bytes);
    expect(await error()).toContain("STALE_SELECTION_GENERATION");
    expect(reader.current().check).toBeNull();
  } finally {
    await operator.close().catch(() => {});
  }
}, 180_000);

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
