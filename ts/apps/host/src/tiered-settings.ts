import { eq } from "drizzle-orm";
import { peDbSchema } from "@pe/host-internal/sqlite";
import {
  projectSettingsHomeId,
  readSettingTiers,
  readTier,
} from "@pe/host-internal/settings-files";
import { applyHomeFile, homeWriteFile, publishRecorded } from "./home-apply.ts";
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
 * the one file Apply door (`applyHomeFile`), which records its `home_write` row before it lands.
 * The Settings route's file Work doors over it are `settings-file-work.ts`.
 */
import { existsSync, readFileSync, watch } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Caller, HomeWriteRow, SettingTier } from "@pe/host-contracts/agent";
import { homeWriteRowSchema } from "@pe/host-contracts/agent";
import { z } from "zod";
import { projectHome, homes } from "@pe/host-contracts/node/product-paths";
import { productPathNames } from "@pe/host-contracts/contracts";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import { firmOwner } from "@pe/host-internal/read-graph";
import { homeKind, rested, type StoredFile } from "@pe/host-contracts/node/kinds";
import type { HomeWrite } from "@pe/host-contracts/storage-types";
import { hostPeDb, hostState } from "./host-ownership.ts";
import { registerTimelineSource } from "./reads/work-timeline.ts";
const tierFileKind = homeKind({
  schema: z.unknown(),
  segments: (owner: string) => [
    productPathNames.homeSettingsDirectoryName,
    `${firmOwner.parse(owner)}.json`,
  ],
  place: (owner) => `${owner} settings`,
});

interface HomeWriteSource {
  rows(filter: { owner: string; homes: readonly string[] }): HomeWriteRow[];
  step(ref: { home: string; sha256: string }, by: Caller): Promise<HomeWrite>;
}
/** One saved home write (`pe.db` `home_write`), and when its undo landed. */
type HomeWriteEvent = {
  readonly seq: number;
  readonly row: HomeWriteRow;
  readonly undoneAt: string | null;
};
const { homeWrite } = peDbSchema;
const events = (): HomeWriteEvent[] =>
  hostPeDb()
    .db.select({
      seq: homeWrite.seq,
      rowJson: homeWrite.rowJson,
      undoneAt: homeWrite.undoneAt,
    })
    .from(homeWrite)
    .orderBy(homeWrite.seq)
    .all()
    .flatMap(({ seq, rowJson, undoneAt }) => {
      // A row today's decoder refuses grants no undo.
      const row = homeWriteRowSchema.safeParse(JSON.parse(rowJson));
      return row.success ? [{ seq, row: row.data, undoneAt }] : [];
    });
const activeWrites = (log = events()) => {
  const writes = log.map(({ row }) => row);
  const active = log.flatMap(({ row, undoneAt }) => (undoneAt === null ? [row] : []));
  // A crash can land the restore before its undo is recorded. The actual prior bytes consume
  // that save and the later saves of this file, including after an older undo lands next.
  const restored = new Set<HomeWriteRow>();
  for (const path of new Set(writes.map((row) => row.path))) {
    let hash: string;
    try {
      hash = sha256Hex(readFileSync(path));
    } catch {
      continue;
    }
    let afterRestore = false;
    for (const row of writes.filter((row) => row.path === path)) {
      if (row.priorSha256 === hash && row.sha256 !== hash) afterRestore = true;
      if (afterRestore) restored.add(row);
    }
  }
  return active.filter((row) => !restored.has(row));
};
/**
 * A Settings row is exactly a write of its owner's `Settings/<owner>.json` in its home. Pod member
 * saves share the `home_write` log with the Pod id as owner, so a Pod named `fans` is told apart by
 * its path, never by owner name alone: it never reaches /settings or a setting owner's undo policy.
 */
const isSettingRow = (row: HomeWriteRow) =>
  Object.hasOwn(settingOwners, row.owner) &&
  row.path ===
    tierFileKind.in(hostState().home({ root: row.home, tier: row.tier }), row.owner).path;
