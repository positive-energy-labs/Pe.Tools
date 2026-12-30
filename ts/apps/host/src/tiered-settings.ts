import { NodeServices } from "@effect/platform-node";
import { homeWriteRowSchema, type Caller, type SettingTier } from "@pe/host-contracts/agent";
import { projectSettingsHomeId, readTier } from "@pe/host-internal/settings-files";
import { desktopProject } from "@pe/host-internal/home-files";
import { homes, projectHomeAcceptance } from "@pe/host-internal/target-homes";
import { settingOwner, settingOwnerNames } from "@pe/product-catalog/contracts";
import { Effect, type Context } from "effect";
import { z } from "zod";
import { fileHomes } from "./file-homes.ts";
import {
  applyHome,
  applyHomeThen,
  homeIdOf,
  homeWriteLog,
  undoHome,
  type HomeFileAt,
  type HomeOutcome,
  type HomesServices,
  type HomeWriteRecord,
} from "./home-apply.ts";
import { reconcilePackageChanges } from "./pod-index.ts";
import { throughPodUndoDoor } from "./settings.ts";
import { userInfo } from "node:os";

import { productPathNames } from "@pe/host-contracts/contracts";
import { workAuthor, Refused, type RequestIdentityValue } from "@pe/host-core";
import type { TimelineSource } from "./reads/work-timeline.ts";

type HomeWriteRow = z.infer<typeof homeWriteRowSchema>;

type HomeWriteOf =
  | { readonly kind: "setting"; readonly owner: string }
  | { readonly kind: "pod"; readonly pod: string; readonly member: string };
const settingFile = new RegExp(`^${productPathNames.homeSettingsDirectoryName}/([^/]+)\\.json$`);
const podFile = new RegExp(`^${productPathNames.podsDirectoryName}/([^/]+)/(.+)$`);
const homeWriteOf = (row: HomeWriteRecord): HomeWriteOf | null => {
  const setting = settingFile.exec(row.at.relPath)?.[1];
  if (setting !== undefined && settingOwner(setting)) return { kind: "setting", owner: setting };
  const pod = podFile.exec(row.at.relPath);
  return pod ? { kind: "pod", pod: pod[1]!, member: pod[2]! } : null;
};
export const personOnlyRefusal = (owner: string, caller: Caller): string | null =>
  caller.kind === "human" ? null : (settingOwner(owner)?.personOnly ?? null);
const ownerUndoRefusal = (of: HomeWriteOf, caller?: Caller): string | null => {
  if (of.kind !== "setting") return null;
  const owner = settingOwner(of.owner);
  if (!owner) return null;
  if (owner.undoRefusal) return owner.undoRefusal;
  if (owner.managedBy)
    return `${of.owner} settings are managed through ${owner.managedBy} and cannot be undone from Settings.`;
  return caller ? personOnlyRefusal(of.owner, caller) : null;
};
const placeOf = (row: HomeWriteRecord, of: HomeWriteOf) =>
  of.kind === "setting" ? `${of.owner} settings at ${row.at.tier}` : `${of.pod} ${of.member}`;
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
  by: workAuthor(row.by)?.by ?? "unknown",
  at: new Date(row.atMs).toISOString(),
  owner: of.kind === "setting" ? of.owner : of.pod,
  undoneBySeq: row.undoneBySeq,
});
const timelineSettingsOwners = (
  works: readonly { readonly route: string }[],
  settingsOwners: readonly string[],
) => {
  const owners = new Set(settingsOwners);
  if (works.some((work) => work.route === "settings"))
    for (const owner of settingOwnerNames()) owners.add(owner);
  return owners;
};
const refusedError = (refused: Refused) =>
  Object.assign(Error(refused.message), { status: refused.status });

