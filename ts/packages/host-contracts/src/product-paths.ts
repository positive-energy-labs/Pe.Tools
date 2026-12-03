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
import { execFile, execFileSync } from "node:child_process";
import { lstat, stat, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { lstatSync, statSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { filesystemPath, productPath, windowsPath } from "./windows-path.ts";
import { productIdentity, productPathNames } from "./contracts/product.ts";
import manifest from "../../../../product.payloads.json" with { type: "json" };
import { homesConfigSchema, type HomesConfig } from "./homes-config.ts";
import { createStateCache, stateValue, stateKind, type StoredFile } from "./kinds.ts";
export {
  homesConfigSchema,
  homesPatchSchema,
  homesStatusSchema,
  type HomesConfig,
  type HomesStatus,
} from "./homes-config.ts";

export const t3Payload = manifest.payloads.find(({ name }) => name === "t3")!;

const userShellFolders =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";

/** Claude owns its native install directory. Pea uses it only for executable discovery. */
export const nativeClaudeDirectory = () => filesystemPath.join(homedir(), ".local", "bin");

let cached: string | undefined;

/** Set only by the test global setup (`ts/tests/isolated-home`): the per-run temp root. */
export const testHomeRootVariable = "PE_TEST_HOME_ROOT";
export const isolatedEngineDiscovery = () =>
  Boolean(process.env[testHomeRootVariable] || process.env[productPathNames.productHomeVariable]);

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
export const homesConfigPath = (): string | undefined => homesConfigFile?.path;

/**
 * The file's current values, read on every call so a write from Settings applies at the next read.
 */
export function readHomesConfig(): HomesConfig {
  return homesCache ? (stateValue(homesCache.read()) ?? {}) : {};
}

export async function refreshHomesConfig(): Promise<HomesConfig> {
  return homesCache ? (stateValue(await homesCache.readAsync()) ?? {}) : {};
}

/** The path a dev run or a person named for a tier, and how: the override, then homes.json. Null: use the default. */
export function toldHome(
  tier: "user" | "firm",
): { path: string; found: "override" | "config" } | null {
  return toldHomeFrom(tier, readHomesConfig);
}

export const knownToldHome = (tier: "user" | "firm") =>
  toldHomeFrom(tier, () => {
    const result = homesCache?.read();
    return result?.kind === "ok" ? result.value : {};
  });

function toldHomeFrom(tier: "user" | "firm", config: () => HomesConfig) {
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

/** Cache-only user identity for a degraded async resolver; never guesses a Documents folder. */
export function knownUserRoot(): string | undefined {
  const { isAbsolute, join, relative, resolve } = filesystemPath;
  const root = knownToldHome("user")?.path ?? (cached && join(cached, productIdentity.productName));
  if (root && process.env[testHomeRootVariable]) {
    const away = relative(resolve(tmpdir()), root);
    if (away.startsWith("..") || isAbsolute(away))
      throw Error(`Test isolation: '${root}' is outside the temp directory.`);
  }
  return root;
}

/** `<Documents>\Pe.Tools` from the known folder, ignoring any override: the default user root. */
export function documentsUserRoot(): string {
  return filesystemPath.join((cached ??= resolveDocumentsPath()), productIdentity.productName);
}

export type HomeTier = "user" | "project" | "firm";
export type Home = { readonly tier: HomeTier; readonly root: string };

/** What one path is, read without following a link at that path. */
export type HomeEntry = "missing" | "directory" | "file" | "link" | "unreadable";

/** What the resolver reads from the machine. A test, and the fixture shared with C#, supply their own. */
export type HomeFacts = {
  /** The firm home rule: the folder is a directory, links followed. */
  readonly exists: (folder: string) => boolean;
  /** The entry at a path itself (a junction or symlink is `link`, never followed). */
  readonly entry: (path: string) => HomeEntry;
  /** The folder's canonical path with every link resolved; null when it cannot be resolved. */
  readonly real: (folder: string) => string | null;
};

const entryOf = (info: { isSymbolicLink(): boolean; isDirectory(): boolean }): HomeEntry =>
  info.isSymbolicLink() ? "link" : info.isDirectory() ? "directory" : "file";
const failedEntry = (error: unknown): HomeEntry =>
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
export type FirmHome = { readonly root: string | null; readonly looked: readonly string[] };

/** Settings, else the literal default. The environment path is retained for dev/test isolation. */
export function firmHome(facts: HomeFacts = machineFacts()): FirmHome {
  const root = toldHome("firm")?.path ?? defaultFirmHome;
  return { root: facts.exists(root) ? insideTestRoot(root) : null, looked: [root] };
}

export const noFirmHomeText = (_firm: Pick<FirmHome, "looked">): string =>
  "Set your firm home in Settings";

/**
 * The shared drive root, the base a project pointer is relative to (homes freeze shape 4): the
 * folder that holds `04 PE Software Files`, so the firm home's grandparent, configured or default.
 * Null when the firm home sits one folder below its drive: it has no grandparent.
 */
export function sharedDriveRoot(facts?: HomeFacts): string | null {
  return sharedDriveRootOf(firmHome(facts).root);
}

export function sharedDriveRootOf(firm: string | null): string | null {
  if (!firm) return null;
  const { dirname } = productPath(firm);
  const parent = dirname(firm);
  return dirname(parent) === parent ? null : dirname(parent);
}

/** A strict descendant expressed as a portable model pointer. */
export function portableProjectPath(root: string, project: string): string | null {
  const path = productPath(root);
  if (path !== productPath(project)) return null;
  const { isAbsolute, relative, sep } = path;
  const away = relative(root, project);
  if (isAbsolute(away) || away === ".." || away.startsWith(`..${sep}`)) return null;
  const segments = away.split(sep);
  if (segments.some((segment) => !stableProjectSegment(segment))) return null;
  return segments.join("/");
}

/**
 * One segment of a stored project pointer (homes freeze shape 4), the twin of C#
 * `ProductPathing.IsProjectPointer`, which the model blob also uses. Strict, with no trimming:
 * not empty; no control, format, surrogate, line or paragraph separator character anywhere; none
 * of `\ / : * ? " < > |`; no space separator at either end; no trailing dot (so not `.` or `..`).
 */
const stableProjectSegment = (segment: string) =>
  segment !== "" &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\\/:*?"<>|]/u.test(segment) &&
  !/^\p{Zs}|\p{Zs}$/u.test(segment) &&
  !segment.endsWith(".");

/** Why a pointer names no project home. The C# twin (`ProductPathing.ProjectHomeRefusal`) names the same set. */
export type ProjectHomeRefusal =
  | "no-pointer"
  | "no-firm-home"
  | "invalid-pointer"
  | "project-missing"
  | "outside-shared-root"
  | "child-file"
  | "child-link"
  | "child-unreadable"
  | "firm-alias";

/**
 * Whether a pointer names a project home. `root` is `<shared drive root>\<pointer>\Pe.Tools`;
 * `identity` is its canonical path (the real project folder plus `Pe.Tools`), which exists before
 * the child does and stays the same once it is created.
 */
export type ProjectHomeAcceptance =
  | { readonly kind: "bound"; readonly root: string; readonly identity: string }
  | { readonly kind: "refused"; readonly reason: ProjectHomeRefusal };

const refused = (reason: ProjectHomeRefusal): ProjectHomeAcceptance => ({
  kind: "refused",
  reason,
});
const samePath = (a: string, b: string) =>
  productPath(a) === windowsPath ? a.toLowerCase() === b.toLowerCase() : a === b;

/** The folders from the shared drive root down to the project folder, then `Pe.Tools`. */
function projectHomePaths(base: string, segments: readonly string[]): string[] {
  const { join } = productPath(base);
  const folders = segments.map((_, depth) => join(base, ...segments.slice(0, depth + 1)));
  return [...folders, join(base, ...segments, productIdentity.productName)];
}

/**
 * THE project-home rule (ADR 0064), the one owner every caller goes through: the picker before
 * the native pointer write, every read resolver, the settings write door and the settings
 * identity. The pointer is the only source of truth, and it is untrusted model data:
 * - it is a relative path of stable segments under the shared drive root (the firm home's grandparent);
 * - every folder from the root down to the project folder is a real directory, not a link;
 * - `Pe.Tools` is absent (the first write creates it) or a real directory, never a file, a link
 *   (dangling or not) or an unreadable entry;
 * - it is not the firm home, compared by resolved identity (real path), so a firm path that is a
 *   link to this `Pe.Tools`, or another spelling of it, is refused too.
 * Never throws: every failure is a named refusal.
 */
export function acceptProjectHome(
  pointer: string | null | undefined,
  firm: string | null,
  facts: Pick<HomeFacts, "entry" | "real">,
): ProjectHomeAcceptance {
  if (!pointer) return refused("no-pointer");
  const base = firm && sharedDriveRootOf(firm);
  if (!firm || !base) return refused("no-firm-home");
  const segments = pointer.split("/");
  if (segments.some((segment) => !stableProjectSegment(segment))) return refused("invalid-pointer");
  const paths = projectHomePaths(base, segments);
  const root = insideTestRoot(paths.at(-1)!);
  for (const folder of paths.slice(0, -1)) {
    const entry = facts.entry(folder);
    if (entry === "link") return refused("outside-shared-root");
    if (entry !== "directory") return refused("project-missing");
  }
  const child = facts.entry(root);
  if (child !== "missing" && child !== "directory") return refused(`child-${child}` as const);
  if (child === "directory") {
    const at = facts.real(root);
    if (!at) return refused("child-unreadable");
    // Two native real paths are canonical, so they compare exactly: lowercasing would merge
    // distinct directories (`Ä°` lowers to `i` + U+0307). An unresolvable firm falls back to the two
    // configured spellings, never a resolved path against a configured one (forms differ: `\\?\`).
    const firmAt = facts.real(firm);
    if (firmAt ? at === firmAt : samePath(root, firm)) return refused("firm-alias");
  } else if (samePath(root, firm)) return refused("firm-alias");
  const folder = facts.real(productPath(root).dirname(root));
  if (!folder) return refused("project-missing");
  return {
    kind: "bound",
    root,
    identity: productPath(folder).join(folder, productIdentity.productName),
  };
}

/** What a person reads when {@link acceptProjectHome} refuses `pointer`: the picker and every reader. */
export function projectHomeRefusalText(
  reason: ProjectHomeRefusal,
  pointer?: string | null,
): string {
  const named = `No project home: the model names "${pointer}"`;
  switch (reason) {
    case "no-pointer":
      return "No project home: this model names none, or no model is the target.";
    case "no-firm-home":
      return `${named} relative to the shared drive root, which cannot be resolved because no firm home was found.`;
    case "invalid-pointer":
      return `${named}, which is not a folder path under the shared drive root.`;
    case "project-missing":
      return `${named}, and no such project folder exists under the shared drive root.`;
    case "outside-shared-root":
      return `${named}, and a link on the way leads out of the shared drive root.`;
    case "child-file":
    case "child-link":
    case "child-unreadable":
      return `${named}, and its ${productIdentity.productName} entry is ${{ "child-file": "a file", "child-link": "a link", "child-unreadable": "unreadable" }[reason]}; it must be a plain folder or absent.`;
    case "firm-alias":
      return `${named}, and its ${productIdentity.productName} folder is the firm home.`;
  }
}

/** {@link acceptProjectHome} against this machine, with the firm home as resolved now. */
export const projectHomeAcceptance = (
  pointer: string | null | undefined,
  facts?: HomeFacts,
): ProjectHomeAcceptance =>
  acceptProjectHome(pointer, firmHome(facts).root, facts ?? machineFacts());

/**
 * {@link acceptProjectHome} with the same facts as {@link machineFacts} (`lstat` for an entry, the
 * native real path for a folder), read asynchronously first for every path the rule may ask about.
 */
export async function acceptProjectHomeAsync(
  pointer: string | null | undefined,
  firm: string | null,
): Promise<ProjectHomeAcceptance> {
  const base = firm && sharedDriveRootOf(firm);
  const segments = pointer?.split("/") ?? [];
  const paths =
    pointer && firm && base && segments.every(stableProjectSegment)
      ? [...projectHomePaths(base, segments), firm]
      : [];
  const read = await Promise.all(
    paths.map(
      async (path) =>
        [
          path,
          {
            entry: await lstat(path).then(entryOf, failedEntry),
            real: await realpath(path).catch(() => null),
          },
        ] as const,
    ),
  );
  const known = new Map(read);
  return acceptProjectHome(pointer, firm, {
    entry: (path) => known.get(path)?.entry ?? "missing",
    real: (path) => known.get(path)?.real ?? null,
  });
}

/** The project home a model's pointer names, or null; see {@link acceptProjectHome}. */
export function projectHome(pointer: string | null | undefined, facts?: HomeFacts): string | null {
  const accepted = projectHomeAcceptance(pointer, facts);
  return accepted.kind === "bound" ? accepted.root : null;
}

/** Cold document binding uses the already resolved firm home; it never probes drives. */
export async function resolveProjectHome(
  pointer: string,
  firm: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  const accepted = await acceptProjectHomeAsync(pointer, firm);
  signal?.throwIfAborted();
  return accepted.kind === "bound" ? accepted.root : null;
}

export type HomesInput = {
  /** `data.path` of the target document's project-home blob; absent or unusable is unbound. */
  readonly pointer?: string | null;
  /** Replaces the machine's facts (tests, the shared fixture). */
  readonly facts?: HomeFacts;
};

/** The home list: user, the target document's project home, firm. A pod id is unique across it. */
export function homes(input: HomesInput = {}): Home[] {
  const project = projectHome(input.pointer, input.facts);
  const firm = firmHome(input.facts).root;
  return [
    { tier: "user", root: userRoot() },
    ...(project ? [{ tier: "project" as const, root: project }] : []),
    ...(firm ? [{ tier: "firm" as const, root: firm }] : []),
  ];
}

/** How a home was found. */
export type HomeFound = "documents" | "override" | "config" | "pointer" | "default";
export type FoundHome = Home & { readonly found: HomeFound };

/** The home list with how each was found, and the firm home's absence in words when there is none. */
export function homesFound(input: HomesInput = {}): {
  homes: FoundHome[];
  firmNotice: string | null;
} {
  const found = (tier: HomeTier): HomeFound =>
    tier === "project"
      ? "pointer"
      : (toldHome(tier)?.found ?? (tier === "user" ? "documents" : "default"));
  const firm = firmHome(input.facts);
  return {
    homes: homes(input).map((home) => ({ ...home, found: found(home.tier) })),
    firmNotice: firm.root ? null : noFirmHomeText(firm),
  };
}

/** What the host log says about homes at start: one line per home, and one for a firm home not found. */
export const homeLogLines = (found = homesFound()): string[] => [
  ...found.homes.map((home) => `Home ${home.tier}: ${home.root} (found by ${home.found})`),
  ...(found.firmNotice ? [found.firmNotice] : []),
];

/** One content folder (`Pods`, `Pages`, `Catalogs`) in every home, in list order. */
export const homeDirs = (name: string, input?: HomesInput): string[] =>
  homes(input).map((home) => productPath(home.root).join(home.root, name));

/** Async machine read for long-lived owners. Never probes the network on a request's stack. */
export type ResolveHomesOptions = {
  signal?: AbortSignal;
  onUser?: (root: string) => void;
  onFirm?: (firm: FirmHome) => void;
  onPending?: (paths: readonly string[]) => void;
};
const missingHomePath = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

export async function resolveHomes(
  pointers: readonly string[] = [],
  options: ResolveHomesOptions = {},
): Promise<Map<string, Home[]>> {
  const pending = new Set<string>();
  const track = async <T>(path: string, read: () => Promise<T>): Promise<T> => {
    options.signal?.throwIfAborted();
    pending.add(path);
    options.onPending?.([...pending]);
    try {
      const value = await read();
      options.signal?.throwIfAborted();
      return value;
    } finally {
      pending.delete(path);
      options.onPending?.([...pending]);
    }
  };
  const check = async (path: string) => {
    if (process.env[testHomeRootVariable]) {
      const { isAbsolute, relative, resolve } = filesystemPath;
      const temp = await realpath(tmpdir());
      if (
        ![tmpdir(), temp].some((root) => {
          const away = relative(resolve(root), resolve(path));
          return !away.startsWith("..") && !isAbsolute(away);
        })
      )
        throw Error(`Test isolation: '${path}' is outside the temp directory.`);
    }
    return path;
  };
  const config =
    process.env[productPathNames.productHomeVariable]?.trim() &&
    process.env[productPathNames.sharedRootVariable]?.trim()
      ? {}
      : await refreshHomesConfig();
  const override = toldHomeFrom("user", () => config)?.path;
  if (!override && !cached) {
    cached =
      process.platform === "win32"
        ? parseDocumentsKnownFolder(
            (
              await track("Documents known folder (reg.exe)", () =>
                promisify(execFile)("reg.exe", ["query", userShellFolders, "/v", "Personal"], {
                  encoding: "utf8",
                  windowsHide: true,
                  signal: options.signal,
                }),
              )
            ).stdout,
            process.env,
          )
        : filesystemPath.join(homedir(), "Documents");
  }
  const userPath = override ?? (cached && filesystemPath.join(cached, productIdentity.productName));
  if (!userPath) throw Error("Documents known folder unreadable");
  const user = await check(userPath);
  options.onUser?.(user);
  const root = toldHomeFrom("firm", () => config)?.path ?? defaultFirmHome;
  const present =
    process.env[testHomeRootVariable] && root === defaultFirmHome
      ? false
      : // Any stat failure is "no firm home", as in the sync resolver and the C# twin: a drive that errors is not a firm home.
        await track(root, () =>
          stat(root).then(
            (info) => info.isDirectory(),
            () => false,
          ),
        );
  const firm = present ? await check(root) : null;
  const firmReport: FirmHome = { root: firm, looked: [root] };
  options.onFirm?.(firmReport);
  const result = new Map<string, Home[]>();
  await Promise.all(
    ["", ...pointers].map(async (pointer) => {
      const accepted =
        pointer && firm
          ? await track(productPath(firm).join(sharedDriveRootOf(firm) ?? firm, pointer), () =>
              acceptProjectHomeAsync(pointer, firm),
            )
          : null;
      const project = accepted?.kind === "bound" ? await check(accepted.root) : null;
      result.set(pointer, [
        { tier: "user", root: user },
        ...(project ? [{ tier: "project" as const, root: project }] : []),
        ...(firm ? [{ tier: "firm" as const, root: firm }] : []),
      ]);
    }),
  );
  return result;
}

/** The firm home's tiered values, `<firm>\Settings`; null without a firm home. */
export function firmSettingsDir(facts?: HomeFacts): string | null {
  const firm = firmHome(facts).root;
  return firm && productPath(firm).join(firm, productPathNames.homeSettingsDirectoryName);
}

/** The firm key file, `<firm>\keys.json`; null without a firm home. */
export function firmKeysPath(facts?: HomeFacts): string | null {
  const firm = firmHome(facts).root;
  return firm && productPath(firm).join(firm, productPathNames.keysFileName);
}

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
