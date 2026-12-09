import { eq } from "drizzle-orm";
import { peDbSchema } from "@pe/host-internal/sqlite";
import {
  projectSettingsHomeId,
  readSettingTiers,
  readTier,
} from "@pe/host-internal/settings-files";
import { settingOwners } from "@pe/mcps/product-contracts";
/**
 * Tiered settings (ADR 0037 rule 8; homes MAP slice 6b): `Settings/<owner>.json` in the user home,
 * the target model's project home and the firm home. A read returns every tier's file as it stands
 * with the home it came from, so a sheet can say which tier served a value. A write goes through
 * the one home write door (`writeHome`: compare-and-swap, prior bytes kept) and records a home-write receipt.
 */
import { existsSync, readFileSync, watch } from "node:fs";
import { userInfo } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import type { Caller, HomeWriteRow, SettingTier } from "@pe/agent-contracts";
import { homeWriteRowSchema, refuse } from "@pe/agent-contracts";
import { z } from "zod";
import { projectHome, homes } from "@pe/host-contracts/product-paths";
import { productPathNames } from "@pe/host-contracts/contracts";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { firmOwner } from "@pe/host-internal/read-graph";
import { homeKind, rested, writeHome, type HomeWrite } from "@pe/host-contracts/kinds";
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

export interface HomeWriteSource {
  rows(filter: { owner: string; homes: readonly string[] }): HomeWriteRow[];
  step(ref: { home: string; sha256: string }, by: Caller): HomeWrite;
}

type SettingChangeSource = "write" | "undo" | "redo" | "external";
type SettingReconcileContext = {
  readonly owner: string;
  readonly tier: SettingTier;
  readonly source: SettingChangeSource;
  /** Parsed JSON that a transactional write/undo is about to commit to `tier`. */
  readonly proposedJson?: unknown;
  /** Expected current file SHA-256 for `tier`, checked before mutating derived state. */
  readonly expectedSha256?: string | null;
  /**
   * Commit callback for transactional paths (Undo/Redo). When supplied, the reconciler runs
   * `commit()` only after derived state converges; if reconciliation fails, `commit()` is not
   * called and the setting file + ledger stay untouched.
   */
  readonly commit?: () => HomeWrite;
};
type SettingReconcileResult =
  | { readonly ok: true; readonly wrote?: HomeWrite }
  | { readonly ok: false; readonly message: string };
type SettingReconciler = (context: SettingReconcileContext) => Promise<SettingReconcileResult>;

const reconcilers = new Map<string, SettingReconciler>();

/**
 * Register the single derived-state reconciler for a setting owner so generic Undo/Redo and
 * external file edits converge through the same owner as direct saves.
 */
export function registerSettingReconciler(
  owner: string,
  reconciler: SettingReconciler,
): () => void {
  reconcilers.set(owner, reconciler);
  return () => {
    if (reconcilers.get(owner) === reconciler) reconcilers.delete(owner);
  };
}

