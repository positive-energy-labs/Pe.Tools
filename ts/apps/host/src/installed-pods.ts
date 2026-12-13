/**
 * First-run bootstrap of shipped example Pods (folders beside the executable or checkout
 * `examples/pods/`). Copies directly via `HomesService.apply` so every write/delete stamps real
 * `home_write.seq` undo history, completes fresh bootstrap in < 2 s, preserves user-edit/deletion
 * detection and vendored settings/captures, and cleanly applies upstream file deletions.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Context } from "effect";
import { z } from "zod";
import { message, packageIdSchema } from "@pe/host-contracts/agent";
import { scriptingWorkspaceIdentity } from "@pe/host-contracts/contracts";
import { read as readStoredFile, stateKind, updateState } from "@pe/host-contracts/node/kinds";
import type { StateRoot } from "@pe/host-contracts/storage-types";
import type { RequestIdentityValue } from "@pe/host-core";
import type { PictureCaptures } from "./captures-route.ts";
import { resolveDesktopHostConfig } from "./desktop-config.ts";
import {
  applyHomeEdits,
  withHomesServices,
  type HomeFileEdit,
  type HomesServices,
} from "./home-apply.ts";
import { sha256Hex, validatePageHtml } from "./page-artifacts.ts";
import { readKvJson, writeKvJson } from "./pe-db-kv.ts";
import {
  activateImportedPackage,
  captureDirectory,
  hasShippedPodUpdateRefusal,
  listPackages,
  onePackage,
  productPodsRoots,
  raceTimeout,
  reconcilePackageChanges,
  setShippedPodUpdateRefusal,
  type AdmittedPackage,
  type PackageListing,
} from "./pod-index.ts";
import { productPodsRootPath } from "./product-paths.ts";
import { recordStartup } from "./update-startup.ts";

export type ShippedPodOptions = {
  readonly signal?: AbortSignal;
  readonly podsRoot?: string;
  readonly machine?: StateRoot;
  readonly captures?: PictureCaptures;
  readonly shippedRoot?: string | null;
  readonly ledger?: ReturnType<typeof ledgerKind.in>;
  readonly homesServices?: Context.Context<HomesServices>;
};
type ShippedPodOutcome =
  | { archive: string; sha256: string; outcome: "imported" | "updated"; id: string; folder: string }
  | { archive: string; sha256: string; outcome: "present"; id: string; reason: string }
  | { archive: string; sha256: string; outcome: "offered-before" }
  | { archive: string; sha256: string; outcome: "refused"; reason: string };
export type ShippedPodsReport = { shippedRoot: string | null; outcomes: ShippedPodOutcome[] };

const ledgerSchema = z.object({
  offered: z.record(
    z.string(),
    z.object({ archive: z.string(), at: z.string(), outcome: z.string() }),
  ),
});
export const ledgerKind = stateKind<z.infer<typeof ledgerSchema>, [name?: string]>({
  schema: ledgerSchema,
  place: (_name: string = "shipped-pods.json") => "Shipped Pods ledger",
  segments: (name: string = "shipped-pods.json") => [name],
});

const SHIPPED_STATE_NS = "shipped-pod-state";
const shippedStateSchema = z.object({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  members: z.record(z.string(), z.string()),
});
const CAPTURE_REF = /\/captures\/([0-9a-f]{64})\.png/g;
const CAPTURE_MEMBER = /^captures\/([0-9a-f]{64})\.(png|json)$/;
const bootstrapIdentity = (): RequestIdentityValue => ({
  requestId: randomUUID(),
  caller: { kind: "human", via: "local" },
  readOnly: false,
});
const isNotFound = (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e));
const matchesBaseline = (
  m: readonly { path: string; sha256: string }[],
  exp: Record<string, string>,
) => m.length === Object.keys(exp).length && m.every((one) => exp[one.path] === one.sha256);

let firstRun: Promise<ShippedPodsReport> | undefined;

export const shippedPodsSettled = (): Promise<void> =>
  firstRun
    ? raceTimeout(
        firstRun.then(
          () => {},
          () => {},
        ),
        60_000,
        () => {},
      )
    : Promise.resolve();

export const importShippedPods = (options: ShippedPodOptions = {}): Promise<ShippedPodsReport> => {
  const config = resolveDesktopHostConfig();
  const owned = {
    ...options,
    machine: options.machine ?? options.ledger?.machine ?? config.stateTree(),
  };
  if (
    options.shippedRoot !== undefined ||
    options.ledger !== undefined ||
    options.podsRoot !== undefined
  )
    return run(owned);
  if (firstRun) return firstRun;
  if (config.lane !== "installed") return (firstRun = run(owned));
  return (firstRun = (async () => {
    const started = performance.now();
    let status = "failed";
    let detail: string | null = "The shipped examples did not finish importing.";
    try {
      const report = await run(owned);
      if (!report.outcomes.some((r) => r.outcome === "refused")) {
        const unpacked = report.outcomes.some(
          (r) => r.outcome === "imported" || r.outcome === "updated",
        );
        status = unpacked ? "measured" : "skipped";
        detail = unpacked ? "Shipped example import." : "No shipped examples needed unpacking.";
      }
      return report;
    } finally {
      recordStartup("unpack", {
        observedAtUtc: new Date().toISOString(),
        status,
        durationMs: status === "skipped" ? null : Math.round(performance.now() - started),
        detail,
      });
    }
  })());
};

export async function pruneEmptyDirs(root: string, files: readonly string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const file of files)
    for (let d = dirname(file); d.length > root.length; d = dirname(d)) dirs.add(d);
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) await rmdir(d).catch(() => {});
}

const adoptCaptures = async (
  entries: Iterable<readonly [string, Buffer]>,
  captures?: PictureCaptures,
) => {
  if (!captures) return;
  for (const [p, b] of entries) if (CAPTURE_MEMBER.exec(p)?.[2] === "png") await captures.adopt(b);
};

/** Create a brand-new Pod folder directly via `HomesService.apply` (members first, `pod.json` last). */
export async function installPodFolder(opts: {
  id: string;
  entries: readonly (readonly [string, Buffer])[];
  podsRoot: string;
  everyRoot: string | readonly string[];
  services: Context.Context<HomesServices>;
  identity: RequestIdentityValue;
  captures?: PictureCaptures;
  reconcile?: boolean;
  concurrency?: number;
  signal?: AbortSignal;
}): Promise<
  { ok: true; directory: string } | { ok: false; status: number; message: string; exists?: boolean }
