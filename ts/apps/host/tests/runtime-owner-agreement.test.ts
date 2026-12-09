import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { checkoutRootFrom } from "@pe/host-contracts/service-identity";
import { writeFatalEvidence } from "@pe/runtime/analytics";
import { runtimeRoot } from "@pe/runtime/runtime-owner";

const { sea } = vi.hoisted(() => ({ sea: { bundled: false } }));
vi.mock("node:sea", async (original) => ({
  ...(await original<typeof import("node:sea")>()),
  isSea: () => sea.bundled,
}));

const originalExecPath = process.execPath;
const checkoutRoot = checkoutRootFrom(import.meta.dirname)!;
let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "pe-runtime-owner-agreement-"));
  vi.stubEnv("LOCALAPPDATA", join(tempRoot, "local"));
  vi.stubEnv("PE_TOOLS_SOURCE_ROOT", "");
  vi.stubEnv("PE_TOOLS_HOST_SERVICE_NAME", "");
  vi.stubEnv("PE_TOOLS_HOST_BASE_URL", "");
});

afterEach(() => {
  process.execPath = originalExecPath;
  sea.bundled = false;
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(tempRoot, { recursive: true, force: true });
});

function createSdkInstall(): string {
  const installedRoot = join(tempRoot, "local", "Positive Energy", "Pe.Tools");
  mkdirSync(installedRoot, { recursive: true });
  writeFileSync(
    join(installedRoot, "product.payloads.json"),
    JSON.stringify({ product: "Pe.Tools", vendor: "Positive Energy" }),
  );
  return installedRoot;
}

test("runtimeRoot, hostOwnership, and writeFatalEvidence agree across source-dev, packaged-dev, and installed modes without mixing roots", async () => {
  // 1. Source-dev mode
  const sourceHome = join(tempRoot, "source-home");
  vi.stubEnv("PE_LANE", "dev");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", sourceHome);
  const sourceHost = (await import("../src/host-ownership.ts")).hostOwnership;
  const expectedSourceRoot = join(sourceHome, ".local-state");
  expect(sourceHost.lane).toBe("dev");
  expect(sourceHost.sourceRoot).toBe(checkoutRoot);
  expect(sourceHost.rootPath).toBe(expectedSourceRoot);
  expect(runtimeRoot()).toBe(expectedSourceRoot);
  writeFatalEvidence("process.uncaught", new Error("source-dev-probe"));
  expect(readFileSync(join(expectedSourceRoot, "logs", "host-fatal.jsonl"), "utf8")).toContain(
    "source-dev-probe",
  );

  // 2. Packaged-dev mode (SEA executable inside checkout with PE_LANE=dev + PE_TOOLS_PRODUCT_HOME)
  vi.resetModules();
  const packagedHome = join(tempRoot, "packaged-dev-home");
  sea.bundled = true;
  process.execPath = join(checkoutRoot, "ts", "apps", "host", "dist-installed", "Pe.Host.exe");
  vi.stubEnv("PE_LANE", "dev");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", packagedHome);
  const packagedDevHost = (await import("../src/host-ownership.ts")).hostOwnership;
  const expectedPackagedDevRoot = join(packagedHome, ".local-state");
  expect(packagedDevHost.lane).toBe("dev");
  expect(packagedDevHost.sourceRoot).toBe(checkoutRoot);
  expect(packagedDevHost.installedRoot).toBeNull();
  expect(packagedDevHost.rootPath).toBe(expectedPackagedDevRoot);
  expect(runtimeRoot()).toBe(expectedPackagedDevRoot);
  writeFatalEvidence("process.unhandled-rejection", new Error("packaged-dev-probe"));
  expect(readFileSync(join(expectedPackagedDevRoot, "logs", "host-fatal.jsonl"), "utf8")).toContain(
    "packaged-dev-probe",
  );

  // 3. Installed mode (canonical SDK install, no PE_TOOLS_PRODUCT_HOME)
  vi.resetModules();
  const installedRoot = createSdkInstall();
  sea.bundled = true;
  process.execPath = join(installedRoot, productInstallLayout["VersionedApp:host"]);
  vi.stubEnv("PE_LANE", "installed");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", "");
  const installedHost = (await import("../src/host-ownership.ts")).hostOwnership;
  expect(installedHost.lane).toBe("installed");
  expect(installedHost.sourceRoot).toBeNull();
  expect(installedHost.installedRoot).toBe(installedRoot);
  expect(installedHost.rootPath).toBe(installedRoot);
  expect(runtimeRoot()).toBe(installedRoot);
  writeFatalEvidence("process.uncaught", new Error("installed-probe"));
  expect(readFileSync(join(installedRoot, "logs", "host-fatal.jsonl"), "utf8")).toContain(
    "installed-probe",
  );

  // All three state roots are strictly distinct and never cross-contaminate.
  expect(new Set([expectedSourceRoot, expectedPackagedDevRoot, installedRoot]).size).toBe(3);
  expect(existsSync(join(installedRoot, "logs", "host-fatal.jsonl"))).toBe(true);
  expect(readFileSync(join(installedRoot, "logs", "host-fatal.jsonl"), "utf8")).not.toContain(
    "packaged-dev-probe",
  );

  // 4. Isolation fences: installed executable cannot run as dev, and packaged-dev cannot target installed state.
  vi.resetModules();
  vi.stubEnv("PE_LANE", "dev");
  expect(() => runtimeRoot()).toThrow(/checkout/i);
  await expect(import("../src/host-ownership.ts")).rejects.toThrow(/checkout/i);

  vi.resetModules();
  process.execPath = join(checkoutRoot, "ts", "apps", "host", "dist-installed", "Pe.Host.exe");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", installedRoot);
  expect(() => runtimeRoot()).toThrow(/installed product state/i);
  await expect(import("../src/host-ownership.ts")).rejects.toThrow(/installed product state/i);
});

