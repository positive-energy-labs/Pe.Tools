import type { FirmHome, HomeEntry, HomeFacts } from "../homes.ts";
/**
 * The ONE content-home resolver (ADR 0037). Host, mcps, and runtime import this; nobody keeps a
 * copy, and the Revit side (`ProductPathing`) and PowerShell (`tools/product-paths.ps1`) read the
 * same names.
 *
 * User and firm homes come from Settings (`homes.json`), with dev/test environment isolation.
 * The user default is the Documents known folder. The firm default is one literal folder,
 * accepted only when it exists. The project home is the folder the target document's pointer
 * names, accepted only when that project folder exists; no file inside it decides.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { productIdentity, productPathNames } from "../contracts/product.ts";
import { homesConfigSchema, type HomesConfig } from "../homes-config.ts";
import { createStateCache, stateKind, stateValue, type StoredFile } from "./kinds.ts";
import { filesystemPath, productPath } from "./windows-path.ts";

export const userShellFolders =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";

let documentsFolder: string | undefined;

/** Set only by the test global setup (`ts/tests/isolated-home`): the per-run temp root. */
export const testHomeRootVariable = "PE_TEST_HOME_ROOT";

/**
 * Fixture isolation tripwire. Under a test run (the marker is set) no product path may resolve
 * outside the OS temp directory: a test that reached the owner's real home fails where it resolved,
 * not after it wrote there. Outside tests this is the identity function.
 */
export function insideTestRoot(path: string): string {
  if (!process.env[testHomeRootVariable]) return path;
  const { isAbsolute, relative, resolve } = filesystemPath;
  const inside = [tmpdir(), realpathSync(tmpdir())].some((root) => {
    const away = relative(resolve(root), resolve(path));
    return !away.startsWith("..") && !isAbsolute(away);
  });
  if (!inside)
    throw new Error(
      `Test isolation: '${path}' is outside the temp directory. Set ${productPathNames.productHomeVariable} (and LOCALAPPDATA) to a temp dir.`,
    );
  return path;
}

export const homesConfigKind = stateKind({
  schema: homesConfigSchema,
  place: () => "Content homes",
  segments: () => [productPathNames.homesConfigFileName],
  empty: () => ({}),
});
let homesConfigFile: StoredFile<HomesConfig, "state"> | undefined;
let homesCache: ReturnType<typeof makeHomesCache> | undefined;
const makeHomesCache = (file: StoredFile<HomesConfig, "state">) =>
  createStateCache(file, (value) => value);

/**
 * Name this process's `state\homes.json`. `productRoot` calls it once it knows the state root, so
 * every process that knows its owner reads the same file; before that, no file is read.
 */
export function useHomesConfig(file: typeof homesConfigFile): typeof homesConfigFile {
  if (file) insideTestRoot(file.path);
  const previous = homesConfigFile;
  homesConfigFile = file;
  if (previous !== file) homesCache = file && makeHomesCache(file);
  return previous;
}

/** Reads the process's bound homes.json using the same cached state for sync and async callers. */
export const homesConfig = {
  path: (): string | undefined => homesConfigFile?.path,
  read: (): HomesConfig => (homesCache ? (stateValue(homesCache.read()) ?? {}) : {}),
  async refresh(): Promise<HomesConfig> {
    return homesCache ? (stateValue(await homesCache.readAsync()) ?? {}) : {};
  },
  known(): HomesConfig {
    const result = homesCache?.read();
    return result?.kind === "ok" ? result.value : {};
  },
};

/** The configured override, then homes.json. An absent value uses the default. */
export function toldHome(
  tier: "user" | "firm",
  config: () => HomesConfig = homesConfig.read,
): { path: string; found: "override" | "config" } | null {
  const variable =
    tier === "user" ? productPathNames.productHomeVariable : productPathNames.sharedRootVariable;
  const env = process.env[variable]?.trim();
  if (env) return { path: productPath(env).resolve(env), found: "override" as const };
  const chosen = config()[tier];
  return chosen ? { path: productPath(chosen).resolve(chosen), found: "config" as const } : null;
}