export function createHomeWriteTimelineSource(
  services: Context.Context<HomesServices>,
): TimelineSource {
  return {
    async read(works, by, documents, settingsOwners) {
      const homeIds = new Set(homes().map((home) => homeIdOf(home.tier, home.root)));
      const resolver = fileHomes(() => documents);
      const podFiles = new Set(
        works.flatMap((work) =>
          work.binding === "file" && work.route === "pods" && work.file.home.startsWith("pod:")
            ? [`${work.file.home.slice(4)}/${work.file.path}`]
            : [],
        ),
      );
      for (const work of works) {
        if (work.binding === "document") {
          const rows = documents.filter((doc) => doc.key === work.target);
          if (rows.length === 1) {
            const project = projectHomeAcceptance(rows[0]!.projectHome);
            if (project.kind === "bound") homeIds.add(desktopProject(project).storageId);
          }
        }
        if (work.binding === "file" && work.route === "settings") {
          const root = await resolver.resolve(work.file.home);
          const tier =
            work.file.home === "user" || work.file.home === "firm" ? work.file.home : "project";
          if (root) homeIds.add(homeIdOf(tier, root));
        }
      }
      const owners = timelineSettingsOwners(works, settingsOwners);
      const all = await homeWriteLog(services);
      const log = all.flatMap((row) => {
        const of = homeWriteOf(row);
        if (!of) return [];
        const shown =
          of.kind === "setting"
            ? owners.has(of.owner) && homeIds.has(row.at.homeId)
            : podFiles.has(`${of.pod}/${of.member}`);
        if (!shown) return [];
        const ownSave = row.undoOfSeq === null && by !== null && workAuthor(row.by)?.key === by;
        return [{ row, of, ownSave }];
      });
      const saves = log.filter(({ ownSave }) => ownSave);
      const latest = saves.findLast(({ row }) => row.undoneBySeq === null);
      const undone = saves.findLast(({ row }) => row.undoneBySeq !== null);
      const undoneAt = undone && all.find((row) => row.seq === undone.row.undoneBySeq)?.atMs;
      return {
        rows: log.map(({ row, of, ownSave }) => ({
          ...timelineRow(row, of),
          undoable: ownSave && undoRefusal(row, of, all) === null,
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
    async step(direction, ref, writer) {
      if (direction !== "undo" || !("homeWrite" in ref))
        throw Error("Home writes support undo only.");
      const row = (await homeWriteLog(services)).find((write) => write.seq === ref.homeWrite);
      const author = workAuthor(writer.caller)?.key;
      const of = row && homeWriteOf(row);
      if (!row || !of || row.undoOfSeq !== null || !author || workAuthor(row.by)?.key !== author)
        throw Error("This home write is no longer available to undo. Re-read the Timeline.");
      const managed = ownerUndoRefusal(of, writer.caller);
      if (managed) throw Error(managed);
      if (of.kind === "setting") {
        const undone = await undoHome(services, row.seq, writer);
        if (!undone.ok) throw refusedError(undone.refused);
        return undone.value;
      }
      // effect-edge: island, phase 5
      const undone = await Effect.runPromise(
        throughPodUndoDoor(of.pod, of.member, row.at, () => undoHome(services, row.seq, writer), {
          homesServices: services,
        }).pipe(Effect.provide(NodeServices.layer)),
      );
      if (!undone.ok) throw refusedError(undone.refused);
      await reconcilePackageChanges();
      return undone.value;
    },
  };
}

export const settingsGatewayLocal = (
  resolvePointer: (scope: { readonly documentKey?: string }) => Promise<string | undefined>,
  services: Context.Context<HomesServices>,
) => ({
  "settings.tiers.write": async (
    input: unknown,
    scope: { readonly documentKey?: string } | undefined,
    {
      identity,
      expectedPath,
    }: { readonly identity: RequestIdentityValue; readonly expectedPath?: string },
  ) => {
    const pointer = scope ? await resolvePointer(scope) : undefined;
    const wrote = await writeSettingTier(input as never, {
      pointer,
      identity,
      services,
      expectedPath,
    });
    if (!wrote.ok)
      throw new Refused({
        next: { kind: "again" },
        problem: "settings.write",
        status: wrote.status,
        message: wrote.message,
      });
    const { seq: _seq, ...wire } = wrote;
    return wire;
  },
});

export type SettingWrite =
  | {
      ok: true;
      seq: number;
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
  readonly services: Context.Context<HomesServices>;
  readonly identity: RequestIdentityValue;
  pointer?: string | null;
  writer?: string;
  now?: () => Date;
  expectedPath?: string;
  managedBy?: string;
};
type PreparedSettingWrite = {
  readonly ok: true;
  readonly file: HomeFileAt;
  readonly bytes: string;
  readonly expectedSha256: string | null;
  readonly identity: RequestIdentityValue;
  readonly done: (write: {
    readonly seq: number;
    readonly sha256: string | null;
    readonly priorSha256: string | null;
  }) => SettingWrite;
};

function prepareSettingWrite(
  request: SettingWriteRequest,
  context: SettingWriteContext,
): PreparedSettingWrite | Extract<SettingWrite, { ok: false }> {
  const changes = "changes" in request ? request.changes : [request];
  if (!changes.length) return { ok: false, status: 422, message: "No settings were supplied." };
  const owner = settingOwner(request.owner);
  if (owner?.managedBy && context.managedBy !== owner.managedBy)
    return {
      ok: false,
      status: 422,
      message: `${request.owner} settings are managed through ${owner.managedBy} so derived state stays in sync.`,
    };
  const personOnly = personOnlyRefusal(request.owner, context.identity.caller);
  if (personOnly) return { ok: false, status: 403, message: personOnly };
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
  if (
    request.tier === "project" &&
    (request.owner === "toolbar" || request.expectedHomeId !== undefined)
  ) {
    const homeId = projectSettingsHomeId(context.pointer);
    if (!homeId || homeId !== request.expectedHomeId)
      return {
        ok: false,
        status: 409,
        message:
          request.owner === "toolbar"
            ? "Project toolbar settings home changed. Reopen the toolbar menu."
            : "Project settings home changed. Reopen the settings file.",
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
  const identity = context.identity;
  return {
    ok: true,
    file: { tier: request.tier, root: read.home, path, pointer: context.pointer ?? null },
    bytes: `${JSON.stringify(next, null, 2)}\n`,
    expectedSha256: request.expectedSha256,
    identity,
    done: (write) => ({
      ok: true,
      seq: write.seq,
      tier: request.tier,
      path,
      sha256: write.sha256 ?? "",
      priorSha256: write.priorSha256,
      by,
      at,
    }),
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

export async function writeSettingTier(
  request: SettingWriteRequest,
  context: SettingWriteContext,
): Promise<SettingWrite> {
  const prepared = prepareSettingWrite(request, context);
  if (!prepared.ok) return prepared;
  const wrote = await applyHome(
    context.services,
    prepared.file,
    prepared.bytes,
    prepared.expectedSha256,
    prepared.identity,
  );
  return wrote.ok ? prepared.done(wrote.value) : settingRefusal(prepared.file.path, wrote);
}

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
    context.services,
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
