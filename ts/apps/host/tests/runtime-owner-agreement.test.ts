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
