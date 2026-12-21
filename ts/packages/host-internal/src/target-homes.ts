import {
  documentKeySchema,
  sameOpenFence,
  type Address,
  type DocumentActTarget,
  type DocumentKey,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { productIdentity, productPathNames } from "@pe/host-contracts/contracts";
import type { FirmHome, Home, HomeFacts, HomeTier } from "@pe/host-contracts/homes";
import {
  defaultFirmHome,
  documentsHome,
  entryOf,
  failedEntry,
  firmHome,
  homesConfig,
  insideTestRoot,
  machineFacts,
  noFirmHomeText,
  parseDocumentsKnownFolder,
  testHomeRootVariable,
  toldHome,
  documentsUserRoot,
  userShellFolders,
} from "@pe/host-contracts/node/product-paths";
import { filesystemPath, productPath, windowsPath } from "@pe/host-contracts/node/windows-path";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { Effect } from "effect";
import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";

export function userRoot(): string {
  return insideTestRoot(toldHome("user")?.path ?? documentsUserRoot());
}

type ProjectHomeRefusal =
  | "no-pointer"
  | "no-firm-home"
  | "invalid-pointer"
  | "project-missing"
  | "outside-shared-root"
  | "child-file"
  | "child-link"
  | "child-unreadable"
  | "firm-alias";

type ProjectHomeAcceptance =
  | {
      readonly kind: "bound";
      readonly pointer: string;
      readonly root: string;
      readonly identity: string;
    }
  | { readonly kind: "refused"; readonly reason: ProjectHomeRefusal };

type HomesInput = {
  readonly pointer?: string | null;
  readonly facts?: HomeFacts;
};

type HomeFound = "documents" | "override" | "config" | "pointer" | "default";
export type FoundHome = Home & { readonly found: HomeFound };

type ResolveHomesOptions = {
  signal?: AbortSignal;
  onUser?: (root: string) => void;
  onFirm?: (firm: FirmHome) => void;
  onPending?: (paths: readonly string[]) => void;
};

export const stableProjectSegment = (segment: string) =>
  segment !== "" &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\\/:*?"<>|]/u.test(segment) &&
  !/^\p{Zs}|\p{Zs}$/u.test(segment) &&
  !segment.endsWith(".");

export const knownToldHome = (tier: "user" | "firm") => toldHome(tier, homesConfig.known);

export function knownUserRoot(): string | undefined {
  const { isAbsolute, relative, resolve } = filesystemPath;
  const root = knownToldHome("user")?.path ?? documentsHome.known();
  if (root && process.env[testHomeRootVariable]) {
    const away = relative(resolve(tmpdir()), root);
    if (away.startsWith("..") || isAbsolute(away))
      throw Error(`Test isolation: '${root}' is outside the temp directory.`);
  }
  return root;
}

export function sharedDriveRoot(facts?: HomeFacts): string | null {
  return sharedDriveRootOf(firmHome(facts).root);
}

export function sharedDriveRootOf(firm: string | null): string | null {
  if (!firm) return null;
  const { dirname } = productPath(firm);
  const parent = dirname(firm);
  return dirname(parent) === parent ? null : dirname(parent);
}

const refused = (reason: ProjectHomeRefusal): ProjectHomeAcceptance => ({
  kind: "refused",
  reason,
});
const samePath = (a: string, b: string) =>
  productPath(a) === windowsPath ? a.toLowerCase() === b.toLowerCase() : a === b;

function projectHomePaths(base: string, segments: readonly string[]) {
  const { join } = productPath(base);
  const folders = segments.map((_, depth) => join(base, ...segments.slice(0, depth + 1)));
  return { folders, root: join(base, ...segments, productIdentity.productName) };
}

function acceptProjectHome(
  pointer: string | null | undefined,
  firm: string | null,
  facts: Pick<HomeFacts, "entry" | "real">,
): ProjectHomeAcceptance {
  if (!pointer) return refused("no-pointer");
  const base = firm && sharedDriveRootOf(firm);
  if (!firm || !base) return refused("no-firm-home");
  const segments = pointer.split("/");
  if (segments.some((segment) => !stableProjectSegment(segment))) return refused("invalid-pointer");
  const { folders, root: projectHome } = projectHomePaths(base, segments);
  const root = insideTestRoot(projectHome);
  for (const folder of folders) {
    const entry = facts.entry(folder);
    if (entry === "link") return refused("outside-shared-root");
    if (entry !== "directory") return refused("project-missing");
  }
  const child = facts.entry(root);
  if (child !== "missing" && child !== "directory") return refused(`child-${child}` as const);
  if (child === "directory") {
    const at = facts.real(root);
    if (!at) return refused("child-unreadable");
    const firmAt = facts.real(firm);
    if (firmAt ? at === firmAt : samePath(root, firm)) return refused("firm-alias");
  } else if (samePath(root, firm)) return refused("firm-alias");
  const folder = facts.real(productPath(root).dirname(root));
  if (!folder) return refused("project-missing");
  return {
    kind: "bound",
    pointer,
    root,
    identity: productPath(folder).join(folder, productIdentity.productName),
  };
}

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

export const projectHomeAcceptance = (
  pointer: string | null | undefined,
  facts?: HomeFacts,
): ProjectHomeAcceptance =>
  acceptProjectHome(pointer, firmHome(facts).root, facts ?? machineFacts());

export async function acceptProjectHomeAsync(
  pointer: string | null | undefined,
  firm: string | null,
): Promise<ProjectHomeAcceptance> {
  const base = firm && sharedDriveRootOf(firm);
  const segments = pointer?.split("/") ?? [];
  const project =
    pointer && base && segments.every(stableProjectSegment)
      ? projectHomePaths(base, segments)
      : null;
  const paths = project && firm ? [...project.folders, project.root, firm] : [];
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

export function projectHome(pointer: string | null | undefined, facts?: HomeFacts): string | null {
  const accepted = projectHomeAcceptance(pointer, facts);
  return accepted.kind === "bound" ? accepted.root : null;
}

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

export function homes(input: HomesInput = {}): Home[] {
  const project = projectHome(input.pointer, input.facts);
  const firm = firmHome(input.facts).root;
  return [
    { tier: "user", root: userRoot() },
    ...(project ? [{ tier: "project" as const, root: project }] : []),
    ...(firm ? [{ tier: "firm" as const, root: firm }] : []),
  ];
}

function homesFound(input: HomesInput = {}): {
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

export const homeLogLines = (found = homesFound()): string[] => [
  ...found.homes.map((home) => `Home ${home.tier}: ${home.root} (found by ${home.found})`),
  ...(found.firmNotice ? [found.firmNotice] : []),
];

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
      : await homesConfig.refresh();
  const override = toldHome("user", () => config)?.path;
  if (!override) {
    await documentsHome.warm(async () =>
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
        : filesystemPath.join(homedir(), "Documents"),
    );
  }
  const userPath = override ?? documentsHome.known();
  if (!userPath) throw Error("Documents known folder unreadable");
  const user = await check(userPath);
  options.onUser?.(user);
  const root = toldHome("firm", () => config)?.path ?? defaultFirmHome;
  const present =
    process.env[testHomeRootVariable] && root === defaultFirmHome
      ? false
      : await track(root, () =>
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

export function firmSettingsDir(facts?: HomeFacts): string | null {
  const firm = firmHome(facts).root;
  return firm && productPath(firm).join(firm, productPathNames.homeSettingsDirectoryName);
}

export interface TargetDocumentRow {
  readonly sessionId: string;
  readonly act: DocumentActTarget;
  readonly title: string;
  readonly isActive: boolean;
  readonly changeRevision: number;
  readonly isFamilyDocument?: boolean;
  readonly address?: Address | null;
  readonly projectHome?: string | null;
}

export interface TargetRosterSource {
  readonly roster: Effect.Effect<{
    readonly documents: ReadonlyArray<TargetDocumentRow>;
  }>;
}

export function matchRosterDocument(
  documents: ReadonlyArray<TargetDocumentRow>,
  key: DocumentKey,
  fence?: OpenFence,
): TargetDocumentRow | undefined {
  const rows = documents.filter(
    (doc) => doc.act.key === key && (!fence || sameOpenFence(doc.act.fence, fence)),
  );
  return rows.length === 1 ? rows[0] : undefined;
}

export const targetHomeDocument = Effect.fnUntraced(function* (
  fleet: TargetRosterSource,
  scope: HostSessionScope | undefined,
) {
  if (!scope?.documentKey) return;
  const { documents } = yield* fleet.roster;
  const filtered =
    scope.bridgeSessionId === undefined
      ? documents
      : documents.filter((doc) => doc.sessionId === scope.bridgeSessionId);
  const matched = matchRosterDocument(
    filtered,
    documentKeySchema.parse(scope.documentKey),
    scope.documentFence,
  );
  return matched ? { sessionId: matched.sessionId, document: matched } : undefined;
});

export const targetHomes = Effect.fnUntraced(function* (
  fleet: TargetRosterSource,
  scope: HostSessionScope | undefined,
) {
  const target = yield* targetHomeDocument(fleet, scope);
  if (!target) return {};
  return { pointer: target.document.projectHome ?? null };
});
