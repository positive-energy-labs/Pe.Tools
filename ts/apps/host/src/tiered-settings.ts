import {
  projectSettingsHomeId,
  readSettingTiers,
  readTier,
} from "@pe/host-internal/settings-files";
import {
  applyHome,
  applyHomeThen,
  homeIdOf,
  homeWriteLog,
  undoHome,
  type HomeFileAt,
  type HomeOutcome,
  type HomeWriteRecord,
} from "./home-apply.ts";
import { fileHomes } from "./file-homes.ts";
import { throughPodUndoDoor } from "./settings.ts";
import { Effect } from "effect";
import { NodeServices } from "@effect/platform-node";
import { reconcilePackageChanges } from "./package-lifecycle.ts";
import { settingOwners } from "@pe/product-catalog/contracts";
/**
 * Tiered settings (ADR 0037 rule 8; homes MAP slice 6b): `Settings/<owner>.json` in the user home,
 * the target model's project home and the firm home. A read returns every tier's file as it stands
 * with the home it came from, so a sheet can say which tier served a value. A write goes through
 * the one Homes door (`home-apply.ts`, `HomesService`), which records its `home_write` row before
 * the file lands. Undo and the Timeline key on that row's `seq` (ADR 0072 seam 5), never on a
 * content hash: `A -> B -> A` is three writes, each undone in turn.
 * The Settings route's file Work doors over it are `settings-file-work.ts`.
 */
import { randomUUID } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { userInfo } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import type { Caller, HomeWriteRow, SettingTier } from "@pe/host-contracts/agent";
import { projectHome, homes } from "@pe/host-contracts/node/product-paths";
import { productPathNames } from "@pe/host-contracts/contracts";
import type { Refused, RequestIdentityValue } from "@pe/host-core";
import type { TimelineSource } from "./reads/work-timeline.ts";

/** What a home write is, read from its logical address: a setting owner's file or a Pod member. */
type HomeWriteOf =
  | { readonly kind: "setting"; readonly owner: string }
  | { readonly kind: "pod"; readonly pod: string; readonly member: string };
const settingFile = new RegExp(`^${productPathNames.homeSettingsDirectoryName}/([^/]+)\\.json$`);
const podFile = new RegExp(`^${productPathNames.podsDirectoryName}/([^/]+)/(.+)$`);
const homeWriteOf = (row: HomeWriteRecord): HomeWriteOf | null => {
  const setting = settingFile.exec(row.at.relPath)?.[1];
  // A Pod named `fans` is told apart by its path, never by owner name alone.
  if (setting !== undefined && Object.hasOwn(settingOwners, setting))
    return { kind: "setting", owner: setting };
  const pod = podFile.exec(row.at.relPath);
  return pod ? { kind: "pod", pod: pod[1]!, member: pod[2]! } : null;
};
const ownerUndoRefusal = (of: HomeWriteOf): string | null => {
  if (of.kind !== "setting") return null;
  const owner = settingOwners[of.owner];
  if (!owner) return null;
  if (owner.undoRefusal) return owner.undoRefusal;
  if (owner.managedBy)
    return `${of.owner} settings are managed through ${owner.managedBy} and cannot be undone from Settings.`;
  return null;
};
const placeOf = (row: HomeWriteRecord, of: HomeWriteOf) =>
  of.kind === "setting" ? `${of.owner} settings at ${row.at.tier}` : `${of.pod} ${of.member}`;
/**
 * A later write of the same file that is still in effect, or null. Display only: it previews the
 * Timeline refusal. `HomesService.undo` holds the authoritative moved-since check (the row log and
 * the file's bytes), so a stale preview still cannot write.
 */
const movedBy = (row: HomeWriteRecord, log: readonly HomeWriteRecord[]) =>
  log.find(
    (later) =>
      later.seq > row.seq &&
      later.at.tier === row.at.tier &&
      later.at.homeId === row.at.homeId &&
      later.at.relPath === row.at.relPath &&
      later.undoneBySeq === null &&
      (later.undoOfSeq === null || later.undoOfSeq < row.seq),
  ) ?? null;
