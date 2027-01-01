import {
  contributionKey,
  defaultCapabilityIcon,
  message,
  packageIdSchema,
  packageMemberPathSchema,
  type CapabilityIcon,
} from "@pe/host-contracts/agent";
import type { MemberIssue } from "./local-ops.ts";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { dirname, extname, join, resolve } from "node:path";
import { z } from "zod";

export const automationScopeSchema = z.enum(["user", "project", "firm"]);

export const automationEventSchema = z.enum(["wake", "tray.idle", "revit.sync", "webhook"]);

export const automationAtSchema = z.strictObject({
  time: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/),
  weekdays: z.array(z.int().min(0).max(6)).min(1).max(7).optional(),
  catchUp: z.boolean().optional(),
});

type AutomationAt = z.infer<typeof automationAtSchema>;
type AutomationEvent = z.infer<typeof automationEventSchema>;
type AutomationScope = z.infer<typeof automationScopeSchema>;

import { productPathNames } from "@pe/host-contracts/contracts";
import { scriptPodMemberBounds, type ScriptingExecute } from "@pe/host-contracts/generated";

import { isCompilerInput, isCompilerSource } from "./script-revision.ts";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import { builtinPeaSkillSnapshots } from "./catalog/skill-publication.ts";
import type { SkillSnapshot } from "@pe/product-catalog/skill-snapshot";
import {
  acquireContentRoots,
  contentHomes,
  ContentHomeUnavailable,
  contentRootsReady,
  contentRootsRefreshMs,
  observeContentRoots,
} from "./content-roots.ts";
import { setSwitches, readSwitches, switched } from "./switches.ts";
import { resolveDesktopHostConfig } from "./desktop-config.ts";
import { homeIdOf } from "./home-file-kind.ts";
import { PAGE_MEDIA } from "./page-artifacts.ts";
import { podModelSchema, type PodModel } from "./pod-model.ts";
import { podIdTaken, podProduct, type PodProduct } from "./pod-product.ts";
import { servePodProducts } from "@pe/product-catalog/contracts";
import { productPodsRootPath } from "./product-paths.ts";

import { contributionKindSchema, pageNeedsSchema } from "@pe/host-contracts/agent";

type ContributionKind = z.infer<typeof contributionKindSchema>;

export type PageNeeds = z.infer<typeof pageNeedsSchema>;

type PluginStatus = { id: string; status: "active" | "disabled" | "error"; error?: string };

type Entrypoint = {
  sourcePath: string;
  name: string | null;
  description: string | null;
  icon?: string;
  everyMinutes?: number;
  at?: AutomationAt;
  on?: AutomationEvent[];
  scope?: AutomationScope;
};
export type PackageMember = {
  path: string;
  sha256: string;
  bytes: Uint8Array;
  schema: string | null;
  mtimeMs: number;
};
export type PackageContribution = {
  kind: ContributionKind;
  path: string;
  memberPath: string;
  key: string;
  name: string;
  description: string | null;
  icon?: string;
};
export type AdmittedPackage = {
  rereadFailure?: string;
  product?: PodProduct;
  for?: PodModel;
  id: string;
  name: string;
  version: string;
  folder: string;
  directory: string;
  entrypoints: Entrypoint[];
  members: PackageMember[];
  diagnostics: MemberIssue[];
  contributions: PackageContribution[];
};
export type PackageListing = {
  packages: AdmittedPackage[];
  unreadable: { folder: string; message: string }[];
  unknownHomes?: readonly string[];
  manifests?: HomeManifests;
  homeProblems?: Readonly<Record<string, string>>;
};
type HomeManifests = Readonly<Record<string, Readonly<Record<string, string>>>>;
export type CapturedPackage = AdmittedPackage & {
  sourceBundle: ScriptingExecute.Req.ScriptPodSourceBundle;
  memberBundle: ScriptingExecute.Req.ScriptPodSourceBundle;
};
export type PodsRoots = string | readonly string[];
export type PackageDiscoveryOptions = {
  podsRoots?: PodsRoots;
  wait?: "request" | "background";
  packageId?: string;
  timeoutMs?: number;
  walkHome?: (
    root: string,
    signal: AbortSignal,
    prev?: readonly AdmittedPackage[],
  ) => Promise<PackageListing>;
};

export const packageDiscoveryTimeoutMs = 5_000;
const backgroundHomeTimeoutMs = 45_000;
const catchUpTimeoutMs = 500;
const staleInFlightMs = 60_000;
const SKILLS_ID = "product:skills";
const FATAL = new Set(["PackageMemberInvalid", "DuplicatePodId", "PodIdTaken"]);
const DEBRIS = new Set(
  ".state output bin obj node_modules .git .vs .idea .cache cache dist .artifacts __pycache__".split(
    " ",
  ),
);
const ENTRYPOINT_KEYS = new Set([
  "sourcePath",
  "name",
  "description",
  "icon",
  "everyMinutes",
  "at",
  "on",
  "scope",
]);
const MANIFEST_KEYS = new Set(
  "$schema schemaVersion id name version description entrypoints for cells readings".split(" "),
);

