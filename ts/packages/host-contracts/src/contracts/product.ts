import { payload, productIdentity as generatedIdentity } from "../vendor/generated/product.g.ts";
export const HOST_RUNTIME_SERVICE_HEADER = "x-pe-runtime-service";
export const HOST_RUNTIME_SERVICE_QUERY = "peRuntimeService";
export const HOST_CONTEXT_HEADER = "x-pe-context";
export const PE_MCP_PATH = "/pe/mcp";
export const PE_SIGN_IN_PATH = "/pe/sign-in";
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
  productHomeVariable: "PE_TOOLS_PRODUCT_HOME",
  sharedRootVariable: "PE_TOOLS_SHARED_ROOT",
  homesConfigFileName: "homes.json",
  catalogsDirectoryName: "Catalogs",
  homeSettingsDirectoryName: "Settings",
  keysFileName: "keys.json",
  runsDirectoryName: "Runs",
  podlessRunsDirectoryName: "_no-pod",
  moduleOutputDirectoryName: "_modules",
  blobsDirectoryName: "Blobs",
  derivedDirectoryName: "Derived",
  localStateDirectoryName: ".local-state",
  installManifestFileName: "product.install.json",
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
  machinePropsFileName: "PeScripts.props",
  vsCodeDirectoryName: ".vscode",
  vsCodeSettingsFileName: "settings.json",
} as const;
