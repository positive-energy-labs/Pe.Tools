import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { productInstallLayout, productPathNames } from "@pe/host-contracts/contracts";
import { checkoutRootFrom } from "@pe/host-contracts/node/service-identity";
import { writeFatalEvidence } from "@pe/runtime/analytics";
import { runtimeRoot } from "@pe/runtime/runtime-owner";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { trayExecutable } from "../src/installed-tray.ts";
import { resolveSessionLaunchSpec } from "../src/local/installed-app.ts";
import { resolveWebRoot } from "../src/static-spa.ts";

const originalExecPath = process.execPath;
const originalScript = process.argv[1];
const checkoutRoot = checkoutRootFrom(import.meta.dirname)!;
let tempRoot: string;
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

function restoreEnv(): void {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "pe-runtime-owner-agreement-"));
  setEnv("LOCALAPPDATA", join(tempRoot, "local"));
  setEnv("PE_TOOLS_SOURCE_ROOT", "");
  setEnv("PE_TOOLS_HOST_SERVICE_NAME", "");
  setEnv("PE_TOOLS_HOST_BASE_URL", "");
  setEnv("PE_HOST_LANE", "");
  setEnv("PE_HOST_RUNTIME_ROOT", "");
  setEnv("T3CODE_PLUGIN_ENTRY", "");
});

afterEach(() => {
  process.execPath = originalExecPath;
  process.argv[1] = originalScript!;
  restoreEnv();
  rmSync(tempRoot, { recursive: true, force: true });
});

function createSdkInstall(): string {
  const installedRoot = join(tempRoot, "local", "Positive Energy", "Pe.Tools");
  mkdirSync(installedRoot, { recursive: true });
  writeFileSync(
    join(installedRoot, productPathNames.installManifestFileName),
    JSON.stringify({
      product: "Pe.Tools",
      vendor: "Positive Energy",
      version: "0.7.54",
      payloads: [
        {
          type: "VersionedAddin",
          name: "Pe.App",
          source: "addins/Pe.App",
          entry: "Pe.App.PeToolsRevitApplication",
          revitYears: [2025, 2026],
        },
      ],
    }),
  );
  return installedRoot;
}

test("runtimeRoot, hostOwnership, and fatal evidence agree for dev and the installed Node server without cross-contaminating roots", () => {
  const sourceHome = join(tempRoot, "source-home");
  setEnv("PE_LANE", "dev");
  setEnv("PE_TOOLS_PRODUCT_HOME", sourceHome);
  const source = resolveDesktopHostConfig();
  const expectedSourceRoot = join(sourceHome, ".local-state");
  expect(source).toMatchObject({
    lane: "dev",
    sourceRoot: checkoutRoot,
    rootPath: expectedSourceRoot,
    processId: process.pid,
  });
  expect(runtimeRoot()).toBe(expectedSourceRoot);
  writeFatalEvidence("process.uncaught", new Error("source-dev-probe"));
  expect(readFileSync(join(expectedSourceRoot, "logs", "host-fatal.jsonl"), "utf8")).toContain(
    "source-dev-probe",
  );

  const installed = createSdkInstall();
  process.execPath = join(installed, productInstallLayout["VersionedApp:runtime"]);
  process.argv[1] = join(installed, productInstallLayout["VersionedApp:t3"]);
  setEnv("PE_LANE", "installed");
  setEnv("PE_TOOLS_PRODUCT_HOME", "");
  setEnv("T3CODE_PLUGIN_ENTRY", join(installed, "apps", "host", "pe-plugin.mjs"));
  setEnv("PE_TOOLS_WEB_DIST", join(installed, "apps", "host", "web", "client"));
  const host = resolveDesktopHostConfig();
  expect(host).toMatchObject({
    lane: "installed",
    rootPath: installed,
    sourceRoot: null,
    serviceName: "host",
    processId: process.ppid,
    executablePath: join(installed, productInstallLayout["VersionedApp:host"]),
  });
  expect(runtimeRoot()).toBe(installed);
  expect(trayExecutable()).toBe(join(installed, "apps", "host", "tray", "Pe.Host.Tray.exe"));
  expect(resolveWebRoot()).toBe(join(installed, "apps", "host", "web", "client"));
  writeFatalEvidence("process.uncaught", new Error("installed-probe"));
  const installedFatal = readFileSync(join(installed, "logs", "host-fatal.jsonl"), "utf8");
  const sourceFatal = readFileSync(join(expectedSourceRoot, "logs", "host-fatal.jsonl"), "utf8");
  expect(expectedSourceRoot).not.toBe(installed);
  expect(existsSync(join(installed, "logs", "host-fatal.jsonl"))).toBe(true);
  expect(installedFatal).toContain("installed-probe");
  expect(installedFatal).not.toContain("source-dev-probe");
  expect(sourceFatal).not.toContain("installed-probe");

  setEnv("PE_LANE", "dev");
  expect(() => runtimeRoot()).toThrow(/claim a checkout/i);
  expect(() => resolveDesktopHostConfig()).toThrow(/claim a checkout/i);

  setEnv("PE_LANE", "installed");
  process.execPath = originalExecPath;
  expect(() => runtimeRoot()).toThrow(/requires the shared Node/i);

  setEnv("PE_LANE", "dev");
  setEnv("PE_TOOLS_PRODUCT_HOME", installed);
  expect(() => runtimeRoot()).toThrow(/installed product state/i);
  expect(() => resolveDesktopHostConfig()).toThrow(/installed product state/i);
});