export class PackageDiscoveryExceeded extends Error {
  readonly code = "pod.discovery.exceeded";
  constructor(roots: PodsRoots, incomplete?: string) {
    super(
      incomplete
        ? `Pod discovery could not complete listing ${[roots].flat().join(", ")}: ${incomplete}. Try again when the folder is available.`
        : `Pod discovery exceeded ${packageDiscoveryTimeoutMs} ms listing ${[roots].flat().join(", ")}. Try again when the folder is available.`,
    );
  }
}

const problem = (
  code: string,
  path: string,
  text: string,
  severity: MemberIssue["severity"] = "error",
): MemberIssue => ({ code, path, message: text, severity });
const isIo = (e: unknown) => e instanceof Error && "code" in e && typeof e.code === "string";
const rootKey = (r: string) =>
  process.platform === "win32" ? resolve(r).toLowerCase() : resolve(r);
const claimedTwice = (id: string, twins: readonly Pick<AdmittedPackage, "directory">[]) =>
  `Pod id '${id}' is claimed by ${twins.map((t) => t.directory).join(" and ")}: none is used until the id is unique.`;

export async function raceTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((done, fail) => {
        timer = setTimeout(() => {
          try {
            done(onTimeout());
          } catch (e) {
            fail(e);
          }
        }, ms).unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export const isPackageMember = (path: string) =>
  !packageMemberPathSchema
    .parse(path)
    .toLowerCase()
    .split("/")
    .some((p) => DEBRIS.has(p) || p === ".env" || p.startsWith(".env.") || p === "context.token");

export const imageMediaType = (path: string) => {
  const media = PAGE_MEDIA[extname(path).toLowerCase()];
  return media?.startsWith("image/") ? media : undefined;
};

const iconUrl = (id: string, m: PackageMember) =>
  `/pe/pod-icons/${id}/${m.sha256}/${m.path.split("/").map(encodeURIComponent).join("/")}`;

export const scriptCapabilityIcon = (
  pod: AdmittedPackage,
  row: PackageContribution,
): CapabilityIcon => {
  const member = row.icon && pod.members.find((m) => m.path === row.icon);
  return member ? { image: iconUrl(pod.id, member) } : defaultCapabilityIcon("script");
};

const parseJson = (bytes: Uint8Array) =>
  JSON.parse(
    Buffer.from(bytes)
      .toString("utf8")
      .replace(/^\uFEFF/, ""),
  );

export function podIconResponse(pathname: string, packages: readonly AdmittedPackage[]): Response {
  const id = /^\/pe\/pod-icons\/([^/]+)\//.exec(pathname)?.[1];
  const [pod, ...dups] = packages.filter((p) => p.id === id);
  const m =
    pod && !dups.length && !pod.diagnostics.some((d) => d.severity === "error")
      ? pod.members.find(
          (one) =>
            iconUrl(pod.id, one) === pathname && pod.entrypoints.some((e) => e.icon === one.path),
        )
      : undefined;
  const media = m && imageMediaType(m.path);
  return m && media
    ? new Response(Buffer.from(m.bytes), {
        headers: {
          "content-type": media,
          "cache-control": "private, no-cache",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      })
    : new Response(null, { status: 404 });
}

function memberKind(
  path: string,
  entrypoints: readonly Entrypoint[],
): ContributionKind | undefined {
  if (/^pages\/[^/]+\/index\.html$/.test(path)) return "page";
  if (/^skills\/[^/]+\/SKILL\.md$/.test(path)) return "skill";
  if (entrypoints.some((e) => e.sourcePath === path)) return "script";
  return !/^(pod|tsconfig)\.json$/.test(path) && path.toLowerCase().endsWith(".json")
    ? "member"
    : undefined;
}

export const podHome = (directory: string, pointer?: string | null) => {
  const home = contentHomes(pointer).find(
    (h) => resolve(dirname(directory)) === resolve(h.root, productPathNames.podsDirectoryName),
  );
  return home && { tier: home.tier, path: home.root };
};
export const productPodsRoots = (pointer?: string | null) =>
  contentHomes(pointer).map((h) => join(h.root, productPathNames.podsDirectoryName));
export const projectPodsRoot = (pointer: string | null | undefined) => {
  const home = contentHomes(pointer).find((h) => h.tier === "project")?.root;
  return home && join(home, productPathNames.podsDirectoryName);
};

const updateRefusals = new Map<string, string>();
export const setShippedPodUpdateRefusal = (id: string, notice?: string) =>
  notice === undefined ? void updateRefusals.delete(id) : void updateRefusals.set(id, notice);
export const hasShippedPodUpdateRefusal = (id: string) => updateRefusals.has(id);

const projectDiagnostics = (id: string, issues: readonly MemberIssue[]): MemberIssue[] => {
  const out = issues.filter((i) => i.code !== "ShippedExampleUpdateKept");
  const notice = updateRefusals.get(id);
  return notice
    ? [
        ...out,
        {
          code: "ShippedExampleUpdateKept",
          path: "pod.json",
          message: notice,
          severity: "warning",
        },
      ]
    : out;
};

export async function captureDirectory(
  directory: string,
  signal?: AbortSignal,
): Promise<{ members: PackageMember[]; diagnostics: MemberIssue[] }> {
  const members: PackageMember[] = [];
  const diagnostics: MemberIssue[] = [];
  const seen = new Set<string>();
  const B = scriptPodMemberBounds;
  let dirs = 0,
    files = 0,
    total = 0;

  const walk = async (rel: string): Promise<void> => {
    signal?.throwIfAborted();
    if (++dirs > B.maxDirectoryCount) throw Error("Pod directory limit exceeded");
    const abs = join(directory, rel);
    if ((await lstat(abs)).isSymbolicLink()) throw Error("Pod directories cannot be links");
    const entries = (await readdir(abs, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      signal?.throwIfAborted();
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      try {
        if (!isPackageMember(path)) continue;
        if (seen.has(path.toLowerCase())) throw Error("Case-colliding package path");
        seen.add(path.toLowerCase());
        if (entry.isSymbolicLink()) throw Error("Pod input cannot follow links");
        if (entry.isDirectory()) {
          await walk(path);
          continue;
        }
        if (++files > B.maxFileCount) throw Error("Pod file count limit exceeded");
        const full = join(directory, path);
        const info = await lstat(full);
        if (!info.isFile() || info.isSymbolicLink())
          throw Error("Pod input must be a regular file");
        if (info.size > B.maxFileBytes) throw Error(`Pod member exceeds ${B.maxFileBytes} bytes`);
        if ((total += info.size) > B.maxTotalBytes)
          throw Error(`Pod members exceed ${B.maxTotalBytes} total bytes`);
        const bytes = await readFile(full, { signal });
        if (bytes.length !== info.size)
          throw Object.assign(Error("Pod input changed during capture"), { code: "EAGAIN" });
        let schema: string | null = null;
        if (path.endsWith(".json")) {
          try {
            const parsed = parseJson(bytes);
            schema = typeof parsed?.$schema === "string" ? parsed.$schema : null;
          } catch {
            diagnostics.push({
              code: "JsonParseError",
              path,
              message: "Member is not valid JSON.",
              severity: "warning",
            });
          }
        }
        members.push({
          path,
          bytes,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          schema,
          mtimeMs: info.mtimeMs,
        });
      } catch (error) {
        signal?.throwIfAborted();
        if (isIo(error)) throw error;
        diagnostics.push(problem("PackageMemberInvalid", path, message(error)));
      }
      if (files > B.maxFileCount || dirs > B.maxDirectoryCount || total > B.maxTotalBytes) return;
    }
  };
  await walk("");
  return { members, diagnostics };
}

function parseEntrypoints(
  raw: unknown,
  members: readonly PackageMember[],
  diagnostics: MemberIssue[],
): Entrypoint[] {
  const out: Entrypoint[] = [];
  for (const e of Array.isArray(raw) ? raw : []) {
    try {
      const unknown = Object.keys(e).filter((k) => !ENTRYPOINT_KEYS.has(k));
      if (unknown.length)
        throw Error(
          `Unknown entrypoint field ${unknown.join(", ")}. An entrypoint holds ${[...ENTRYPOINT_KEYS].join(", ")}.`,
        );
      const path = packageMemberPathSchema.parse(e.sourcePath);
      if (
        !(isCompilerSource(path) || path.endsWith(".ts")) ||
        out.some((i) => i.sourcePath.toLowerCase() === path.toLowerCase())
      )
        throw Error("Invalid or duplicate script sourcePath");
      const everyMinutes =
        e.everyMinutes === undefined ? undefined : z.int().min(1).max(1440).parse(e.everyMinutes);
      const at = e.at === undefined ? undefined : automationAtSchema.parse(e.at);
      const on =
        e.on === undefined
          ? undefined
          : [...new Set(z.array(automationEventSchema).min(1).parse(e.on))];
      const scope = e.scope === undefined ? undefined : automationScopeSchema.parse(e.scope);
      if (
        (everyMinutes !== undefined ||
          at !== undefined ||
          on !== undefined ||
          scope !== undefined) &&
        !path.endsWith(".ts")
      )
        throw Error(`${path}: only a .ts script can declare automation triggers or scope`);
      const icon = e.icon === undefined ? undefined : packageMemberPathSchema.parse(e.icon);
      if (icon !== undefined && (!imageMediaType(icon) || !members.some((m) => m.path === icon)))
        throw Error(`${path}: icon '${icon}' must be an admitted image member`);
      out.push({
        sourcePath: path,
        name: typeof e.name === "string" ? e.name : null,
        description: typeof e.description === "string" ? e.description : null,
        ...(icon === undefined ? {} : { icon }),
        ...(everyMinutes === undefined ? {} : { everyMinutes }),
        ...(at === undefined ? {} : { at }),
        ...(on === undefined ? {} : { on }),
        ...(scope === undefined ? {} : { scope }),
      });
      if (!members.some((m) => m.path === path))
        diagnostics.push(
          problem("MissingEntrypoint", path, "Entrypoint has no admitted source file.", "warning"),
        );
    } catch (err) {
      diagnostics.push(problem("InvalidEntrypoint", "pod.json", message(err), "warning"));
    }
  }
  return out;
}

async function readPackageDirectory(
  directory: string,
  folder: string,
  signal?: AbortSignal,
): Promise<AdmittedPackage> {
  const { members, diagnostics } = await captureDirectory(directory, signal);
  signal?.throwIfAborted();
  const manifest = members.find((m) => m.path === "pod.json");
  if (!manifest) throw Error("Pod has no admitted pod.json.");
  const value = parseJson(manifest.bytes);
  packageIdSchema.parse(value?.id);
  const unknownKeys = Object.keys(value).filter((key) => !MANIFEST_KEYS.has(key));
  if (unknownKeys.length)
    diagnostics.push({
      code: "UnknownManifestField",
      path: "pod.json",
      message: `Unknown top-level pod.json fields: ${unknownKeys.join(", ")}.`,
      severity: "warning",
    });
  const entrypoints = parseEntrypoints(value.entrypoints, members, diagnostics);
  const contributions = members.flatMap((m) => {
    const kind = memberKind(m.path, entrypoints);
    if (!kind) return [];
    const path =
      kind === "page" || kind === "skill" ? m.path.slice(0, m.path.lastIndexOf("/")) : m.path;
    const e = entrypoints.find((i) => i.sourcePath === m.path);
    try {
      return [
        {
          kind,
          path,
          memberPath: m.path,
          key: contributionKey({ kind, packageId: value.id, path }),
          name: e?.name ?? path.split("/").at(-1)!,
          description: e?.description ?? null,
          ...(e?.icon ? { icon: e.icon } : {}),
        },
      ];
    } catch (err) {
      diagnostics.push(problem("InvalidContribution", m.path, message(err)));
      return [];
    }
  });
  const name = typeof value.name === "string" ? value.name : value.id;
  const taken = podIdTaken(value.id);
  if (taken) diagnostics.push(problem("PodIdTaken", "pod.json", taken));
  const declared = taken ? { problems: [] } : podProduct(value.id, name, value);
  for (const text of declared.problems)
    diagnostics.push(problem("InvalidCell", "pod.json", text, "warning"));
  return {
    id: value.id,
    product: declared.product,
    for: value.for === undefined ? undefined : podModelSchema.parse(value.for),
    name,
    version: typeof value.version === "string" ? value.version : "",
    folder,
    directory,
    members,
    entrypoints,
    diagnostics: projectDiagnostics(value.id, diagnostics),
    contributions,
  };
}

type HomeCache = {
  lastGood?: PackageListing;
  inFlight?: {
    promise: Promise<PackageListing>;
    stop: AbortController;
    startedAt: number;
    timedOut: boolean;
  };
  failure?: string;
};
const homeCache = new Map<string, HomeCache>();
let cacheEpoch = 0;

const statMember = (dir: string, rel: string) =>
  lstat(join(dir, rel)).then(
    ({ mtimeMs, size }) => `${rel}:${mtimeMs}:${size}`,
    (error: NodeJS.ErrnoException) => `${rel}:${String(error.code)}`,
  );

const stampFromMembers = (members: readonly PackageMember[]) =>
  members.map((m) => `${m.path}:${m.mtimeMs}:${m.bytes.length}`).join("\n");

async function homeManifests(
  podsRoot: string,
  known: readonly AdmittedPackage[] = [],
): Promise<Record<string, string>> {
  const missing = (error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" || error.code === "ENOTDIR" ? [] : Promise.reject(error);
  const knownByDir = new Map(known.map((p) => [rootKey(p.directory), p]));
  const entries: Dirent[] = await readdir(podsRoot, { withFileTypes: true }).catch(missing);
  const found = await Promise.all(
    entries.map(async (entry) => {
      if (entry.isSymbolicLink()) return [[entry.name, "link"]];
      if (!entry.isDirectory()) return [];
      const dir = join(podsRoot, entry.name);
      const manifest = await statMember(dir, "pod.json");
      if (manifest === "pod.json:ENOENT") return [];
      const pod = knownByDir.get(rootKey(dir));
      if (!pod) return [[entry.name, manifest]];
      const stats = await Promise.all(pod.members.map((m) => statMember(dir, m.path)));
      return [[entry.name, stats.join("\n")]];
    }),
  );
  return Object.fromEntries(found.flat());
}

export async function walkPodsHome(
  podsRoot: string,
  signal: AbortSignal,
  prev: readonly AdmittedPackage[] = [],
): Promise<PackageListing> {
  const priorByDir = new Map(prev.map((p) => [rootKey(p.directory), p]));
  const manifests = await homeManifests(podsRoot, prev);
  const packages: AdmittedPackage[] = [];
  const unreadable: { folder: string; message: string }[] = [];
  await Promise.all(
    Object.entries(manifests).map(async ([folder, manifest]) => {
      signal.throwIfAborted();
      const dir = join(podsRoot, folder);
      try {
        if (manifest === "link") throw Error("Pod folders cannot be links.");
        const pod = await readPackageDirectory(dir, folder, signal);
        manifests[folder] = stampFromMembers(pod.members);
        packages.push(pod);
      } catch (err) {
        signal.throwIfAborted();
        const prior = priorByDir.get(rootKey(dir));
        if (isIo(err)) manifests[folder] = "";
        if (prior) packages.push({ ...prior, rereadFailure: message(err) });
        else unreadable.push({ folder, message: message(err) });
      }
    }),
  );
  packages.sort((a, b) => a.folder.localeCompare(b.folder));
  unreadable.sort((a, b) => a.folder.localeCompare(b.folder));
  return { packages, unreadable, manifests: { [rootKey(podsRoot)]: manifests } };
}

const staleFallback = (root: string, entry: HomeCache, reason: string): PackageListing => ({
  packages: entry.lastGood?.packages.map((p) => ({ ...p, rereadFailure: reason })) ?? [],
  unreadable: [{ folder: root, message: reason }],
  unknownHomes: [root],
  manifests: entry.lastGood?.manifests,
});

async function scanHome(
  root: string,
  timeoutMs: number,
  walker: NonNullable<PackageDiscoveryOptions["walkHome"]>,
): Promise<PackageListing> {
  const key = rootKey(root),
    epoch = cacheEpoch;
  const entry = homeCache.get(key) ?? (homeCache.set(key, {}), homeCache.get(key)!);
  if (entry.inFlight && Date.now() - entry.inFlight.startedAt >= staleInFlightMs) {
    entry.inFlight.stop.abort();
    entry.inFlight = undefined;
  } else if (entry.inFlight?.timedOut && entry.lastGood)
    return staleFallback(root, entry, entry.failure ?? `Home '${root}' timed out`);
  if (!entry.inFlight) {
    const stop = new AbortController();
    const cur = {
      stop,
      startedAt: Date.now(),
      timedOut: false,
      promise: walker(root, stop.signal, entry.lastGood?.packages)
        .then((listing) => {
          if (cacheEpoch === epoch && !stop.signal.aborted) {
            entry.lastGood = listing;
            entry.failure = undefined;
          }
          return listing;
        })
        .catch((err) => {
          const reason = message(err);
          if (cacheEpoch === epoch && !stop.signal.aborted) entry.failure = reason;
          return staleFallback(root, entry, reason);
        })
        .finally(() => {
          if (entry.inFlight === cur) entry.inFlight = undefined;
        }),
    };
    entry.inFlight = cur;
  }
  const flight = entry.inFlight;
  return raceTimeout(flight.promise, timeoutMs, () => {
    flight.timedOut = true;
    const reason = `Home work exceeded ${timeoutMs} ms reading '${root}'`;
    if (cacheEpoch === epoch) entry.failure = reason;
    return staleFallback(root, entry, reason);
  });
}

export function stopPackageDiscovery() {
  cacheEpoch++;
  for (const e of homeCache.values()) e.inFlight?.stop.abort();
  homeCache.clear();
}

export function requireKnownPackageIdentity(listing: PackageListing) {
  if (listing.unknownHomes?.length)
    throw new PackageDiscoveryExceeded(
      [...listing.unknownHomes],
      "Home identity inventory is unavailable",
    );
}

export async function listPackages({
  podsRoots,
  wait = "request",
  timeoutMs,
  walkHome = walkPodsHome,
}: PackageDiscoveryOptions = {}): Promise<PackageListing> {
  if (podsRoots === undefined) {
    await contentRootsReady();
    if (!contentHomes().some((h) => h.tier === "user")) throw new ContentHomeUnavailable();
    podsRoots = productPodsRoots();
  }
  const homes = [...new Map([podsRoots].flat().map((r) => [rootKey(r), resolve(r)])).values()];
  const deadline =
    timeoutMs ?? (wait === "background" ? backgroundHomeTimeoutMs : packageDiscoveryTimeoutMs);
  const results = await Promise.all(homes.map((h) => scanHome(h, deadline, walkHome)));
  const packages = results.flatMap((r) => r.packages);
  const unreadable = results.flatMap((r) => r.unreadable);
  const unknownHomes = results.flatMap((r) => r.unknownHomes ?? []);
  const homeProblems: Record<string, string> = {};
  for (let i = 0; i < homes.length; i++) {
    const r = results[i]!;
    const problems = [
      ...r.unreadable.map((u) => u.message),
      ...r.packages.flatMap((p) => (p.rereadFailure ? [p.rereadFailure] : [])),
    ];
    if (problems.length) homeProblems[rootKey(homes[i]!)] = [...new Set(problems)].join("; ");
    else if (r.unknownHomes?.length) homeProblems[rootKey(homes[i]!)] = "Pod discovery unavailable";
  }
  if (
    wait === "request" &&
    !packages.length &&
    unreadable.some((row) => homes.includes(row.folder))
  )
    throw new PackageDiscoveryExceeded(podsRoots);
  return {
    packages: packages.map((pod) => {
      const twins = packages.filter((o) => o.id === pod.id);
      const diagnostics = projectDiagnostics(pod.id, pod.diagnostics);
      if (twins.length > 1)
        diagnostics.unshift(problem("DuplicatePodId", "pod.json", claimedTwice(pod.id, twins)));
      return { ...pod, diagnostics, contributions: twins.length > 1 ? [] : pod.contributions };
    }),
    unreadable,
    manifests: Object.assign({}, ...results.map((r) => r.manifests)),
    ...(Object.keys(homeProblems).length ? { homeProblems } : {}),
    ...(unknownHomes.length ? { unknownHomes } : {}),
  };
}

export function onePackage(
  listing: PackageListing,
  id: string,
  refuse = (r: string, _s: 404 | 409): Error => Error(r),
): AdmittedPackage {
  const found = listing.packages.filter((p) => p.id === id);
  if (found.length === 1) return found[0]!;
  if (!found.length) requireKnownPackageIdentity(listing);
  throw found.length
    ? refuse(claimedTwice(id, found), 409)
    : refuse(`No installed pod has id '${id}'.`, 404);
}

export const readPackage = async (
  id: string,
  options: Pick<PackageDiscoveryOptions, "podsRoots" | "timeoutMs"> = {},
) => onePackage(await listPackages({ ...options, packageId: id }), id);

export async function capturePackage(
  packageOrId: AdmittedPackage | string,
  podsRoots?: PodsRoots,
): Promise<CapturedPackage> {
  const pod =
    typeof packageOrId === "string" ? await readPackage(packageOrId, { podsRoots }) : packageOrId;
  const errors = pod.diagnostics.filter((i) => FATAL.has(i.code));
  if (errors.length) throw Error(errors.map((i) => `${i.path}: ${i.message}`).join("; "));
  const files = pod.members.map((m) => ({
    path: m.path,
    bytesBase64: Buffer.from(m.bytes).toString("base64"),
  }));
  return {
    ...pod,
    memberBundle: { files },
    sourceBundle: { files: files.filter((f) => isCompilerInput(f.path)) },
  };
}

export async function resolvePackageIdentity(
  folder: string,
  podsRoots: PodsRoots = productPodsRoots(),
) {
  if (packageMemberPathSchema.parse(folder).includes("/"))
    throw Error("An output folder must name one immediate Pod directory");
  const target = folder.toLowerCase();
  const listing = await listPackages({ podsRoots });
  const bad = listing.unreadable.find((u) => u.folder.toLowerCase() === target);
  if (bad) throw Error(bad.message);
  const matches = listing.packages.filter((p) => p.folder.toLowerCase() === target);
  if (matches.length !== 1) throw Error("No unique output Pod folder");
  const pod = matches[0]!;
  if (listing.packages.filter((p) => p.id === pod.id).length !== 1)
    throw Error("No unique admitted Pod owns this output folder; duplicate manifest identity");
  await capturePackage(pod);
  return { id: pod.id, folder: pod.folder };
}

const podKvKey = (dir: string, slug: string) => {
  const home = podHome(dir);
  return `${home ? homeIdOf(home.tier, home.path) : homeIdOf("user", dirname(dirname(resolve(dir))))}/${slug}`;
};
const readFlag = (root: StateRoot, key: string) => !readSwitches(root).podsOff.includes(key);
const writeFlag = (root: StateRoot, key: string, enabled: boolean) =>
  setSwitches(root, ({ podsOff }) => ({ podsOff: switched(podsOff, key, enabled) }));
export const podPage = (id: string) =>
  serving
    ?.packages()
    .find((pod) => pod.id === id && pod.product)
    ?.members.map((m) => /^pages\/([^/]+)\/index\.html$/.exec(m.path)?.[1])
    .find(Boolean);
const closedBy = (problem: string | undefined) =>
  problem && `This Pod cannot be read just now (${problem}), so its values cannot be changed.`;
const fatalError = (pod: AdmittedPackage) => {
  const errs = pod.diagnostics.filter((d) => FATAL.has(d.code));
  return errs.length ? errs.map((d) => d.message).join("; ") : undefined;
};

let serving: PodIndex | undefined;
export const bindPodIndex = (index: PodIndex | undefined) => void (serving = index);
export const podProducts = () => serving?.products() ?? [];
servePodProducts(() => podProducts().map(({ product }) => product));
export const reconcilePackageChanges = async () => void (await serving?.refresh());

export async function activateImportedPackage(id: string, podsRoot: string) {
  if (resolve(podsRoot) !== resolve(productPodsRootPath()) || !serving) return;
  await serving.ready;
  await serving.refresh();
  if (serving.listing().packages.some((p) => p.id === id))
    await serving.setEnabled(`pod:${id}`, true);
}

export const projectPodIds = async (pointer: string | null | undefined) => {
  await contentRootsReady(pointer);
  const root = projectPodsRoot(pointer);
  return root ? (await listPackages({ podsRoots: root })).packages.map((p) => p.id) : [];
};

export async function requirePackageEnabled(
  id: string,
  podsRoots?: PodsRoots,
  outsideCensus: readonly string[] = [],
  owner = serving,
  directory?: string,
) {
  if (typeof podsRoots === "string" && resolve(podsRoots) !== resolve(productPodsRootPath()))
    return;
  if (owner && !outsideCensus.includes(id)) {
    await raceTimeout(
      (async () => {
        await owner.ready;
        if (!owner.listing().packages.some((p) => p.id === id)) await owner.refresh();
        else owner.requestRefresh();
        if (!owner.active(id)) throw Error(`Pod '${id}' is inactive`);
      })(),
      packageDiscoveryTimeoutMs,
      () => {
        throw new PackageDiscoveryExceeded(podsRoots ?? productPodsRoots());
      },
    );
    return;
  }
  if (
    !readFlag(
      resolveDesktopHostConfig().stateTree(),
      podKvKey(directory ?? join(productPodsRootPath(), id), id),
    )
  )
    throw Error(`Pod '${id}' is disabled`);
}

export async function activePackages(
  packages: readonly AdmittedPackage[],
  podsRoots?: PodsRoots,
  outsideCensus: readonly string[] = [],
  owner = serving,
) {
  const results = await Promise.allSettled(
    packages.map((p) => requirePackageEnabled(p.id, podsRoots, outsideCensus, owner, p.directory)),
  );
  for (const r of results)
    if (r.status === "rejected" && r.reason instanceof PackageDiscoveryExceeded) throw r.reason;
  return packages.filter((_, i) => results[i]!.status === "fulfilled");
}

export type PodIndex = ReturnType<typeof createPodIndex>;

export function createPodIndex(
  options: {
    packages?: typeof listPackages;
    walkHome?: PackageDiscoveryOptions["walkHome"];
    machine?: StateRoot;
    changed?: () => void;
    alwaysNotify?: () => boolean;
  } = {},
) {
  const rootsOwner = options.packages ? undefined : acquireContentRoots();
  const machine = options.machine ?? resolveDesktopHostConfig().stateTree();
  const flags = new Map<string, boolean>();
  let current: PackageListing = { packages: [], unreadable: [] };
  let listingProblem: string | undefined;
  let closed = false,
    readySettled = false,
    catchingUpLate = false,
    catchUpFirmTimedOut = false,
    refreshedAt = Date.now();
  let queue: Promise<PackageListing> = Promise.resolve(current);

  const notify = () => {
    if (!closed) options.changed?.();
  };
  const flagOf = (key: string) => {
    let val = flags.get(key);
    if (val === undefined) flags.set(key, (val = readFlag(machine, key)));
    return val;
  };
  const isEnabled = (pod: AdmittedPackage) => flagOf(podKvKey(pod.directory, pod.id));
  const isActive = (pod: AdmittedPackage) => isEnabled(pod) && !fatalError(pod);
  const snapKey = () =>
    JSON.stringify([
      current.unreadable,
      current.packages.map((p) => [
        p.id,
        p.directory,
        p.diagnostics,
        isEnabled(p),
        p.members.map((m) => m.sha256),
      ]),
    ]);

  async function scan(): Promise<PackageListing> {
    if (closed) return current;
    const prevProblem = listingProblem;
    const prevKey = snapKey();
    try {
      refreshedAt = Date.now();
      if (!options.packages) await contentRootsReady();
      const listing = await (options.packages
        ? options.packages({})
        : listPackages({
            podsRoots: productPodsRoots(),
            wait: "background",
            ...(options.walkHome ? { walkHome: options.walkHome } : {}),
          }));
      if (closed) return current;
      flags.clear();
      current = listing;
      listingProblem = undefined;
      return listing;
    } catch (error) {
      if (!closed) listingProblem = String(error);
      throw error;
    } finally {
      if (
        !closed &&
        (prevProblem !== listingProblem || prevKey !== snapKey() || options.alwaysNotify?.())
      )
        notify();
    }
  }

  const ready = (async () => {
    await rootsOwner?.ready;
    if (!closed) await scan();
  })()
    .catch((error) => {
      if (!closed && !listingProblem) {
        listingProblem = String(error);
        notify();
      }
    })
    .finally(() => {
      readySettled = true;
    });
  queue = ready.then(() => current);

  const enqueue = (work: () => Promise<PackageListing>) => {
    const next = queue.catch(() => current).then(() => (closed ? current : work()));
    void (queue = next).catch(() => {});
    return next;
  };
  const refresh = () => enqueue(scan);
  const firmPodsKey = () => {
    const firm = contentHomes().find((h) => h.tier === "firm")?.root;
    return firm ? rootKey(join(firm, productPathNames.podsDirectoryName)) : undefined;
  };
  const catchUp = async (pending: Set<string>) => {
    const roots = productPodsRoots();
    for (const root of roots) pending.add(rootKey(root));
    const live = await Promise.all(
      roots.map(async (root) => {
        const key = rootKey(root);
        try {
          return [
            key,
            await homeManifests(root, current.packages).catch((err) => ({
              __error: message(err),
            })),
          ] as const;
        } finally {
          pending.delete(key);
        }
      }),
    );
    const behind = () =>
      live.some(([root, manifests]) =>
        "__error" in manifests
          ? current.homeProblems?.[root] !== manifests.__error
          : !isDeepStrictEqual(manifests, current.manifests?.[root]),
      );
    if (!behind()) return false;
    const firmKey = firmPodsKey();
    if (firmKey) pending.add(firmKey);
    try {
      await enqueue(async () => {
        for (let tries = 2; tries > 0 && behind(); tries--) await scan();
        return current;
      });
    } finally {
      if (firmKey) pending.delete(firmKey);
    }
    return true;
  };
  const stopRoots = options.packages
    ? undefined
    : observeContentRoots(() => !closed && void refresh());

  return {
    ready,
    requestRefresh: () =>
      !closed && Date.now() - refreshedAt >= contentRootsRefreshMs ? refresh() : undefined,
    refresh,
    catchUp: async () => {
      if (closed || catchingUpLate || !current.manifests) return false;
      const pending = new Set<string>();
      const work = catchUp(pending).catch(() => false);
      return raceTimeout(work, catchUpTimeoutMs, () => {
        const firmKey = firmPodsKey();
        catchingUpLate = true;
        catchUpFirmTimedOut = !firmKey || pending.has(firmKey);
        void work.then(() => {
          catchingUpLate = false;
          catchUpFirmTimedOut = false;
        });
        return false;
      });
    },
    listing: () => current,
    listingOutcome: () =>
      listingProblem === undefined
        ? { state: "ready" as const }
        : { state: "unknown" as const, reason: listingProblem },
    firmProblem: (): string | undefined => {
      if (!readySettled || catchUpFirmTimedOut) return "Firm folder did not answer in time.";
      if (listingProblem) return listingProblem;
      const firmKey = firmPodsKey();
      return firmKey ? current.homeProblems?.[firmKey] : undefined;
    },
    inventory: (): PluginStatus[] => [
      { id: SKILLS_ID, status: flagOf(SKILLS_ID) ? "active" : "disabled" },
      ...current.packages.map((pod): PluginStatus => {
        if (!isEnabled(pod)) return { id: `pod:${pod.id}`, status: "disabled" };
        const error = fatalError(pod);
        return error
          ? { id: `pod:${pod.id}`, status: "error", error }
          : { id: `pod:${pod.id}`, status: "active" };
      }),
    ],
    active: (id: string) => current.packages.some((one) => one.id === id && isActive(one)),
    setEnabled: async (pluginId: string, enabled: boolean) => {
      await ready;
      if (closed) throw Error("Pod index is closed");
      const pod = pluginId.startsWith("pod:")
        ? current.packages.find((p) => p.id === pluginId.slice(4))
        : undefined;
      const key =
        pluginId === SKILLS_ID ? SKILLS_ID : pod ? podKvKey(pod.directory, pod.id) : undefined;
      if (!key) throw Error(`Unknown plugin '${pluginId}'`);
      writeFlag(machine, key, enabled);
      flags.set(key, enabled);
      await queue.catch(() => {});
      notify();
    },
    packages: (): AdmittedPackage[] => current.packages.filter(isActive),
    products: () =>
      current.packages
        .filter(isActive)
        .flatMap((pod) =>
          pod.product
            ? [{ product: pod.product, closed: closedBy(pod.rereadFailure ?? listingProblem) }]
            : [],
        ),
    skills: (): SkillSnapshot[] => (flagOf(SKILLS_ID) ? builtinPeaSkillSnapshots() : []),
    close: async () => {
      closed = true;
      stopRoots?.();
      rootsOwner?.close();
      void ready.catch(() => {});
      notify();
    },
  };
}