> {
  for (const root of [opts.everyRoot].flat()) {
    const taken = join(root, opts.id);
    if (await lstat(taken).catch(isNotFound))
      return {
        ok: false,
        status: 409,
        message: `Pod folder already exists: ${taken}`,
        exists: true,
      };
  }
  const directory = join(opts.podsRoot, opts.id);
  const homeRoot = dirname(opts.podsRoot);
  const toEdit = ([p, b]: readonly [string, Buffer]): HomeFileEdit => ({
    file: { tier: "user", root: homeRoot, path: join(directory, p) },
    bytes: b,
    expectedSha256: null,
  });
  const members = opts.entries.filter(([p]) => p !== "pod.json").map(toEdit);
  const manifests = opts.entries.filter(([p]) => p === "pod.json").map(toEdit);
  opts.signal?.throwIfAborted();
  const mRes = members.length
    ? await applyHomeEdits(opts.services, members, opts.identity, { concurrency: opts.concurrency })
    : { ok: true as const, value: [] };
  const fRes =
    mRes.ok && manifests.length
      ? await applyHomeEdits(opts.services, manifests, opts.identity)
      : mRes;
  if (!fRes.ok) return { ok: false, status: fRes.refused.status, message: fRes.refused.message };
  await adoptCaptures(opts.entries, opts.captures);
  await activateImportedPackage(opts.id, opts.podsRoot);
  if (opts.reconcile) await reconcilePackageChanges();
  return { ok: true, directory };
}