const undoRefusal = (row: HomeWriteRecord, of: HomeWriteOf, log: readonly HomeWriteRecord[]) => {
  const managed = ownerUndoRefusal(of);
  if (managed) return managed;
  if (row.undoneBySeq !== null) return `This save was undone by write ${row.undoneBySeq}.`;
  const moved = movedBy(row, log);
  return moved
    ? `${placeOf(row, of)} changed since the save (write ${moved.seq}). Nothing was written.`
    : null;
};
const timelineRow = (row: HomeWriteRecord, of: HomeWriteOf): HomeWriteRow => ({
  kind: "home-write",
  seq: row.seq,
  place: placeOf(row, of),
  tier: row.at.tier,
  relPath: row.at.relPath,
  sha256: row.sha256,
  priorSha256: row.priorSha256,
  by: row.by,
  at: new Date(row.atMs).toISOString(),
  owner: of.kind === "setting" ? of.owner : of.pod,
  undoneBySeq: row.undoneBySeq,
});
const timelineSettingsOwners = (
  works: readonly { readonly route: string }[],
  settingsOwners: readonly string[],
) => {
  const owners = new Set(settingsOwners);
  // /settings edits every declared setting owner without owning a RouteWorkspace Work.
  if (works.some((work) => work.route === "settings"))
    for (const owner of Object.keys(settingOwners)) owners.add(owner);
  return owners;
};
const refusedError = (refused: Refused) =>
  Object.assign(Error(refused.message), { status: refused.status });

/**
 * The home-write Timeline source (contract K-A5), registered by the host's composition, never on
 * import. Settings rows are this Place's tier files; a Pod member's file Work reads that member.
 */
export const homeWriteTimelineSource: TimelineSource = {
  async read(works, by, documents, settingsOwners) {
    const homeIds = new Set(homes().map((home) => homeIdOf(home.tier, home.root)));
    // ponytail: the Timeline source is handed open models but not the runtime's Pods root, so a Pod
    // file resolves under the product's Pods roots; pass the runtime's `fileHomes` in when the
    // Timeline composition carries one.
    const resolver = fileHomes(() => documents);
    const podFiles = new Set(
      works.flatMap((work) =>
        work.binding === "file" && work.route === "pods" && work.file.home.startsWith("pod:")
          ? [`${work.file.home.slice(4)}/${work.file.path}`]
          : [],
      ),
    );
    for (const work of works) {
      const document = documents.find(
        (doc) => work.binding === "document" && doc.key === work.target,
      );
      const project = projectHome(document?.projectHome);
      if (project) homeIds.add(homeIdOf("project", project));
      // A Settings file Work names its home; a `project:<id>` one resolves through the open models.
      if (work.binding === "file" && work.route === "settings") {
        const root = await resolver.resolve(work.file.home);
        const tier =
          work.file.home === "user" || work.file.home === "firm" ? work.file.home : "project";
        if (root) homeIds.add(homeIdOf(tier, root));
      }
    }
    const owners = timelineSettingsOwners(works, settingsOwners);
    const all = await homeWriteLog();
    const log = all.flatMap((row) => {
      const of = homeWriteOf(row);
      if (!of) return [];
      const shown =
        of.kind === "setting"
          ? owners.has(of.owner) && homeIds.has(row.at.homeId)
          : podFiles.has(`${of.pod}/${of.member}`);
      return shown ? [{ row, of }] : [];
    });
    const saves = log.filter(({ row }) => row.undoOfSeq === null && row.by.kind === by);
    const latest = saves.findLast(({ row }) => row.undoneBySeq === null);
    const undone = saves.findLast(({ row }) => row.undoneBySeq !== null);
    const undoneAt = undone && all.find((row) => row.seq === undone.row.undoneBySeq)?.atMs;
    return {
      rows: log.map(({ row, of }) => ({
        ...timelineRow(row, of),
        undoable: row.undoOfSeq === null && undoRefusal(row, of, all) === null,
      })),
      undo: latest
        ? {
            ref: { homeWrite: latest.row.seq, label: placeOf(latest.row, latest.of) },
            at: latest.row.atMs,
            refusal: undoRefusal(latest.row, latest.of, all),
          }
        : null,
      redo: undone
        ? {
            ref: { homeWrite: undone.row.seq, label: placeOf(undone.row, undone.of) },
            at: undoneAt ?? undone.row.atMs,
            refusal: "A home write is undone by saving again; redo is not supported.",
          }
        : null,
    };
  },
  async step(direction, ref, caller) {
    if (direction !== "undo" || !("homeWrite" in ref))
      throw Error("Home writes support undo only.");
    const row = (await homeWriteLog()).find((write) => write.seq === ref.homeWrite);
    const of = row && homeWriteOf(row);
    if (!row || !of)
      throw Error("This home write is no longer available to undo. Re-read the Timeline.");
    const managed = ownerUndoRefusal(of);
    if (managed) throw Error(managed);
    if (of.kind === "setting") {
      // Upstream HTTP/MCP doors refuse read-only client sessions before reaching Timeline undo;
      // non-human/non-pea callers still fail closed to readOnly: true (P-045).
      const identity: RequestIdentityValue = {
        requestId: randomUUID(),
        caller,
        readOnly: caller.kind !== "human" && caller.kind !== "pea",
      };
      const undone = await undoHome(row.seq, identity);
      if (!undone.ok) throw refusedError(undone.refused);
      for (const listener of listeners) listener({ tier: row.at.tier, owner: of.owner });
      return undone.value;
    }
    // A Pod member's undo passes the Pod write door, as its save did.
    const identity: RequestIdentityValue = {
      requestId: randomUUID(),
      caller,
      readOnly: caller.kind !== "human" && caller.kind !== "pea",
    };
    // effect-edge: island, phase 5
    const undone = await Effect.runPromise(
      throughPodUndoDoor(of.pod, of.member, row.at, () => undoHome(row.seq, identity)).pipe(
        Effect.provide(NodeServices.layer),
      ),
    );
    if (!undone.ok) throw refusedError(undone.refused);
    await reconcilePackageChanges();
    return undone.value;
  },
};

