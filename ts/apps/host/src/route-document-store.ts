import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  readState,
  stateValue,
  StateUnavailable,
  read as readStoredFile,
  updateState,
  stateKind,
  type StateDirectory,
  type StoredFile,
} from "@pe/host-contracts/kinds";
import type { RouteDocumentStore } from "@pe/runtime";
import { READ_VALUE_BYTES } from "@pe/host-internal/reads/evaluator";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";

const recordSchema = z
  .object({
    format: z.literal("route-state-record-v2"),
    targetKey: z.string(),
    route: z.string(),
    value: z.unknown(),
  })
  .refine(({ value }) => value !== undefined, "Missing Work value");
const moveSchema = z
  .object({
    fromTargetKey: z.string(),
    to: recordSchema,
  })
  .refine(
    ({ fromTargetKey, to }) => fromTargetKey !== to.targetKey && to.value != null,
    "Invalid Work move",
  );
/** One Save As commits every route's move in this one record (WorkCommit.tla NoSplit). */
const movesSchema = z.object({
  lineages: z.string().array().min(1),
  moves: moveSchema.array().min(1),
});
const landedSchema = z.object({ lineage: z.string() });
type StateRecord = z.infer<typeof recordSchema>;

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** The most one saved Work or links file may hold. Larger reads as unavailable, never into memory. */
const MAX_SAVED_BYTES = 16 * 1024 * 1024;
/**
 * The one bounded read for Work records and a chat's Work links: a file over 16 MiB cannot be read
 * (unavailable, so whoever links it can say so); otherwise the store reads and decodes it.
 */
export function readBounded<T>(file: StoredFile<T, "state">) {
  const size = statSync(file.path, { throwIfNoEntry: false })?.size ?? 0;
  return size > MAX_SAVED_BYTES
    ? {
        kind: "unavailable" as const,
        error: new StateUnavailable(file.path, Error(`${size} bytes is over 16 MiB`)),
      }
    : readStoredFile(file);
}

/** A Work record's file name: the store's address for `route` and its target key (`workKey`). */
export const workFileName = (targetKey: string, route: string) =>
  `${createHash("sha256").update(`${route}:${targetKey}`).digest("hex")}.json`;
const MISPLACED = "Stored Work identity does not match its address";
// The owner's 2026-12-01 ruling treats Work that fails its current decoder as absent. This policy applies
// to drafts and both move records. Unavailable files always stay in place.
const invalidWork = "discard";

