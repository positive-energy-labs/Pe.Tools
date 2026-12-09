// Product identity and the installed layout are SDK-generated from product.payloads.json
// (vendor/generated/product.g.ts). This file holds only what the manifest does not declare:
// product-owned path names, transport env vars, and scripting identity.

import { payload, productIdentity as generatedIdentity } from "../vendor/generated/product.g.ts";
export const HOST_RUNTIME_SERVICE_HEADER = "x-pe-runtime-service";
export const HOST_RUNTIME_SERVICE_QUERY = "peRuntimeService";
/** A host-minted caller context token (ADR 0017 D2); the host derives the principal from it. */
export const HOST_CONTEXT_HEADER = "x-pe-context";
/**
 * Pea's MCP door. `/mcp` on the same listener is T3's own; Pe never serves or claims it.
 */
export const PE_MCP_PATH = "/pe/mcp";
/**
 * Pe's sign-in door: a direct loopback, same-origin navigation lands on T3's embedded conversation
 * (or a same-origin `next`) holding T3's owner session cookie. Anything else lands without one.
 */
export const PE_SIGN_IN_PATH = "/pe/sign-in";
/**
 * The engine's id for the tool call a T3-bound Pea request belongs to. It labels the call within
 * the run T3's bearer already proves, and the host reads it for no other caller.
 */
export const HOST_ENGINE_CALL_HEADER = "x-pe-engine-call";
/** The env var a harness child and its shell carry their context token in. */
export const HOST_CONTEXT_VARIABLE = "PE_CONTEXT";
export { productInstallLayout } from "../vendor/generated/product.g.ts";

export const productIdentity = {
  ...generatedIdentity,
  userVisibleProductName: "Pe.Tools",
} as const;

export const productPathNames = {
  stateDirectoryName: "state",
  logsDirectoryName: "logs",
  cacheDirectoryName: "cache",
  preferencesFileName: "preferences.json",
  podsDirectoryName: "Pods",
  pagesDirectoryName: "Pages",
  settingsDirectoryName: "settings",
  assetsDirectoryName: "assets",
  globalDirectoryName: "Global",
  agentInstructionsFileName: "AGENTS.md",
  readmeFileName: "README.md",
  podManifestFileName: "pod.json",
  hostLogFileName: "host.log.txt",
  revitAppLogFileName: "revit.log.txt",
  /** The one override for the whole product home; host, Pea and Revit read it identically. */
  productHomeVariable: "PE_TOOLS_PRODUCT_HOME",
  /** Dev override that names the firm home for dev/test isolation; a shipped machine reads `homes.json`, else checks the literal default folder. */
  sharedRootVariable: "PE_TOOLS_SHARED_ROOT",
  /** Under the machine state root's `state` folder: the firm and user homes chosen in Settings. */
  homesConfigFileName: "homes.json",
  catalogsDirectoryName: "Catalogs",
  /**
   * A home's tiered values, `Settings/<owner>.json`. Not `settingsDirectoryName`: that is a pod's
   * own lower-case member folder, and the two never share a parent.
   */
  homeSettingsDirectoryName: "Settings",
  /** The firm home's key file. */
  keysFileName: "keys.json",
  /** Under the machine state root's `state` folder (homes freeze shape 7). */
  runsDirectoryName: "Runs",
  /** The `Runs` segment for a run no pod owns; a pod id cannot start with an underscore. */
  podlessRunsDirectoryName: "_no-pod",
  /** The `Runs` segment for per-module task output, reserved like `_no-pod`. */
  moduleOutputDirectoryName: "_modules",
  blobsDirectoryName: "Blobs",
  /** Write-once derived files, in a project home and under the machine's `state` folder (ADR 0037 rule 6). */
  derivedDirectoryName: "Derived",
  /** Under an override, machine-local state, logs and service files live in `<home>\.local-state`. */
  localStateDirectoryName: ".local-state",
} as const;

const hostService = payload("VersionedApp", "host")?.service;
if (!hostService?.health || !hostService.shutdown || !hostService.preferredPort)
  throw new Error("product.payloads.json declares no complete host service block");

type RoutePath = `/${string}`;
const routePath = (value: string): RoutePath => {
  if (!value.startsWith("/")) throw new Error(`host service route must start with '/': ${value}`);
  return value as RoutePath;
};

export const hostProcessIdentity = {
  serviceName: "host",
  serviceNameVariable: "PE_TOOLS_HOST_SERVICE_NAME",
  healthPath: routePath(hostService.health),
  shutdownPath: routePath(hostService.shutdown),
  frontendBaseUrlVariable: "PE_TOOLS_FRONTEND_BASE_URL",
  hostBaseUrlVariable: "PE_TOOLS_HOST_BASE_URL",
  hostExecutablePathVariable: "PE_TOOLS_HOST_EXECUTABLE_PATH",
  defaultFrontendBaseUrl: "http://localhost:5150",
  defaultHostBaseUrl: `http://127.0.0.1:${hostService.preferredPort}`,
} as const;

export const scriptingWorkspaceIdentity = {
  defaultWorkspaceKey: "default",
  projectFileName: "PeScripts.csproj",
  agentInstructionsFileName: "AGENTS.md",
  readmeFileName: "README.md",
  podManifestFileName: "pod.json",
  sourceDirectoryName: "src",
  sampleScriptFileName: "SampleScript.cs",
  /** The per-machine props file a pod project imports; it lives outside every home. */
  machinePropsFileName: "PeScripts.props",
  vsCodeDirectoryName: ".vscode",
  vsCodeSettingsFileName: "settings.json",
} as const;