/** Watch the concrete user/project files consumed by this read owner, including absent files. */
export function watchSettingTiers(changed: (tier: SettingTier, owner: string) => void) {
  const watching = new Map<string, () => void>();
  return {
    read(owner: string, pointer?: string | null) {
      const tiers = readSettingTiers(owner, pointer);
      for (const tier of tiers) {
        if (tier.tier === "firm" || tier.path === null || watching.has(tier.path)) continue;
        const path = resolve(tier.path);
        let previous = JSON.stringify(tier);
        let base = dirname(path);
        while (!existsSync(base) && dirname(base) !== base) base = dirname(base);
        const refresh = () => {
          const next = JSON.stringify(readTier(tier.tier, owner, pointer));
          if (next === previous) return;
          previous = next;
          changed(tier.tier, owner);
        };
        const watcher = watch(base, { recursive: true, persistent: false }, (_event, file) => {
          const hint = file === null ? null : resolve(base, file.toString());
          const ancestor = hint === null ? "" : relative(hint, path);
          if (hint === null || (!ancestor.startsWith(`..${sep}`) && ancestor !== "..")) refresh();
        });
        watcher.on("error", () => changed(tier.tier, owner));
        watching.set(tier.path, () => watcher.close());
      }
      return tiers;
    },
    close() {
      for (const stop of watching.values()) stop();
      watching.clear();
    },
  };
}