const ownerUndoRefusal = (row: HomeWriteRow): string | null => {
  const owner = isSettingRow(row) ? settingOwners[row.owner] : undefined;
  if (!owner) return null;
  if (owner.undoRefusal) return owner.undoRefusal;
  if (owner.managedBy)
    return `${row.owner} settings are managed through ${owner.managedBy} and cannot be undone from Settings.`;
  return null;
};
const undoRefusal = (row: HomeWriteRow): string | null => {
  const managed = ownerUndoRefusal(row);
  if (managed) return managed;
  if (row.priorSha256 === null)
    return "This file was new. Undo of a first home write is not supported; the file is kept.";
  if (rested(hostState(), row.priorSha256).kind !== "ok")
    return "The prior bytes are unavailable or damaged. The file is kept.";
  try {
    return sha256Hex(readFileSync(row.path)) === row.sha256
      ? null
      : `${row.path} changed since the save. Nothing was written.`;
  } catch {
    return `${row.path} cannot be read. The file is kept.`;
  }
};
const homeWriteSource: HomeWriteSource = {
  rows: ({ owner, homes }) =>
    events()
      .map(({ row }) => row)
      .filter((row) => isSettingRow(row) && row.owner === owner && homes.includes(row.home)),
  async step(ref, by) {
    // StepRef.home identifies the file, as C2's second-source door requires, not just its root.
    const log = events();
    const active = new Set(activeWrites(log));
    const found = log.findLast(
      ({ row }) => active.has(row) && row.path === ref.home && row.sha256 === ref.sha256,
    );
    if (!found)
      throw Error("This home write is no longer available to undo. Re-read the Timeline.");
    const { row } = found;
    if (by.kind !== row.by.kind || (by.kind !== "human" && by.kind !== "pea"))
      throw Error("Only the save's author can undo it.");
    const refusal = undoRefusal(row);
    if (refusal) throw Error(refusal);
    const prior = row.priorSha256 === null ? null : rested(hostState(), row.priorSha256);
    if (prior?.kind !== "ok")
      throw Error("The prior bytes are unavailable or damaged. The file is kept.");
    // The undo mark commits before the restore publishes; a restore that fails to publish clears it.
    const db = hostPeDb();
    const mark = (undone: { at: string; by: string } | null) =>
      db.transaction(undone ? "home-undo" : "home-undo-retract", (tx) =>
        tx
          .update(homeWrite)
          .set({ undoneAt: undone?.at ?? null, undoneByJson: undone?.by ?? null })
          .where(eq(homeWrite.seq, found.seq))
          .run(),
      );
    const restore = (file: StoredFile<unknown, "home">) =>
      publishRecorded(
        file,
        prior.bytes,
        row.sha256,
        () => mark({ at: new Date().toISOString(), by: JSON.stringify(by) }),
        () => mark(null),
      );
    if (isSettingRow(row)) {
      const file = homeWriteFile(row);
      if (!file) throw Error("The home write path does not match its owner. The file is kept.");
      const wrote = restore(file);
      if (wrote.ok)
        for (const listener of listeners) listener({ tier: row.tier, owner: row.owner });
      return wrote;
    }
    // Any other row is a Pod member save: its undo passes the Pod write door, as the save did.
    // effect-edge: island, phase 5
    const wrote = await Effect.runPromise(
      throughPodUndoDoor(row.owner, row.path, restore).pipe(Effect.provide(NodeServices.layer)),
    );
    if (wrote.ok) await reconcilePackageChanges();
    return wrote;
  },
};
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