function vendorSettings(podId: string, files: Map<string, Buffer>, listing: PackageListing): void {
  const pending: { owner: string; path: string }[] = [];
  const holders = (n: unknown): { obj: Record<string, unknown>; key: "$include" | "$preset" }[] =>
    Array.isArray(n)
      ? n.flatMap(holders)
      : n && typeof n === "object"
        ? Object.entries(n as Record<string, unknown>).flatMap(([k, v]) =>
            (k === "$include" || k === "$preset") && typeof v === "string"
              ? [{ obj: n as Record<string, unknown>, key: k }]
              : holders(v),
          )
        : [];
  const rewrite = (src: string, bytes: Buffer, owner: string | null): Buffer => {
    const root: unknown = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    let changed = false;
    for (const h of holders(root)) {
      const text = h.obj[h.key] as string;
      const m = /^@([^/]+)\/(.+)$/.exec(text);
      const rel = m?.[2]?.replaceAll("\\", "/") ?? "";
      if (
        !m ||
        (m[1] !== "local" && !packageIdSchema.safeParse(m[1]).success) ||
        rel.startsWith("/") ||
        rel.split("/").some((s) => !s || s === "." || s === "..")
      )
        throw Error(`Cannot vendor '${src}': unsafe directive reference '${text}'.`);
      const foreign = m[1] === "local" ? owner : m[1] === podId && owner === null ? null : m[1]!;
      if (foreign === null) continue;
      const path = `settings/${/\.json$/i.test(rel) ? rel : `${rel}.json`}`;
      pending.push({ owner: foreign, path });
      h.obj[h.key] = `@local/_vendor/${foreign}/${path.slice(9)}`;
      changed = true;
    }
    return changed ? Buffer.from(`${JSON.stringify(root, null, 2)}\n`) : bytes;
  };
  for (const p of [...files.keys()].filter((k) => /^settings\/.+\.json$/i.test(k)))
    files.set(p, rewrite(p, files.get(p)!, null));
  for (let next = pending.shift(); next; next = pending.shift()) {
    const target = `settings/_vendor/${next.owner}/${next.path.slice(9)}`;
    if (files.has(target)) continue;
    const bytes = onePackage(listing, next.owner).members.find((m) => m.path === next.path)?.bytes;
    if (!bytes) throw Error(`Cannot vendor: pod '${next.owner}' has no member '${next.path}'.`);
    files.set(target, rewrite(`@${next.owner}/${next.path}`, Buffer.from(bytes), next.owner));
  }
}