/** Which tier's `Settings/<owner>.json` a home write moved. */
export type SettingWritten = { readonly tier: SettingTier; readonly owner: string };
const listeners = new Set<(written: SettingWritten) => void>();
/** A setting write on this host, after its file is written; the read graph invalidates its settings inputs on it. */
export const onSettingWritten = (listener: (written: SettingWritten) => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Local gateway dispatcher for host-owned tiered settings writes (keeps `call-route.ts` key-free). */
export const settingsGatewayLocal = (
  resolvePointer: (scope: { readonly documentKey?: string }) => Promise<string | undefined>,
) => ({
  "settings.tiers.write": async (
    input: unknown,
    scope: { readonly documentKey?: string } | undefined,
    ctx: { readonly caller?: Caller } | undefined,
  ) => {
    const pointer = scope ? await resolvePointer(scope) : undefined;
    const wrote = await writeSettingTier(input as never, { pointer, caller: ctx?.caller });
    if (!wrote.ok)
      throw { status: wrote.status, message: wrote.message, problem: "settings.write" };
    return wrote;
  },
});

export type SettingWrite =
  | {
      ok: true;
      tier: SettingTier;
      path: string;
      sha256: string;
      priorSha256: string | null;
      by: string;
      at: string;
    }
  | { ok: false; status: number; message: string };

type SettingChange = { readonly path: readonly string[]; readonly value: unknown };
type SettingWriteRequest = {
  readonly owner: string;
  readonly tier: SettingTier;
  readonly expectedSha256: string | null;
  readonly expectedHomeId?: string;
} & (SettingChange | { readonly changes: readonly SettingChange[] });
type SettingWriteContext = {
  pointer?: string | null;
  identity?: RequestIdentityValue;
  caller?: Caller;
  readOnly?: boolean;
  writer?: string;
  now?: () => Date;
  expectedPath?: string;
  managedBy?: string;
};
/** A validated save, ready for the Homes door. */
type PreparedSettingWrite = {
  readonly ok: true;
  readonly file: HomeFileAt;
  readonly bytes: string;
  readonly expectedSha256: string | null;
  readonly identity: RequestIdentityValue;
  readonly done: (write: {
    readonly sha256: string | null;
    readonly priorSha256: string | null;
  }) => SettingWrite;
};

/** Validate the full save and build the file's next bytes; nothing is written. */
function prepareSettingWrite(
  request: SettingWriteRequest,
  context: SettingWriteContext,
): PreparedSettingWrite | Extract<SettingWrite, { ok: false }> {
  const changes = "changes" in request ? request.changes : [request];
  if (!changes.length) return { ok: false, status: 422, message: "No settings were supplied." };
  const owner = Object.hasOwn(settingOwners, request.owner)
    ? settingOwners[request.owner]
    : undefined;
  if (owner?.managedBy && context.managedBy !== owner.managedBy)
    return {
      ok: false,
      status: 422,
      message: `${request.owner} settings are managed through ${owner.managedBy} so derived state stays in sync.`,
    };
  const seen = new Set<string>();
  for (const { path, value } of changes) {
    if (
      !path.length ||
      path.some((key) => ["written", "__proto__", "constructor", "prototype"].includes(key))
    )
      return {
        ok: false,
        status: 422,
        message: "The setting path is empty or contains a reserved key.",
      };
    if (!owner?.accepts(path, value, request.tier))
      return {
        ok: false,
        status: 422,
        message: `No declared setting accepts ${request.owner} ${path.join(".")} with that value.`,
      };
    const key = JSON.stringify(path);
    if (seen.has(key))
      return { ok: false, status: 422, message: `The setting ${path.join(".")} occurs twice.` };
    seen.add(key);
  }
  const read = readTier(request.tier, request.owner, context.pointer);
  if (request.owner === "toolbar" && request.tier === "project") {
    const homeId = projectSettingsHomeId(context.pointer);
    if (!homeId || homeId !== request.expectedHomeId)
      return {
        ok: false,
        status: 409,
        message: "Project toolbar settings home changed. Reopen the toolbar menu.",
      };
  }
  if (read.home === null || read.path === null)
    return { ok: false, status: 404, message: read.notFound ?? `No ${request.tier} home` };
  if (context.expectedPath !== undefined && read.path !== context.expectedPath)
    return {
      ok: false,
      status: 409,
      message: `The setting home changed since binding: expected ${context.expectedPath}, now ${read.path}. Nothing was written.`,
    };
  if (read.error !== undefined)
    return {
      ok: false,
      status: 422,
      message: `${read.path} can't be read, so it is kept as it is: ${read.error}`,
    };
  if (read.sha256 !== request.expectedSha256)
    return { ok: false, status: 409, message: `${read.path} changed since it was read.` };
  const at = (context.now?.() ?? new Date()).toISOString();
  const by = context.writer ?? userInfo().username;
  const next = structuredClone((read.json ?? {}) as Record<string, unknown>);
  for (const { path, value } of changes) {
    let node = next;
    for (const key of path.slice(0, -1)) {
      const child = node[key];
      node = node[key] =
        child !== null && typeof child === "object" && !Array.isArray(child)
          ? (child as Record<string, unknown>)
          : {};
    }
    const leaf = path.at(-1)!;
    if (value == null) delete node[leaf];
    else node[leaf] = value;
  }
  next.written = { by, at };
  const path = read.path;
  const caller = context.identity?.caller ?? context.caller ?? { kind: "human", via: "local" };
  // P-045: prefer the door's real RequestIdentity; callers that pass only `caller` carry explicit
  // `readOnly` when available and fail closed for non-human/non-pea callers (HTTP doors refuse
  // read-only `client` sessions upstream).
  const identity: RequestIdentityValue = context.identity ?? {
    requestId: randomUUID(),
    caller,
    readOnly: context.readOnly ?? (caller.kind !== "human" && caller.kind !== "pea"),
  };
  return {
    ok: true,
    file: { tier: request.tier, root: read.home, path, pointer: context.pointer ?? null },
    bytes: `${JSON.stringify(next, null, 2)}\n`,
    expectedSha256: request.expectedSha256,
    identity,
    done: (write) => {
      for (const listener of listeners) listener({ tier: request.tier, owner: request.owner });
      return {
        ok: true,
        tier: request.tier,
        path,
        sha256: write.sha256 ?? "",
        priorSha256: write.priorSha256,
        by,
        at,
      };
    },
  };
}

const settingRefusal = (path: string, outcome: Extract<HomeOutcome<unknown>, { ok: false }>) =>
  outcome.refused.problem === "home.conflict"
    ? {
        ok: false as const,
        status: 409,
        message: `${path} changed since it was read. ${outcome.refused.message}`,
      }
    : { ok: false as const, status: outcome.refused.status, message: outcome.refused.message };

/** Validate the full save and replace one file on the original SHA, with one `home_write` row. */
export async function writeSettingTier(
  request: SettingWriteRequest,
  context: SettingWriteContext = {},
): Promise<SettingWrite> {
  const prepared = prepareSettingWrite(request, context);
  if (!prepared.ok) return prepared;
  const wrote = await applyHome(
    prepared.file,
    prepared.bytes,
    prepared.expectedSha256,
    prepared.identity,
  );
  return wrote.ok ? prepared.done(wrote.value) : settingRefusal(prepared.file.path, wrote);
}

/**
 * File first (ADR 0072 seam 5): save the tier file, then run `then`. When `then` fails the save is
 * undone, and the answer names what changed and what was restored; it never says nothing changed.
 */
export async function writeSettingTierThen<A>(
  request: SettingWriteRequest,
  context: SettingWriteContext,
  then: () => Promise<A>,
  thenRefused: (error: unknown) => Refused,
): Promise<
  (SettingWrite & { ok: false }) | { ok: true; write: SettingWrite & { ok: true }; result: A }
> {
  const prepared = prepareSettingWrite(request, context);
  if (!prepared.ok) return prepared;
  const wrote = await applyHomeThen(
    prepared.file,
    prepared.bytes,
    prepared.expectedSha256,
    prepared.identity,
    then,
    thenRefused,
  );
  if (!wrote.ok) return settingRefusal(prepared.file.path, wrote);
  return {
    ok: true,
    write: prepared.done(wrote.value.write) as SettingWrite & { ok: true },
    result: wrote.value.result,
  };
}