/** Notify every registered setting reconciler that a tier root changed (e.g. firm home updated). */
export async function reconcileAllSettingOwners(
  tier: SettingTier,
  source: SettingChangeSource,
): Promise<void> {
  for (const [owner, reconciler] of reconcilers) {
    await reconciler({ owner, tier, source }).catch(() => {});
  }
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
const undoRefusal = (row: HomeWriteRow): string | null => {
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
function prepareHomeUndo(ref: { home: string; sha256: string }, by: Caller) {
  // StepRef.home identifies the file, as C2's second-source door requires, not just its root.
  const log = events();
  const active = new Set(activeWrites(log));
  const found = log.findLast(
    ({ row }) => active.has(row) && row.path === ref.home && row.sha256 === ref.sha256,
  );
  if (!found) throw Error("This home write is no longer available to undo. Re-read the Timeline.");
  const { row } = found;
  if (by.kind !== row.by.kind || (by.kind !== "human" && by.kind !== "pea"))
    throw Error("Only the save's author can undo it.");
  const refusal = undoRefusal(row);
  if (refusal) throw Error(refusal);
  const file = tierFileKind.in(hostState().home({ root: row.home, tier: row.tier }), row.owner);
  if (file.path !== row.path)
    throw Error("The home write path does not match its owner. The file is kept.");
  const prior = row.priorSha256 === null ? null : rested(hostState(), row.priorSha256);
  if (prior?.kind !== "ok")
    throw Error("The prior bytes are unavailable or damaged. The file is kept.");
  return { found, row, file, prior };
}

function commitHomeUndo(prepared: ReturnType<typeof prepareHomeUndo>, by: Caller): HomeWrite {
  const { found, row, file, prior } = prepared;
  const wrote = writeHome(file, prior.bytes, row.sha256);
  if (wrote.ok) {
    hostPeDb().transaction("home-undo", (tx) =>
      tx
        .update(homeWrite)
        .set({ undoneAt: new Date().toISOString(), undoneByJson: JSON.stringify(by) })
        .where(eq(homeWrite.seq, found.seq))
        .run(),
    );
    notifySettingWritten();
  }
  return wrote;
}

export const homeWriteSource: HomeWriteSource = {
  rows: ({ owner, homes }) =>
    events()
      .map(({ row }) => row)
      .filter((row) => row.owner === owner && homes.includes(row.home)),
  step(ref, by) {
    const prepared = prepareHomeUndo(ref, by);
    const wrote = commitHomeUndo(prepared, by);
    if (wrote.ok) {
      const reconciler = reconcilers.get(prepared.row.owner);
      if (reconciler) {
        void reconciler({
          owner: prepared.row.owner,
          tier: prepared.row.tier,
          source: "undo",
        }).catch(() => {});
      }
    }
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
  read(works, by, documents, settingsOwners) {
    const roots = new Set(homes().map((home) => home.root));
    for (const work of works) {
      const document = documents.find(
        (doc) => work.binding === "document" && doc.key === work.target,
      );
      const project = projectHome(document?.projectHome);
      if (project) roots.add(project);
    }
    const owners = timelineSettingsOwners(works, settingsOwners);
    const all = events();
    const active = new Set(activeWrites(all));
    const log = all.filter(({ row }) => owners.has(row.owner) && roots.has(row.home));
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
    const prepared = prepareHomeUndo(ref, caller);
    const reconciler = reconcilers.get(prepared.row.owner);
    if (!reconciler) return commitHomeUndo(prepared, caller);
    let proposedJson: unknown;
    try {
      proposedJson = JSON.parse(prepared.prior.bytes.toString("utf8"));
    } catch {
      proposedJson = undefined;
    }
    const reconciled = await reconciler({
      owner: prepared.row.owner,
      tier: prepared.row.tier,
      source: direction,
      proposedJson,
      expectedSha256: prepared.row.sha256,
      commit: () => commitHomeUndo(prepared, caller),
    });
    if (!reconciled.ok) {
      return refuse("refused", reconciled.message, "Retry once derived state can be updated.");
    }
    return reconciled.wrote ?? commitHomeUndo(prepared, caller);
  },
});

/** A tier's home for the target model: its folder and its name, or why there is none. */
/** Watch the concrete user/project (and optionally firm) files consumed by this read owner, including absent files. */
export function watchSettingTiers(changed: () => void, options?: { includeFirm?: boolean }) {
  const watching = new Map<string, { path: string; close: () => void }>();
  const includeFirm = options?.includeFirm === true;
  return {
    read(owner: string, pointer?: string | null) {
      const tiers = readSettingTiers(owner, pointer);
      for (const tier of tiers) {
        if ((!includeFirm && tier.tier === "firm") || tier.path === null) continue;
        const key = `${tier.tier}:${owner}`;
        const existing = watching.get(key);
        if (existing?.path === tier.path) continue;
        if (existing) {
          existing.close();
          watching.delete(key);
        }
        const path = resolve(tier.path);
        let previous = JSON.stringify(tier);
        let base = dirname(path);
        while (!existsSync(base) && dirname(base) !== base) base = dirname(base);
        const refresh = () => {
          const next = JSON.stringify(readTier(tier.tier, owner, pointer));
          if (next === previous) return;
          previous = next;
          const reconciler = reconcilers.get(owner);
          if (reconciler) {
            void reconciler({ owner, tier: tier.tier, source: "external" }).catch(() => {});
          }
          changed();
        };
        try {
          const watcher = watch(base, { recursive: true, persistent: false }, (_event, file) => {
            const hint = file === null ? null : resolve(base, file.toString());
            const ancestor = hint === null ? "" : relative(hint, path);
            if (hint === null || (!ancestor.startsWith(`..${sep}`) && ancestor !== "..")) refresh();
          });
          watcher.on("error", changed);
          watching.set(key, { path: tier.path, close: () => watcher.close() });
        } catch {
          // A firm root on an inaccessible or unwatchable share must not break user-tier watches.
          if (tier.tier !== "firm") throw new Error(`Unable to watch ${base}`);
        }
      }
      return tiers;
    },
    close() {
      for (const entry of watching.values()) entry.close();
      watching.clear();
    },
  };
}

const listeners = new Set<() => void>();
/** Notify listeners that a setting changed (read-graph invalidation and `/feed` refresh). */
export function notifySettingWritten(): void {
  for (const listener of listeners) listener();
}
/** A setting write on this host; the read graph invalidates its settings inputs on it. */
export const onSettingWritten = (listener: () => void) => {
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
  const wrote = hostPeDb().transaction("home-write", (tx) => {
    const written = writeHome(file, bytes, request.expectedSha256);
    if (!written.ok) return written;
    const row: HomeWriteRow = {
      kind: "home-write",
      place,
      path: file.path,
      home: read.home!,
      owner: request.owner,
      tier: request.tier,
      sha256: written.sha256,
      priorSha256: written.priorSha256,
      by: context.caller ?? { kind: "human", via: "local" },
      at,
    };
    tx.insert(homeWrite)
      .values({
        path: row.path,
        home: row.home,
        owner: row.owner,
        sha256: row.sha256,
        priorSha256: row.priorSha256,
        rowJson: JSON.stringify(row),
      })
      .run();
    return written;
  });
  if (!wrote.ok)
    return { ok: false, status: 409, message: `${read.path} changed since it was read.` };
  notifySettingWritten();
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
