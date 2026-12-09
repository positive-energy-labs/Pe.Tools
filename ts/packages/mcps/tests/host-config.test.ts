import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, test, vi } from "vite-plus/test";
import { checkoutRootFrom, sourceHostServiceName } from "@pe/host-contracts/service-identity";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { discoverHostBaseUrl, resolveLaneAndRoot } from "../src/shared/host-config.ts";
import type { ServiceHostHandle } from "@pe/host-contracts/pe-service-host";
import { contextFetch } from "@pe/runtime/context";
import { resolveRuntimeOwner } from "@pe/runtime/runtime-owner";
import { claimFixtureHost } from "./runtime-host-fixture.ts";

const executable = process.execPath;
const originalScript = process.argv[1];

let appBase: string;
let host: ServiceHostHandle | undefined;
const sourceRoot = checkoutRootFrom(import.meta.dirname)!;
beforeEach(() => {
  appBase = mkdtempSync(join(tmpdir(), "pe-runtime-discovery-"));
  vi.stubEnv("LOCALAPPDATA", appBase);
  // A dev checkout keeps its state in the checkout; an isolated home keeps this file's receipts in temp.
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", join(appBase, "home"));
  vi.stubEnv("PE_LANE", "dev");
  vi.stubEnv("PE_TOOLS_SOURCE_ROOT", "");
  vi.stubEnv("PE_TOOLS_HOST_BASE_URL", "");
  vi.stubEnv("PE_TOOLS_HOST_SERVICE_NAME", "");
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", "");
});
afterEach(async () => {
  try {
    await host?.release();
  } finally {
    host = undefined;
    process.execPath = executable;
    process.argv[1] = originalScript!;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(appBase, { recursive: true, force: true });
  }
});

/** An SDK install under the stubbed LOCALAPPDATA: its manifest names the root shared Node owns. */
function sdkInstall(): string {
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", ""); // an installed runtime refuses a home override
  const root = join(appBase, "Positive Energy", "Pe.Tools");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "product.payloads.json"),
    JSON.stringify({ product: "Pe.Tools", vendor: "Positive Energy" }),
  );
  return root;
}

function enterInstalledApp(installed: string, role: "host" | "pea") {
  vi.stubEnv("PE_LANE", "installed");
  process.execPath = join(installed, productInstallLayout["LooseFiles:runtime"], "node.exe");
  if (role === "host") {
    process.argv[1] = join(installed, productInstallLayout["LooseFiles:t3"], "dist", "bin.mjs");
    vi.stubEnv("T3CODE_PLUGIN_ENTRY", join(installed, "bin", "host", "pe-plugin.mjs"));
  } else {
    process.argv[1] = join(installed, "bin", "pea", "main.mjs");
    vi.stubEnv("T3CODE_PLUGIN_ENTRY", "");
  }
}

test.each(["host", "pea"] as const)(
  "canonical installed %s on shared Node resolves the same installed owner",
  (role) => {
    const installed = sdkInstall();
    enterInstalledApp(installed, role);
    expect(resolveLaneAndRoot()).toEqual({
      lane: "installed",
      sourceRoot: null,
      serviceName: "host",
      installedRoot: installed,
    });
  },
);

test("copied node.exe outside an SDK install never authorizes installed context", () => {
  vi.stubEnv("PE_LANE", "installed");
  process.execPath = join(appBase, "node.exe");
  process.argv[1] = join(appBase, "main.mjs");
  expect(() => resolveLaneAndRoot()).toThrow(/requires the shared Node from its SDK install/i);
});

test("installed shared Node executing a copied script outside its SDK install refuses", () => {
  const installed = sdkInstall();
  vi.stubEnv("PE_LANE", "installed");
  process.execPath = join(installed, productInstallLayout["LooseFiles:runtime"], "node.exe");
  process.argv[1] = join(appBase, "copied", "main.mjs");
  expect(() => resolveLaneAndRoot()).toThrow(/must execute an app from its SDK install/i);
});

test("dev Node cannot claim installed even with canonical installed script and plugin spelling", () => {
  const installed = sdkInstall();
  vi.stubEnv("PE_LANE", "installed");
  process.execPath = executable;
  process.argv[1] = join(installed, productInstallLayout["LooseFiles:t3"], "dist", "bin.mjs");
  vi.stubEnv("T3CODE_PLUGIN_ENTRY", join(installed, "bin", "host", "pe-plugin.mjs"));
  expect(() => resolveLaneAndRoot()).toThrow(/requires the shared Node from its SDK install/i);
});

test("installed host contextFetch stamps its canonical installed owner", async () => {
  enterInstalledApp(sdkInstall(), "host");
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
  await contextFetch("http://127.0.0.1:19999/host/status");
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("x-pe-runtime-service")).toBe("host");
});
async function receipt({
  lane = "dev",
  sourceRoot: checkout = sourceRoot,
}: {
  lane?: "dev" | "installed";
  sourceRoot?: string | null;
} = {}) {
  const owner = resolveRuntimeOwner();
  host = await claimFixtureHost(owner.rootPath, {
    name: owner.serviceName,
    port: 19999,
    lane,
    sourceRoot: checkout ?? undefined,
  });
}

function fakeCheckout(): string {
  const root = mkdtempSync(join(tmpdir(), "pe-host-config-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "Pe.Tools.slnx"), "");
  mkdirSync(join(root, "ts", "deep"), { recursive: true });
  return root;
}

test("unknown URL hosts refuse without a service receipt", () => {
  expect(() => discoverHostBaseUrl("http://127.0.0.1:9999")).toThrow(/verified service/);
  expect(() => discoverHostBaseUrl("https://example.test")).toThrow(/verified service/);
});

test("checkout CLI refuses installed and other checkout selectors", () => {
  expect(() => discoverHostBaseUrl("installed")).toThrow(/checkout CLI/);
  expect(() => discoverHostBaseUrl(fakeCheckout())).toThrow(/Runtime checkout/);
});
test("same checkout receipt accepts only its exact URL or checkout selector", async () => {
  await receipt();
  for (const selection of [undefined, "dev", sourceRoot, "http://127.0.0.1:19999"])
    expect(discoverHostBaseUrl(selection)).toBe("http://127.0.0.1:19999");
  expect(() => discoverHostBaseUrl("http://127.0.0.1:5180")).toThrow(/verified service/);
});
test.each([
  { lane: "installed" },
  { sourceRoot: "C:/other-checkout" },
  { sourceRoot: null },
] as const)("wrong/unknown receipt %j refuses", async (patch) => {
  await receipt(patch);
  expect(() => discoverHostBaseUrl()).toThrow(/Runtime/);
});
test("source-root spawn plumbing cannot relabel another checkout", () => {
  vi.stubEnv("PE_TOOLS_SOURCE_ROOT", fakeCheckout());
  expect(() => discoverHostBaseUrl()).toThrow(/Runtime checkout/);
});
test("source code cannot relabel itself installed", () => {
  vi.stubEnv("PE_LANE", "installed");
  expect(() => discoverHostBaseUrl()).toThrow(/requires the shared Node from its SDK install/i);
});

test("configured capability suffix remains pinned to the actual checkout", () => {
  const base = sourceHostServiceName(sourceRoot);
  vi.stubEnv("PE_TOOLS_HOST_SERVICE_NAME", `${base}-no-revit`);
  expect(resolveLaneAndRoot().serviceName).toBe(`${base}-no-revit`);
  vi.stubEnv("PE_TOOLS_HOST_SERVICE_NAME", "host-source-other-no-revit");
  expect(() => resolveLaneAndRoot()).toThrow("does not belong");
});