async function prepareShipped(
  pod: AdmittedPackage,
  listing: PackageListing,
  captures?: PictureCaptures,
) {
  const files = new Map<string, Buffer>(pod.members.map((m) => [m.path, Buffer.from(m.bytes)]));
  vendorSettings(pod.id, files, listing);
  const named = new Map<string, string>();
  for (const [path, bytes] of files) {
    if (/^pages\/[^/]+\/index\.html$/.test(path)) validatePageHtml(bytes.toString("utf8"), true);
    const cap = CAPTURE_MEMBER.exec(path);
    if (cap) {
      if (cap[2] === "png" && sha256Hex(bytes) !== cap[1])
        throw Error(`Capture '${path}' does not hash to its name.`);
      continue;
    }
    for (const m of bytes.toString("utf8").matchAll(CAPTURE_REF))
      if (!named.has(m[1]!)) named.set(m[1]!, path);
  }
  const receipts = named.size && captures ? await captures.list() : [];
  for (const [sha, src] of named) {
    if (files.has(`captures/${sha}.png`)) continue;
    const blob = await captures?.blob(sha);
    if (!blob) throw Error(`'${src}' names capture ${sha}, which is unavailable.`);
    files.set(`captures/${sha}.png`, blob);
    const receipt = receipts.find((r) => r.sha === sha);
    if (receipt && !files.has(`captures/${sha}.json`))
      files.set(`captures/${sha}.json`, Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`));
  }
  const sorted = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hashes = Object.fromEntries(sorted.map(([p, b]) => [p, sha256Hex(b)]));
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(sorted.map(([p]) => [p, hashes[p]])))
    .digest("hex");
  return { files, hashes, fingerprint };
}

async function offerOne(
  env: {
    podsRoot: string;
    everyRoot: string | readonly string[];
    homeRoot: string;
    machine: StateRoot;
    services: Context.Context<HomesServices>;
    captures?: PictureCaptures;
    signal?: AbortSignal;
  },
  pod: AdmittedPackage,
  installed: AdmittedPackage | undefined,
  files: Map<string, Buffer>,
  hashes: Record<string, string>,
  fingerprint: string,
): Promise<ShippedPodOutcome> {
  const { id, folder: archive } = pod;
  const present = (reason: string): ShippedPodOutcome => ({
    archive,
    sha256: fingerprint,
    outcome: "present",
    id,
    reason,
  });
  const recordState = () =>
    writeKvJson(
      env.machine,
      SHIPPED_STATE_NS,
      id,
      { fingerprint, members: hashes },
      shippedStateSchema,
    );

  if (installed) {
    if (resolve(dirname(installed.directory)) !== resolve(env.podsRoot))
      return present(`installed at '${installed.directory}'`);
    setShippedPodUpdateRefusal(id, undefined);
    if (matchesBaseline(installed.members, hashes)) {
      recordState();
      return present(`installed in folder '${installed.folder}'`);
    }
    const prior = readKvJson(env.machine, SHIPPED_STATE_NS, id, shippedStateSchema);
    const fresh = await captureDirectory(installed.directory, env.signal);
    if (!prior || fresh.diagnostics.length || !matchesBaseline(fresh.members, prior.members)) {
      const why = !prior
        ? "its provenance could not be verified"
        : "its authored members differ from the shipped baseline";
      setShippedPodUpdateRefusal(
        id,
        `${installed.name} was kept with your changes. Only the example update was skipped because ${why}. Undo your local edits and the next start takes the update.`,
      );
      return present(`installed in folder '${installed.folder}'`);
    }
    const byPath = new Map(fresh.members.map((m) => [m.path, m]));
    const deleted = fresh.members.filter((m) => !files.has(m.path)).map((m) => m.path);
    const toEdit = (
      p: string,
      bytes: Buffer | null,
      expectedSha256: string | null,
    ): HomeFileEdit => ({
      file: { tier: "user", root: env.homeRoot, path: join(installed.directory, p) },
      bytes,
      expectedSha256,
    });
    const edits: HomeFileEdit[] = [
      ...[...files.entries()]
        .filter(([p]) => byPath.get(p)?.sha256 !== hashes[p])
        .sort(([a], [b]) => Number(a === "pod.json") - Number(b === "pod.json"))
        .map(([p, b]) => toEdit(p, b, byPath.get(p)?.sha256 ?? null)),
      ...deleted.map((p) => toEdit(p, null, byPath.get(p)!.sha256)),
    ];
    env.signal?.throwIfAborted();
    const applied = await applyHomeEdits(env.services, edits, bootstrapIdentity());
    if (!applied.ok) {
      setShippedPodUpdateRefusal(
        id,
        `${installed.name} was kept with your changes. Only the example update was skipped because ${applied.refused.message}.`,
      );
      return present(applied.refused.message);
    }
    await pruneEmptyDirs(
      installed.directory,
      deleted.map((rel) => join(installed.directory, rel)),
    );
    await adoptCaptures(files, env.captures);
    recordState();
    await activateImportedPackage(id, env.podsRoot);
    await reconcilePackageChanges();
    return { archive, sha256: fingerprint, outcome: "updated", id, folder: installed.folder };
  }

  const created = await installPodFolder({
    id,
    entries: [...files.entries()],
    podsRoot: env.podsRoot,
    everyRoot: env.everyRoot,
    services: env.services,
    identity: bootstrapIdentity(),
    captures: env.captures,
    concurrency: 8,
    signal: env.signal,
  });
  if (!created.ok)
    return created.exists
      ? present(created.message)
      : { archive, sha256: fingerprint, outcome: "refused", reason: created.message };
  recordState();
  return { archive, sha256: fingerprint, outcome: "imported", id, folder: id };
}

async function run(options: ShippedPodOptions): Promise<ShippedPodsReport> {
  options.signal?.throwIfAborted();
  const config = resolveDesktopHostConfig();
  const machine = options.machine ?? config.stateTree();
  const podsRoot = options.podsRoot ?? productPodsRootPath();
  const everyRoot = options.podsRoot ?? productPodsRoots();
  const homeRoot = dirname(podsRoot);
  const shippedRoot =
    options.shippedRoot !== undefined
      ? options.shippedRoot
      : config.lane === "installed"
        ? join(dirname(config.executablePath), "pods")
        : join(config.sourceRoot!, "examples", "pods");

  return withHomesServices(options.homesServices, machine, homeRoot, async (services) => {
    const existing = await listPackages({ podsRoots: everyRoot });
    options.signal?.throwIfAborted();
    const def = scriptingWorkspaceIdentity.defaultWorkspaceKey;
    if (!existing.packages.some((p) => p.id === def)) {
      const body = `${JSON.stringify({ schemaVersion: 2, id: def, name: def, version: "0.1.0", entrypoints: [] }, null, 2)}\n`;
      await installPodFolder({
        id: def,
        entries: [["pod.json", Buffer.from(body)]],
        podsRoot,
        everyRoot,
        services,
        identity: bootstrapIdentity(),
      });
    }
    if (!shippedRoot) return { shippedRoot, outcomes: [] };
    let shipped: PackageListing;
    try {
      await readdir(shippedRoot);
      shipped = await listPackages({ podsRoots: shippedRoot });
      options.signal?.throwIfAborted();
      if (shipped.unreadable.length)
        throw Error(
          `Unreadable shipped Pods: ${shipped.unreadable.map((p) => p.message).join("; ")}`,
        );
    } catch (error) {
      options.signal?.throwIfAborted();
      console.warn("Shipped Pod", {
        place: "Shipped examples",
        path: shippedRoot,
        reason: `Examples unavailable: ${String(error)}`,
      });
      return { shippedRoot, outcomes: [] };
    }
    if (!shipped.packages.length) return { shippedRoot, outcomes: [] };

    const ledgerFile = options.ledger ?? ledgerKind.in(machine);
    const read = readStoredFile(ledgerFile);
    if (read.kind === "unavailable") throw read.error;
    const ledger = read.kind === "ok" ? read.value : { offered: {} };
    const installedById = new Map(existing.packages.map((p) => [p.id, p]));
    const env = {
      podsRoot,
      everyRoot,
      homeRoot,
      machine,
      services,
      captures: options.captures,
      signal: options.signal,
    };

    const outcomes = await Promise.all(
      shipped.packages.map(async (pod): Promise<ShippedPodOutcome> => {
        options.signal?.throwIfAborted();
        try {
          const { files, hashes, fingerprint } = await prepareShipped(
            pod,
            shipped,
            options.captures,
          );
          const installed = installedById.get(pod.id);
          if (ledger.offered[fingerprint] && !installed)
            return { archive: pod.folder, sha256: fingerprint, outcome: "offered-before" };
          const outcome = await offerOne(env, pod, installed, files, hashes, fingerprint);
          const recorded: ShippedPodOutcome =
            ledger.offered[fingerprint] &&
            outcome.outcome === "present" &&
            (!installed || !hasShippedPodUpdateRefusal(installed.id))
              ? { archive: pod.folder, sha256: fingerprint, outcome: "offered-before" }
              : outcome;
          ledger.offered[fingerprint] = {
            archive: pod.folder,
            at: new Date().toISOString(),
            outcome: recorded.outcome,
          };
          return recorded;
        } catch (error) {
          options.signal?.throwIfAborted();
          const reason = message(error);
          console.warn("Shipped Pod", {
            place: `Shipped example ${pod.id}`,
            path: pod.directory,
            reason,
          });
          return { archive: pod.folder, sha256: "", outcome: "refused", reason };
        }
      }),
    );
    options.signal?.throwIfAborted();
    updateState(
      ledgerFile,
      () => `${JSON.stringify(ledger, null, 2)}\n`,
      (bytes) => bytes,
    );
    return { shippedRoot, outcomes };
  });
}
