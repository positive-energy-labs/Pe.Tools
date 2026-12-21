import type { FirmHome, HomeEntry, HomeFacts } from "../homes.ts";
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

export const testHomeRootVariable = "PE_TEST_HOME_ROOT";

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

export function useHomesConfig(file: typeof homesConfigFile): typeof homesConfigFile {
  if (file) insideTestRoot(file.path);
  const previous = homesConfigFile;
  homesConfigFile = file;
  if (previous !== file) homesCache = file && makeHomesCache(file);
  return previous;
}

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

export const documentsHome = {
  resolve: () =>
    filesystemPath.join((documentsFolder ??= resolveDocumentsPath()), productIdentity.productName),
  known: () => documentsFolder && filesystemPath.join(documentsFolder, productIdentity.productName),
  async warm(load: () => Promise<string>) {
    if (!documentsFolder) documentsFolder = await load();
  },
};

export function documentsUserRoot(): string {
  return documentsHome.resolve();
}

export const entryOf = (info: { isSymbolicLink(): boolean; isDirectory(): boolean }): HomeEntry =>
  info.isSymbolicLink() ? "link" : info.isDirectory() ? "directory" : "file";
export const failedEntry = (error: unknown): HomeEntry =>
  missingHomePath(error) ? "missing" : "unreadable";

export const machineFacts = (): HomeFacts => ({
  exists: (folder) => {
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
export function firmHome(facts: HomeFacts = machineFacts()): FirmHome {
  const root = toldHome("firm")?.path ?? defaultFirmHome;
  return { root: facts.exists(root) ? insideTestRoot(root) : null, looked: [root] };
}

export const noFirmHomeText = (_firm: Pick<FirmHome, "looked">): string =>
  "Set your firm home in Settings";

const missingHomePath = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

function resolveDocumentsPath(): string {
  if (process.platform !== "win32") return filesystemPath.join(homedir(), "Documents");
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
