import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { checkoutRootFrom } from "@pe/host-contracts/service-identity";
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

test("runtimeRoot, hostOwnership, and fatal evidence agree for dev and the installed Node server", async () => {
  const sourceHome = join(tempRoot, "source-home");
  vi.stubEnv("PE_LANE", "dev");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", sourceHome);
  const source = (await import("../src/host-ownership.ts")).hostOwnership;
  expect(source).toMatchObject({
    lane: "dev",
    sourceRoot: checkoutRoot,
    rootPath: join(sourceHome, ".local-state"),
  });
  expect(runtimeRoot()).toBe(source.rootPath);

  vi.resetModules();
  const installed = createSdkInstall();
  process.execPath = join(installed, productInstallLayout["LooseFiles:runtime"], "node.exe");
  process.argv[1] = join(installed, productInstallLayout["LooseFiles:t3"], "dist", "bin.mjs");
  vi.stubEnv("PE_LANE", "installed");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", "");
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", join(installed, "bin", "host", "pe-plugin.mjs"));
  vi.stubEnv("PE_TOOLS_WEB_DIST", join(installed, "bin", "host", "web", "client"));
  const host = (await import("../src/host-ownership.ts")).hostOwnership;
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
  expect(readFileSync(join(installed, "logs", "host-fatal.jsonl"), "utf8")).toContain(
    "installed-probe",
  );

  vi.stubEnv("PE_LANE", "dev");
  expect(() => runtimeRoot()).toThrow(/claim a checkout/i);
  vi.stubEnv("PE_LANE", "installed");
  process.execPath = originalExecPath;
  expect(() => runtimeRoot()).toThrow(/requires the shared Node/i);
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