registerTimelineSource({
  async read(works, by, documents, settingsOwners) {
    const roots = new Set(homes().map((home) => home.root));
    // ponytail: the Timeline source is handed open models but not the runtime's Pods root, so a Pod
    // file resolves under the product's Pods roots; pass the runtime's `fileHomes` in when the
    // Timeline composition carries one.
    const resolver = fileHomes(() => documents);
    // A Pod member's file Work reads the home writes of that one file.
    const podFiles = new Set(
      await Promise.all(
        works.flatMap((work) =>
          work.binding === "file" && work.route === "pods"
            ? [
                resolver
                  .resolve(work.file.home)
                  .then((root) => root && join(root, ...work.file.path.split("/"))),
              ]
            : [],
        ),
      ),
    );
    for (const work of works) {
      const document = documents.find(
        (doc) => work.binding === "document" && doc.key === work.target,
      );
      const project = projectHome(document?.projectHome);
      if (project) roots.add(project);
      // A Settings file Work names its home; a `project:<id>` one resolves through the open models.
      if (work.binding === "file" && work.route === "settings") {
        const root = await resolver.resolve(work.file.home);
        if (root) roots.add(root);
      }
    }
    const owners = timelineSettingsOwners(works, settingsOwners);
    const all = events();
    const active = new Set(activeWrites(all));
    const log = all.filter(
      ({ row }) =>
        (isSettingRow(row) && owners.has(row.owner) && roots.has(row.home)) ||
        podFiles.has(row.path),
    );
    const rows = log.map(({ row }) => row);
    const latest = rows.findLast((row) => active.has(row) && row.by.kind === by);
    const undoneEvent = log.findLast(({ row }) => !active.has(row) && row.by.kind === by);
    const undone = undoneEvent?.row;
    const undoneAt = undoneEvent?.undoneAt ?? undefined;
    return {
      rows: rows.map((row) => ({ ...row, undoable: active.has(row) && undoRefusal(row) === null })),
      undo: latest
        ? {
            ref: { home: latest.path, sha256: latest.sha256, label: latest.place },
            at: Date.parse(latest.at),
            refusal: undoRefusal(latest),
          }
        : null,
      redo: undone
        ? {
            ref: { home: undone.path, sha256: undone.sha256, label: undone.place },
            at: Date.parse(undoneAt ?? undone.at),
            refusal: "A home write is undone by saving again; redo is not supported.",
          }
        : null,
    };
  },
  async step(direction, ref, caller) {
    if (direction !== "undo" || !("home" in ref)) throw Error("Home writes support undo only.");
    return homeWriteSource.step(ref, caller);
  },
});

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
  | { ok: false; status: 404 | 409 | 422; message: string };

type SettingChange = { readonly path: readonly string[]; readonly value: unknown };
type SettingWriteRequest = {
  readonly owner: string;
  readonly tier: SettingTier;
  readonly expectedSha256: string | null;
  readonly expectedHomeId?: string;
} & (SettingChange | { readonly changes: readonly SettingChange[] });

/** Validate the full save and replace one file on the original SHA, with one undo record. */
export function writeSettingTier(
  request: SettingWriteRequest,
  context: {
    pointer?: string | null;
    caller?: Caller;
    writer?: string;
    now?: () => Date;
    expectedPath?: string;
    managedBy?: string;
  } = {},
): SettingWrite {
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
  const file = tierFileKind.in(
    hostState().home({ root: read.home, tier: request.tier }),
    request.owner,
  );
  const bytes = `${JSON.stringify(next, null, 2)}\n`;
  const place = `${request.owner} ${changes.map(({ path }) => path.join(".")).join(", ")} at ${request.tier}${read.name ? ` (${read.name})` : ""}`;
  const wrote = applyHomeFile(file, bytes, request.expectedSha256, {
    place,
    home: read.home,
    owner: request.owner,
    tier: request.tier,
    by: context.caller ?? { kind: "human", via: "local" },
    at,
  });
  if (!wrote.ok)
    return { ok: false, status: 409, message: `${read.path} changed since it was read.` };
  for (const listener of listeners) listener({ tier: request.tier, owner: request.owner });
  return {
    ok: true,
    tier: request.tier,
    path: read.path,
    sha256: wrote.sha256,
    priorSha256: wrote.priorSha256,
    by,
    at,
  };
}
