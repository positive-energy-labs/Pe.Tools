import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  setAside,
  read as readStoredFile,
  writeState,
  stateKind,
  type StateDirectory,
} from "@pe/host-contracts/kinds";
import type { RouteDocumentStore } from "@pe/runtime";
import { READ_VALUE_BYTES } from "@pe/host-internal/reads/evaluator";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";

const recordSchema = z.object({
  format: z.literal("route-state-record-v2"),
  targetKey: z.string(),
  route: z.string(),
  value: z.unknown(),
});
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

function readJson(path: string): unknown {
  let bytes: string;
  try {
    bytes = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  return JSON.parse(bytes);
}
const removeWorkFile = (path: string) => rmSync(path);
/** A Work record's file name: the store's address for `route` and its target key (`workKey`). */
export const workFileName = (targetKey: string, route: string) =>
  `${createHash("sha256").update(`${route}:${targetKey}`).digest("hex")}.json`;
const filename = (targetKey: string, route: string) =>
  `${createHash("sha256").update(`${route}:${targetKey}`).digest("hex")}.json`;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const MISPLACED = "Stored Work identity does not match its address";

/**
 * Indexed Work carries its identity. Work is `discard` (ADR 0039 rule 1, ADR 0033 rule 5): a record
 * that does not decode, or sits at another address, is set aside (its bytes rest in the blob store,
 * then it is removed) with one notice in the feed when it is read at its address. A record that
 * cannot be read is kept. The listing counts such a file and names it; see the note on `listState`.
 */
export function fileRouteDocumentStore(root: StateDirectory): RouteDocumentStore {
  const dir = root.path;
  const trace = {};
  const work = (targetKey: string, route: string) =>
    stateKind({
      schema: recordSchema.refine((r) => r.targetKey === targetKey && r.route === route, MISPLACED),
      place: () => `Work for ${route} (${targetKey})`,
      segments: () => [filename(targetKey, route)],
    }).in(root);
  const pendingMove = stateKind({
    place: () => "Committed Work move",
    schema: movesSchema,
    segments: () => ["pending-work-moves.json"],
  }).in(root);
  // One record per drained lineage event its shell install has not settled (WorkCommit.tla landed).
  const landedFile = /^landed-[a-f0-9]{64}\.json$/;
  const landedMove = (lineage: string) =>
    stateKind({
      place: () => `Landed Work move ${lineage}`,
      schema: landedSchema,
      segments: () => [`landed-${createHash("sha256").update(lineage).digest("hex")}.json`],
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
    const raw = readJson(pendingMove.path);
    if (raw === undefined) return;
    const { lineages, moves } = movesSchema.parse(raw);
    for (const { fromTargetKey, to } of moves) {
      const source = work(fromTargetKey, to.route);
      const destination = work(to.targetKey, to.route);
      const before = readJson(source.path);
      const after = readJson(destination.path);
      if (
        (before !== undefined &&
          !isDeepStrictEqual(before, record(fromTargetKey, to.route, to.value))) ||
        (after !== undefined && !isDeepStrictEqual(after, to))
      )
        throw new Error("Stored Work disagrees with a committed move.");
      if (before !== undefined) removeWorkFile(source.path);
      if (after === undefined) writeState(destination, JSON.stringify(to));
      emitRuntimeTrace(trace, () => ({ kind: "work-move", phase: "replay", route: to.route }));
    }
    // The landed marker is durable before the record goes, so no crash forgets the move landed.
    for (const lineage of lineages) writeState(landedMove(lineage), JSON.stringify({ lineage }));
    removeWorkFile(pendingMove.path);
    emitRuntimeTrace(trace, () => ({ kind: "work-move", phase: "drained" }));
  };
  return {
    retireRoutes: async (routes) => {
      recoverMove();
      // Startup retirement is an explicit mutation, unlike the bounded read-only listing below.
      // Read one envelope at a time, never its retired value schema, and keep unreadable bytes.
      for (const file of files()) {
        let record: StateRecord;
        try {
          const path = join(dir, file);
          if (statSync(path).size > 16 * 1024 * 1024) continue;
          record = recordSchema.parse(readJson(path));
          if (!routes.has(record.route) || filename(record.targetKey, record.route) !== file)
            continue;
        } catch {
          continue;
        }
        const result = setAside(
          work(record.targetKey, record.route),
          `Work route ${record.route} is retired. Start new Work; no cells were migrated.`,
        );
        if (result.kind === "kept") throw Object.assign(new Error(result.reason), result);
      }
    },
    getState: async ({ targetKey, route }) => {
      recoverMove();
      const read = readStoredFile(work(targetKey, route));
      return read.kind === "ok" ? read.value.value : null;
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
      return names.map((name) => landedSchema.parse(readJson(join(dir, name))).lineage);
    },
    settleMove: async (lineage) => {
      const file = landedMove(lineage);
      if (readJson(file.path) !== undefined) removeWorkFile(file.path);
    },
    moveState: async ({ lineages, moves }) => {
      recoverMove();
      if (
        !moves.length ||
        moves.some(
          ({ route, fromTargetKey, toTargetKey, expectedSource }) =>
            expectedSource == null ||
            fromTargetKey === toTargetKey ||
            readJson(work(toTargetKey, route).path) !== undefined ||
            !isDeepStrictEqual(
              readJson(work(fromTargetKey, route).path),
              record(fromTargetKey, route, expectedSource),
            ),
        )
      )
        return false;
      // This rename is the commit point for every route at once. A move is custody transfer, so
      // source removal emits no set-aside notice. Recovery runs before any API can expose the
      // intermediate files, so no reader sees one route moved and another not.
      writeState(
        pendingMove,
        JSON.stringify({
          lineages,
          moves: moves.map(({ route, fromTargetKey, toTargetKey, expectedSource }) => ({
            fromTargetKey,
            to: record(toTargetKey, route, expectedSource),
          })),
        }),
      );
      emitRuntimeTrace(trace, () => ({
        kind: "work-move",
        phase: "commit",
        routes: moves.map(({ route }) => route),
      }));
      recoverMove();
      return true;
    },
    setState: async ({ targetKey, route, value, reason }) => {
      recoverMove();
      const file = work(targetKey, route);
      if (value == null) {
        // One door for every set-aside (owner ruling, 2026-11-13): with a reason the runtime
        // refused the record, without one a person cleared their own Work. Bytes kept, one notice.
        const result = setAside(file, reason ?? "Cleared.");
        if (result.kind === "kept") throw Object.assign(new Error(result.reason), result);
        return;
      }
      writeState(file, JSON.stringify(record(targetKey, route, value)));
    },
    // After settling committed moves, listing only inspects Work. Ruling: commit 556652bc
    // (2026-11-07) moved deletion of a misplaced record to the addressed read and left discovery
    // reporting without mutating. Work is machine state under the state root, owned by this host
    // alone. A listing counts what it cannot use and returns those file names (`unreadableFiles`)
    // so a chat's saved link can be matched to one; it changes nothing. The boundary that holds:
    // `getState` on the same file discards it with its one notice.
    listState: async () => {
      recoverMove();
      const names = files();
      const records: { targetKey: string; route: string; value: unknown }[] = [];
      let unindexed = 0;
      let unreadable = 0;
      const unreadableFiles: string[] = [];
      let bytesRead = 0;
      let truncated = names.length > 2000;
      // A snapshot reads at most 2,000 files, 16 MiB per file, and 32 MiB in total.
      for (const file of names.slice(0, 2000)) {
        try {
          const path = join(dir, file);
          const size = statSync(path).size;
          if (size > 16 * 1024 * 1024) {
            unreadable++;
            unreadableFiles.push(file);
            continue;
          }
          if (bytesRead + size > READ_VALUE_BYTES) {
            truncated = true;
            continue;
          }
          bytesRead += size;
          const raw = readJson(path);
          if (!isRecord(raw) || !("format" in raw)) {
            unindexed++;
            continue;
          }
          const record = recordSchema.safeParse(raw);
          if (!record.success || filename(record.data.targetKey, record.data.route) !== file) {
            unreadable++;
            unreadableFiles.push(file);
            continue;
          }
          if (record.data.value != null) records.push(record.data);
        } catch {
          unreadable++;
          unreadableFiles.push(file);
        }
      }
      return { records, unindexed, unreadable, unreadableFiles, truncated };
    },
  };
}