test("S2: plugin-hosted T3 runtimes resolve lane, runtime root, and tray path cleanly without throwing as pea", async () => {
  // 1. Installed plugin under node with explicit PE_HOST_LANE + PE_HOST_RUNTIME_ROOT + T3CODE_PLUGIN_ENTRY.
  const installedRoot = createSdkInstall();
  sea.bundled = false;
  process.execPath = originalExecPath; // dev node, not Pe.Host.exe
  vi.stubEnv("PE_LANE", "");
  vi.stubEnv("PE_HOST_LANE", "installed");
  vi.stubEnv("PE_HOST_RUNTIME_ROOT", installedRoot);
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", join(installedRoot, "bin", "host", "pe-plugin.mjs"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", "");

  const pluginInstalledHost = (await import("../src/host-ownership.ts")).hostOwnership;
  const { trayExecutable: installedTrayExecutable } = await import("../src/installed-tray.ts");
  expect(pluginInstalledHost.lane).toBe("installed");
  expect(pluginInstalledHost.installedRoot).toBe(installedRoot);
  expect(pluginInstalledHost.rootPath).toBe(installedRoot);
  expect(pluginInstalledHost.serviceName).toBe("host");
  expect(runtimeRoot()).toBe(installedRoot);
  // Tray path resolves from installedRoot, NOT node's executable directory!
  expect(installedTrayExecutable()).toBe(
    join(installedRoot, "bin", "host", "tray", "Pe.Host.Tray.exe"),
  );

  // 2. Installed plugin inside non-SEA Pe.Host.exe with T3CODE_PLUGIN_ENTRY and no PE_LANE/PE_HOST_LANE.
  vi.resetModules();
  process.execPath = join(installedRoot, productInstallLayout["VersionedApp:host"]);
  vi.stubEnv("PE_LANE", "");
  vi.stubEnv("PE_HOST_LANE", "");
  vi.stubEnv("PE_HOST_RUNTIME_ROOT", "");
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", join(installedRoot, "bin", "host", "pe-plugin.mjs"));

  const peHostExe = (await import("../src/host-ownership.ts")).hostOwnership;
  expect(peHostExe.lane).toBe("installed");
  expect(peHostExe.installedRoot).toBe(installedRoot);
  expect(peHostExe.rootPath).toBe(installedRoot);
  expect(runtimeRoot()).toBe(installedRoot);

  // 3. Dev plugin under node with T3CODE_PLUGIN_ENTRY + PE_TOOLS_PRODUCT_HOME and no PE_LANE.
  vi.resetModules();
  process.execPath = originalExecPath;
  const devHome = join(tempRoot, "plugin-dev-home");
  vi.stubEnv("PE_LANE", "");
  vi.stubEnv("PE_HOST_LANE", "");
  vi.stubEnv("PE_HOST_RUNTIME_ROOT", "");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", devHome);
  vi.stubEnv(
    "T3CODE_PLUGIN_ENTRY",
    join(checkoutRoot, "ts", "apps", "host", "dist", "pe-plugin.mjs"),
  );

  const pluginDevHost = (await import("../src/host-ownership.ts")).hostOwnership;
  expect(pluginDevHost.lane).toBe("dev");
  expect(pluginDevHost.sourceRoot).toBe(checkoutRoot);
  expect(pluginDevHost.rootPath).toBe(join(devHome, ".local-state"));
});