/** The current Work envelope carries its identity, which every reader checks against its address. */
export function fileRouteDocumentStore(root: StateDirectory): RouteDocumentStore {
  const dir = root.path;
  const trace = {};
  const workFile = (name: string) =>
    stateKind({
      schema: recordSchema
        .refine((r) => workFileName(r.targetKey, r.route) === name, MISPLACED)
        .nullable(),
      place: () => "Work",
      segments: () => [name],
      onInvalid: invalidWork,
    }).in(root);
  const work = (targetKey: string, route: string) => workFile(workFileName(targetKey, route));
  const valueOf = <T>(file: StoredFile<T, "state">) => stateValue(readBounded(file)) ?? undefined;
  const pendingMove = stateKind({
    place: () => "Committed Work move",
    schema: movesSchema.nullable(),
    segments: () => ["pending-work-moves.json"],
    onInvalid: invalidWork,
  }).in(root);
  // One record per drained lineage event its shell install has not settled (WorkCommit.tla landed).
  const landedFile = /^landed-[a-f0-9]{64}\.json$/;
  const landedName = (lineage: string) =>
    `landed-${createHash("sha256").update(lineage).digest("hex")}.json`;
  const landedMove = (name: string) =>
    stateKind({
      place: () => "Landed Work move",
      schema: landedSchema
        .refine(({ lineage }) => landedName(lineage) === name, MISPLACED)
        .nullable(),
      segments: () => [name],
      onInvalid: invalidWork,
    }).in(root);
  const record = (targetKey: string, route: string, value: unknown): StateRecord => ({
    format: "route-state-record-v2",
    targetKey,
    route,
    value,
  });
  const files = () => {
    try {
      return readdirSync(dir)
        .filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
        .sort();
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  };

  // The host exclusively owns this local state root. Compare, publish and replay without yielding
  // so every store handle sees either side of the move. The atomically published journal owns the
  // full postimage until replay finishes. On failure leave it for the next operation or host.
  const recoverMove = () => {
    const pending = valueOf(pendingMove);
    if (!pending) return;
    const { lineages, moves } = pending;
    const writes = moves.map(({ fromTargetKey, to }) => {
      const source = work(fromTargetKey, to.route);
      const destination = work(to.targetKey, to.route);
      return {
        source,
        destination,
        to,
        fromTargetKey,
        before: valueOf(source),
        after: valueOf(destination),
      };
    });
    if (
      writes.some(
        ({ fromTargetKey, to, before, after }) =>
          (before !== undefined &&
            !isDeepStrictEqual(before, record(fromTargetKey, to.route, to.value))) ||
          (after !== undefined && !isDeepStrictEqual(after, to)),
      )
    ) {
      throw new StateUnavailable(
        pendingMove.path,
        Error("Stored Work disagrees with the committed move"),
      );
    }
    for (const { source, destination, to, before, after } of writes) {
      if (after === undefined) updateState(destination, () => to);
      if (before !== undefined) updateState(source, () => null);
      emitRuntimeTrace(trace, () => ({ kind: "work-move", phase: "replay", route: to.route }));
    }
    // The landed marker is durable before the record goes, so no crash forgets the move landed.
    for (const lineage of lineages)
      updateState(landedMove(landedName(lineage)), () => ({ lineage }));
    updateState(pendingMove, (current) => (current == null ? undefined : null));
    emitRuntimeTrace(trace, () => ({ kind: "work-move", phase: "drained" }));
  };
  return {
    retireRoutes: async (routes) => {
      try {
        recoverMove();
      } catch (error) {
        if (error instanceof StateUnavailable) return;
        throw error;
      }
      // The envelope names its route, so retirement requires no decoder for the retired value.
      for (const file of files()) {
        const account = workFile(file);
        const stored = readBounded(account);
        if (stored.kind === "ok" && stored.value && routes.has(stored.value.route))
          updateState(account, () => null);
      }
    },
    getState: async ({ targetKey, route }) => {
      recoverMove();
      return valueOf(work(targetKey, route))?.value ?? null;
    },
    landedMoves: async () => {
      recoverMove();
      let names: string[];
      try {
        names = readdirSync(dir).filter((name) => landedFile.test(name));
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
      return names.flatMap((name) => {
        const stored = valueOf(landedMove(name));
        return stored ? [stored.lineage] : [];
      });
    },
    settleMove: async (lineage) => {
      updateState(landedMove(landedName(lineage)), (current) =>
        current == null ? undefined : null,
      );
    },
    moveState: async ({ lineages, moves }) => {
      recoverMove();
      if (
        !moves.length ||
        moves.some(
          ({ route, fromTargetKey, toTargetKey, expectedSource }) =>
            expectedSource == null ||
            fromTargetKey === toTargetKey ||
            valueOf(work(toTargetKey, route)) !== undefined ||
            !isDeepStrictEqual(
              valueOf(work(fromTargetKey, route)),
              record(fromTargetKey, route, expectedSource),
            ),
        )
      )
        return false;
      // This rename is the commit point for every route at once. A move is custody transfer, so
      // source removal is part of recovery, which runs before any API can expose the
      // intermediate files, so no reader sees one route moved and another not.
      updateState(pendingMove, () => ({
        lineages: [...lineages],
        moves: moves.map(({ route, fromTargetKey, toTargetKey, expectedSource }) => ({
          fromTargetKey,
          to: record(toTargetKey, route, expectedSource),
        })),
      }));
      emitRuntimeTrace(trace, () => ({
        kind: "work-move",
        phase: "commit",
        routes: moves.map(({ route }) => route),
      }));
      recoverMove();
      return true;
    },
    setState: async ({ targetKey, route, value, rejected }) => {
      recoverMove();
      const file = work(targetKey, route);
      if (value == null) {
        if (rejected)
          stateValue(
            readState(
              file.path,
              (bytes) => {
                const current = file.kind.schema.parse(
                  JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")),
                );
                if (isDeepStrictEqual(current?.value, rejected.value)) throw Error(rejected.reason);
              },
              invalidWork,
            ),
          );
        else updateState(file, (current) => (current == null ? undefined : null));
        return;
      }
      updateState(file, () => record(targetKey, route, value));
    },
    // After settling committed moves, list Work through the same decoder as the addressed read.
    listState: async () => {
      recoverMove();
      const names = files();
      const records: { targetKey: string; route: string; value: unknown }[] = [];
      let unreadable = 0;
      // A file that could not be read at all (too large, or the read failed) is named so a chat that
      // links it can say so. One that does not decode is absent, per the owner's ruling above.
      const unreadableFiles: string[] = [];
      let bytesRead = 0;
      let truncated = names.length > 2000;
      // A snapshot reads at most 2,000 files, 16 MiB per file, and 32 MiB in total.
      for (const file of names.slice(0, 2000)) {
        try {
          // Only the snapshot's total budget is sized here; the per-file bound is `readBounded`'s,
          // whose refusal lands in the catch below as unreadable.
          const size = statSync(join(dir, file), { throwIfNoEntry: false })?.size ?? 0;
          if (size <= MAX_SAVED_BYTES && bytesRead + size > READ_VALUE_BYTES) {
            truncated = true;
            continue;
          }
          if (size <= MAX_SAVED_BYTES) bytesRead += size;
          const record = valueOf(workFile(file));
          if (record?.value != null) records.push(record);
        } catch {
          unreadable++;
          unreadableFiles.push(file);
        }
      }
      return { records, unreadable, unreadableFiles, truncated };
    },
  };
}
