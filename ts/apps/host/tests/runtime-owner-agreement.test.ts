import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { checkoutRootFrom } from "@pe/host-contracts/node/service-identity";
import { writeFatalEvidence } from "@pe/runtime/analytics";
import { runtimeRoot } from "@pe/runtime/runtime-owner";

const originalExecPath = process.execPath;
const originalScript = process.argv[1];
const checkoutRoot = checkoutRootFrom(import.meta.dirname)!;
let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "pe-runtime-owner-agreement-"));
  vi.stubEnv("LOCALAPPDATA", join(tempRoot, "local"));
  vi.stubEnv("PE_TOOLS_SOURCE_ROOT", "");
  vi.stubEnv("PE_TOOLS_HOST_SERVICE_NAME", "");
  vi.stubEnv("PE_TOOLS_HOST_BASE_URL", "");
  vi.stubEnv("PE_HOST_LANE", "");
  vi.stubEnv("PE_HOST_RUNTIME_ROOT", "");
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", "");
});

afterEach(() => {
  process.execPath = originalExecPath;
  process.argv[1] = originalScript!;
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

test("runtimeRoot, hostOwnership, and fatal evidence agree for dev and the installed Node server without cross-contaminating roots", async () => {
  const sourceHome = join(tempRoot, "source-home");
  vi.stubEnv("PE_LANE", "dev");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", sourceHome);
  const source = (await import("../src/desktop-config.ts")).resolveDesktopHostConfig();
  const expectedSourceRoot = join(sourceHome, ".local-state");
  expect(source).toMatchObject({
    lane: "dev",
    sourceRoot: checkoutRoot,
    rootPath: expectedSourceRoot,
  });
  expect(runtimeRoot()).toBe(expectedSourceRoot);
  writeFatalEvidence("process.uncaught", new Error("source-dev-probe"));
  expect(readFileSync(join(expectedSourceRoot, "logs", "host-fatal.jsonl"), "utf8")).toContain(
    "source-dev-probe",
  );

  vi.resetModules();
  const installed = createSdkInstall();
  process.execPath = join(installed, productInstallLayout["VersionedApp:runtime"]);
  process.argv[1] = join(installed, productInstallLayout["VersionedApp:t3"]);
  vi.stubEnv("PE_LANE", "installed");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", "");
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", join(installed, "bin", "host", "pe-plugin.mjs"));
  vi.stubEnv("PE_TOOLS_WEB_DIST", join(installed, "bin", "host", "web", "client"));
  const host = (await import("../src/desktop-config.ts")).resolveDesktopHostConfig();
  expect(host).toMatchObject({
    lane: "installed",
    rootPath: installed,
    sourceRoot: null,
    serviceName: "host",
    processId: process.pid,
    executablePath: join(installed, productInstallLayout["VersionedApp:host"]),
  });
  expect(runtimeRoot()).toBe(installed);
  const { trayExecutable } = await import("../src/installed-tray.ts");
  expect(trayExecutable()).toBe(join(installed, "bin", "host", "tray", "Pe.Host.Tray.exe"));
  const { resolveWebRoot } = await import("../src/static-spa.ts");
  expect(resolveWebRoot()).toBe(join(installed, "bin", "host", "web", "client"));
  writeFatalEvidence("process.uncaught", new Error("installed-probe"));
  const installedFatal = readFileSync(join(installed, "logs", "host-fatal.jsonl"), "utf8");
  const sourceFatal = readFileSync(join(expectedSourceRoot, "logs", "host-fatal.jsonl"), "utf8");
  expect(expectedSourceRoot).not.toBe(installed);
  expect(existsSync(join(installed, "logs", "host-fatal.jsonl"))).toBe(true);
  expect(installedFatal).toContain("installed-probe");
  expect(installedFatal).not.toContain("source-dev-probe");
  expect(sourceFatal).not.toContain("installed-probe");

  vi.resetModules();
  vi.stubEnv("PE_LANE", "dev");
  expect(() => runtimeRoot()).toThrow(/claim a checkout/i);
  const { resolveDesktopHostConfig } = await import("../src/desktop-config.ts");
  expect(() => resolveDesktopHostConfig()).toThrow(/claim a checkout/i);

  vi.resetModules();
  vi.stubEnv("PE_LANE", "installed");
  process.execPath = originalExecPath;
  expect(() => runtimeRoot()).toThrow(/requires the shared Node/i);

  vi.resetModules();
  vi.stubEnv("PE_LANE", "dev");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", installed);
  expect(() => runtimeRoot()).toThrow(/installed product state/i);
  expect(() => resolveDesktopHostConfig()).toThrow(/installed product state/i);
});

test("plugin-hosted T3 runtimes resolve dev and installed ownership when PE_LANE is unset", async () => {
  // (a) Dev T3 plugin under dev node with unset PE_LANE resolves checkout + dev home via T3CODE_PLUGIN_ENTRY.
  const devHome = join(tempRoot, "plugin-dev-home");
  process.execPath = originalExecPath;
  vi.stubEnv("PE_LANE", "");
  vi.stubEnv("PE_HOST_LANE", "");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", devHome);
  vi.stubEnv(
    "T3CODE_PLUGIN_ENTRY",
    join(checkoutRoot, "ts", "apps", "host", "dist", "pe-plugin.mjs"),
  );
  const pluginDevHost = (await import("../src/desktop-config.ts")).resolveDesktopHostConfig();
  expect(pluginDevHost).toMatchObject({
    lane: "dev",
    sourceRoot: checkoutRoot,
    installedRoot: null,
    rootPath: join(devHome, ".local-state"),
  });
  expect(runtimeRoot()).toBe(join(devHome, ".local-state"));

  // Without PE_LANE and without T3CODE_PLUGIN_ENTRY, dev host ownership must still refuse.
  vi.resetModules();
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", "");
  const { resolveDesktopHostConfig: resolveNoLane } = await import("../src/desktop-config.ts");
  expect(() => resolveNoLane()).toThrow(/PE_LANE must be 'dev' or 'installed'/i);

  // (c) Installed host with plugin entry and unset PE_LANE resolves installed root from shared Node + bin.mjs.
  vi.resetModules();
  const installed = createSdkInstall();
  process.execPath = join(installed, productInstallLayout["VersionedApp:runtime"]);
  process.argv[1] = join(installed, productInstallLayout["VersionedApp:t3"]);
  vi.stubEnv("PE_LANE", "");
  vi.stubEnv("PE_HOST_LANE", "");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", "");
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", join(installed, "bin", "host", "pe-plugin.mjs"));
  const pluginInstalledHost = (await import("../src/desktop-config.ts")).resolveDesktopHostConfig();
  expect(pluginInstalledHost).toMatchObject({
    lane: "installed",
    installedRoot: installed,
    sourceRoot: null,
    rootPath: installed,
    serviceName: "host",
  });
  expect(runtimeRoot()).toBe(installed);
});

test("installed Pea uses the same Node image and preserves its own app identity", () => {
  const installed = createSdkInstall();
  process.execPath = join(installed, "bin", "runtime", "node.exe");
  process.argv[1] = join(installed, "bin", "pea", "main.mjs");
  vi.stubEnv("PE_LANE", "");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", "");
  // Inherited from a T3-spawned shell, this names the parent's plugin, not this CLI.
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", join(installed, "bin", "host", "pe-plugin.mjs"));
  expect(runtimeRoot()).toBe(installed);
  process.argv[1] = join(tempRoot, "copied", "main.mjs");
  expect(() => runtimeRoot()).toThrow(/its SDK install/i);
});
