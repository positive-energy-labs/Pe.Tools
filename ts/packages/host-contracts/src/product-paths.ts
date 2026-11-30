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
import { stat, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { readFileSync, statSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import { productIdentity, productPathNames } from "./contracts/product.ts";
import manifest from "../../../../product.payloads.json" with { type: "json" };
import { homesConfigSchema, type HomesConfig } from "./homes-config.ts";
export {
  homesConfigSchema,
  homesStatusSchema,
  type HomesConfig,
  type HomesStatus,
} from "./homes-config.ts";

export const t3Payload = manifest.payloads.find(({ name }) => name === "t3")!;

const userShellFolders =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";

let cached: string | undefined;

/** Set only by the test global setup (`ts/tests/isolated-home`): the per-run temp root. */
export const testHomeRootVariable = "PE_TEST_HOME_ROOT";

/**
 * Fixture isolation tripwire. Under a test run (the marker is set) no product path may resolve
 * outside the OS temp directory: a test that reached the owner's real home fails where it resolved,
 * not after it wrote there. Outside tests this is the identity function.
 */
export function insideTestRoot(path: string): string {
  if (!process.env[testHomeRootVariable]) return path;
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

let homesConfigFile: string | undefined;

/**
 * Name this process's `state\homes.json`. `productRoot` calls it once it knows the state root, so
 * every process that knows its owner reads the same file; before that, no file is read.
 */
export function useHomesConfig(path: string | undefined): void {
  homesConfigFile = path;
}
export const homesConfigPath = (): string | undefined => homesConfigFile;

/**
 * The file's values, read on every call (a write from Settings applies at the next read). Absent is
 * `{}`. A file that does not parse is not used, and `error` says why; Settings shows it and its write
 * replaces it.
 */
export function readHomesConfig(): { config: HomesConfig; error: string | null } {
  if (!homesConfigFile) return { config: {}, error: null };
  let text: string;
  try {
    text = readFileSync(insideTestRoot(homesConfigFile), "utf8");
  } catch (error) {
    return missingHomePath(error)
      ? { config: {}, error: null }
      : { config: {}, error: String(error) };
  }
  try {
    const parsed = homesConfigSchema.safeParse(JSON.parse(text.replace(/^\uFEFF/, "")));
    return parsed.success
      ? { config: parsed.data, error: null }
      : {
          config: {},
          error: `${homesConfigFile} is not {"firm"?: path, "user"?: path}: ${parsed.error.message}`,
        };
  } catch (error) {
    return { config: {}, error: `${homesConfigFile} is not JSON: ${String(error)}` };
  }
}

/** The path a dev run or a person named for a tier, and how: the override, then homes.json. Null: use the default. */
export function toldHome(
  tier: "user" | "firm",
): { path: string; found: "override" | "config" } | null {
  const variable =
    tier === "user" ? productPathNames.productHomeVariable : productPathNames.sharedRootVariable;
  const env = process.env[variable]?.trim();
  if (env) return { path: resolve(env), found: "override" };
  const chosen = readHomesConfig().config[tier];
  return chosen ? { path: resolve(chosen), found: "config" } : null;
}

/** The user home: always present. The Documents lookup is cached per process. */
export function userRoot(): string {
  return insideTestRoot(toldHome("user")?.path ?? documentsUserRoot());
}

/** Cache-only user identity for a degraded async resolver; never guesses a Documents folder. */
export function knownUserRoot(): string | undefined {
  const root = toldHome("user")?.path ?? (cached && join(cached, productIdentity.productName));
  if (root && process.env[testHomeRootVariable]) {
    const away = relative(resolve(tmpdir()), root);
    if (away.startsWith("..") || isAbsolute(away))
      throw Error(`Test isolation: '${root}' is outside the temp directory.`);
  }
  return root;
}

/** `<Documents>\Pe.Tools` from the known folder, ignoring any override: the default user root. */
export function documentsUserRoot(): string {
  return join((cached ??= resolveDocumentsPath()), productIdentity.productName);
}

export type HomeTier = "user" | "project" | "firm";
export type Home = { readonly tier: HomeTier; readonly root: string };

/** What the resolver reads from the machine. A test, and the fixture shared with C#, supply their own. */
export type HomeFacts = {
  readonly exists: (folder: string) => boolean;
  /** The folder's path with every link resolved; null when it cannot be resolved. */
  readonly real: (folder: string) => string | null;
};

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
  const parent = dirname(firm);
  return dirname(parent) === parent ? null : dirname(parent);
}

/** A strict descendant expressed as a portable model pointer. */
export function portableProjectPath(root: string, project: string): string | null {
  const away = relative(root, project);
  if (isAbsolute(away) || away === ".." || away.startsWith(`..${sep}`)) return null;
  const segments = away.split(sep);
  if (segments.some((segment) => !stableProjectSegment(segment))) return null;
  return segments.join("/");
}

const stableProjectSegment = (segment: string) =>
  !!segment &&
  segment !== "." &&
  segment === segment.trim() &&
  !segment.endsWith(".") &&
  !/[\\:<>"|?*\p{Cc}]/u.test(segment);

/**
 * The project home a model's pointer names: `<shared drive root>\<pointer>\Pe.Tools`, accepted
 * only when the project folder `<shared drive root>\<pointer>` exists and is really there: its real
 * path is the pointer under the shared drive root's real path, so no link along the way leads out.
 * The pointer is the only source of truth (ADR 0062: no marker file is read). It is model data, so
 * it is untrusted: anything else is unbound, never a throw. `Pe.Tools` itself need not exist yet
 * (the first write into the home creates it); when it exists, its real path must be
 * `<pointer>/Pe.Tools` under the same root, so the home folder is no link out either.
 */
export function projectHome(pointer: string | null | undefined, facts?: HomeFacts): string | null {
  const firm = firmHome(facts).root;
  const root = projectCandidate(pointer, firm);
  if (!root) return null;
  const { exists, real } = facts ?? machineFacts();
  const folder = dirname(insideTestRoot(root));
  const base = real(sharedDriveRootOf(firm)!);
  // `Pe.Tools` need not exist yet; when it does, it must not be a link out either.
  return exists(folder) &&
    reallyAt(pointer!, base, real(folder)) &&
    (!exists(root) || reallyAt(homePointer(pointer!), base, real(root)))
    ? root
    : null;
}

/** The home folder's own pointer: the project pointer plus its `Pe.Tools` child. */
const homePointer = (pointer: string) => `${pointer}/${productIdentity.productName}`;

/**
 * The real project folder is the pointer under the real shared drive root (the rule
 * `bindProjectFolder` applies when the pointer is set). Windows paths compare without case, as the
 * C# twin does.
 */
function reallyAt(pointer: string, base: string | null, folder: string | null): boolean {
  const found = base && folder && portableProjectPath(base, folder);
  return (
    !!found &&
    (process.platform === "win32"
      ? found.toLowerCase() === pointer.toLowerCase()
      : found === pointer)
  );
}

/** The async form of the project-folder check; any read failure is unbound, as for the firm home. */
async function projectFolderAt(pointer: string, firm: string, root: string): Promise<boolean> {
  const folder = dirname(root);
  const read = (path: string) => realpath(path).catch(() => null);
  const directory = (path: string) =>
    stat(path).then(
      (info) => info.isDirectory(),
      () => false,
    );
  const [present, base, real, homePresent, home] = await Promise.all([
    directory(folder),
    read(sharedDriveRootOf(firm)!),
    read(folder),
    directory(root),
    read(root),
  ]);
  return (
    present &&
    reallyAt(pointer, base, real) &&
    (!homePresent || reallyAt(homePointer(pointer), base, home))
  );
}

function projectCandidate(pointer: string | null | undefined, firm: string | null): string | null {
  const base = sharedDriveRootOf(firm);
  const segments = pointer?.split("/") ?? [];
  if (!base || !segments.length || segments.some((segment) => !stableProjectSegment(segment)))
    return null;
  return join(base, ...segments, productIdentity.productName);
}

/** Cold document binding uses the already resolved firm home; it never probes drives. */
export async function resolveProjectHome(
  pointer: string,
  firm: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  const root = projectCandidate(pointer, firm);
  if (!root) return null;
  const present = await projectFolderAt(pointer, firm!, root);
  signal?.throwIfAborted();
  return present ? root : null;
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
  homes(input).map((home) => join(home.root, name));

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
  const projectFolder = async (pointer: string, firm: string, root: string) => {
    const path = dirname(await check(root));
    return track(path, () => projectFolderAt(pointer, firm, root));
  };
  const override = toldHome("user")?.path;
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
        : join(homedir(), "Documents");
  }
  const userPath = override ?? (cached && join(cached, productIdentity.productName));
  if (!userPath) throw Error("Documents known folder unreadable");
  const user = await check(userPath);
  options.onUser?.(user);
  const root = toldHome("firm")?.path ?? defaultFirmHome;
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
      const candidate = projectCandidate(pointer, firm);
      const project =
        candidate && (await projectFolder(pointer, firm!, candidate)) ? candidate : null;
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
  return firm && join(firm, productPathNames.homeSettingsDirectoryName);
}

/** The firm key file, `<firm>\keys.json`; null without a firm home. */
export function firmKeysPath(facts?: HomeFacts): string | null {
  const firm = firmHome(facts).root;
  return firm && join(firm, productPathNames.keysFileName);
}

function resolveDocumentsPath(): string {
  if (process.platform !== "win32") return join(homedir(), "Documents");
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
  const match = /^\s*Personal\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(regQueryOutput);
  if (!match)
    throw new Error(`Documents known folder unreadable: no Personal value in:\n${regQueryOutput}`);
  return match[1]!.replace(/%([^%]+)%/g, (_whole, name: string) => {
    const value = env[name] ?? env[name.toUpperCase()];
    if (!value) throw new Error(`Documents known folder names undefined variable '${name}'.`);
    return value;
  });
}