test("plugin-hosted T3 runtimes resolve dev and installed ownership when PE_LANE is unset", () => {
  const devHome = join(tempRoot, "plugin-dev-home");
  process.execPath = originalExecPath;
  setEnv("PE_LANE", "");
  setEnv("PE_HOST_LANE", "");
  setEnv("PE_TOOLS_PRODUCT_HOME", devHome);
  setEnv("T3CODE_PLUGIN_ENTRY", join(checkoutRoot, "ts", "apps", "host", "dist", "pe-plugin.mjs"));
  const pluginDevHost = resolveDesktopHostConfig();
  expect(pluginDevHost).toMatchObject({
    lane: "dev",
    sourceRoot: checkoutRoot,
    installedRoot: null,
    rootPath: join(devHome, ".local-state"),
  });
  expect(runtimeRoot()).toBe(join(devHome, ".local-state"));

  setEnv("T3CODE_PLUGIN_ENTRY", "");
  expect(() => resolveDesktopHostConfig()).toThrow(/PE_LANE must be 'dev' or 'installed'/i);

  const installed = createSdkInstall();
  process.execPath = join(installed, productInstallLayout["VersionedApp:runtime"]);
  process.argv[1] = join(installed, productInstallLayout["VersionedApp:t3"]);
  setEnv("PE_LANE", "");
  setEnv("PE_HOST_LANE", "");
  setEnv("PE_TOOLS_PRODUCT_HOME", "");
  setEnv("T3CODE_PLUGIN_ENTRY", join(installed, "apps", "host", "pe-plugin.mjs"));
  const pluginInstalledHost = resolveDesktopHostConfig();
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
  process.execPath = join(installed, "apps", "runtime", "node.exe");
  process.argv[1] = join(installed, "apps", "pea", "main.mjs");
  setEnv("PE_LANE", "");
  setEnv("PE_TOOLS_PRODUCT_HOME", "");
  setEnv("T3CODE_PLUGIN_ENTRY", join(installed, "apps", "host", "pe-plugin.mjs"));
  expect(runtimeRoot()).toBe(installed);
  process.argv[1] = join(tempRoot, "copied", "main.mjs");
  expect(() => runtimeRoot()).toThrow(/its SDK install/i);
});

test("resolveSessionLaunchSpec returns projectPaths for dev and installed PeTools.addin product for installed lane", () => {
  const installed = createSdkInstall();
  const appData = join(tempRoot, "roaming");
  setEnv("APPDATA", appData);

  expect(
    resolveSessionLaunchSpec(
      { lane: "dev", sourceRoot: checkoutRoot, installedRoot: null, rootPath: tempRoot },
      2026,
    ),
  ).toEqual({
    projectPaths: [join(checkoutRoot, "dotnet", "Pe.App", "Pe.App.csproj")],
  });

  expect(
    resolveSessionLaunchSpec(
      { lane: "installed", sourceRoot: null, installedRoot: installed, rootPath: installed },
      2026,
    ),
  ).toEqual({
    products: [
      {
        productId: "Pe.Tools",
        productSlug: "PeTools",
        sourceAddinPath: join(appData, "Autodesk", "Revit", "Addins", "2026", "PeTools.addin"),
      },
    ],
  });
});