/** The user home: always present. The Documents lookup is cached per process. */
export function userRoot(): string {
  return insideTestRoot(toldHome("user")?.path ?? documentsUserRoot());
}

/** The process shares the Documents result between its sync and async home lookups. */
export const documentsHome = {
  resolve: () =>
    filesystemPath.join((documentsFolder ??= resolveDocumentsPath()), productIdentity.productName),
  known: () => documentsFolder && filesystemPath.join(documentsFolder, productIdentity.productName),
  async warm(load: () => Promise<string>) {
    if (!documentsFolder) documentsFolder = await load();
  },
};

/** Default user root from the known folder, ignoring configured overrides. */
export function documentsUserRoot(): string {
  return documentsHome.resolve();
}

export const entryOf = (info: { isSymbolicLink(): boolean; isDirectory(): boolean }): HomeEntry =>
  info.isSymbolicLink() ? "link" : info.isDirectory() ? "directory" : "file";
export const failedEntry = (error: unknown): HomeEntry =>
  missingHomePath(error) ? "missing" : "unreadable";

export const machineFacts = (): HomeFacts => ({
  exists: (folder) => {
    // Test runs never read the person's firm default. Inject facts to exercise that branch.
    if (process.env[testHomeRootVariable] && folder === defaultFirmHome) return false;
    try {
      return statSync(folder).isDirectory();
    } catch {
      return false;
    }
  },
  entry: (path) => {
    try {
      return entryOf(lstatSync(path));
    } catch (error) {
      return failedEntry(error);
    }
  },
  real: (folder) => {
    try {
      return realpathSync.native(folder);
    } catch {
      return null;
    }
  },
});

export const defaultFirmHome = String.raw`G:\Shared drives\PE Team Folder\04 PE Software Files\Pe.Tools`;
/** Settings, else the literal default. The environment path is retained for dev/test isolation. */
export function firmHome(facts: HomeFacts = machineFacts()): FirmHome {
  const root = toldHome("firm")?.path ?? defaultFirmHome;
  return { root: facts.exists(root) ? insideTestRoot(root) : null, looked: [root] };
}

export const noFirmHomeText = (_firm: Pick<FirmHome, "looked">): string =>
  "Set your firm home in Settings";

/** Async machine read for long-lived owners. Never probes the network on a request's stack. */
const missingHomePath = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

function resolveDocumentsPath(): string {
  if (process.platform !== "win32") return filesystemPath.join(homedir(), "Documents");
  // reg.exe, not powershell.exe: no shell, no profile, no 1 second budget to lose. The raw
  // REG_EXPAND_SZ still carries the redirection; PowerShell's GetFolderPath cost ~700ms and a
  // timeout there is indistinguishable from "no redirection".
  let output: string;
  try {
    output = execFileSync("reg.exe", ["query", userShellFolders, "/v", "Personal"], {
      encoding: "utf8",
      windowsHide: true,
    });
  } catch (error) {
    throw new Error(
      `Documents known folder unreadable: reg query '${userShellFolders}' /v Personal failed (${String(error)}). Set ${productPathNames.productHomeVariable} to name the product home explicitly.`,
    );
  }
  return parseDocumentsKnownFolder(output, process.env);
}

/**
 * Pure half, so the OneDrive-redirected case is a deterministic test rather than a machine.
 * `reg query` prints `    Personal    REG_EXPAND_SZ    %USERPROFILE%\OneDrive\Documents`.
 */
export function parseDocumentsKnownFolder(
  regQueryOutput: string,
  env: Record<string, string | undefined>,
): string {
  const folder = /^\s*Personal\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(regQueryOutput)?.[1];
  if (!folder)
    throw new Error(`Documents known folder unreadable: no Personal value in:\n${regQueryOutput}`);
  return folder.replace(/%([^%]+)%/g, (_whole, name: string) => {
    const value = env[name] ?? env[name.toUpperCase()];
    if (!value) throw new Error(`Documents known folder names undefined variable '${name}'.`);
    return value;
  });
}
