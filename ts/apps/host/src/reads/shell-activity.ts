import { parseWorkKey, shellActivity } from "@pe/host-contracts/agent";
import { Refused, RequestIdentity, type AuthorityDb, type CoreDb } from "@pe/host-core";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import type { z } from "zod";
import { activityEvicted, readActivity } from "../activity.ts";
import type { HostFactEntry, HostFacts } from "../host-facts.ts";
import { datedSyncs } from "../sync-store.ts";
import type { DesktopReadRuntime } from "./desktop-reads.ts";

type Args = z.infer<typeof shellActivity.input>;
type Page = z.infer<typeof shellActivity.data>;
type Row = Page["rows"][number];
type Tray = Extract<Row, { source: "tray" }>;
type Attention = Extract<Row, { source: "attention" }>;

function factRow({ event, at: time, seq }: HostFactEntry): Row | undefined {
  const fact = { seq, at: Date.parse(time) };
  switch (event.kind) {
    case "document-lifecycle": {
      const { action, document, lifetime, next } = event;
      return { source: "document", ...fact, action, document, lifetime, next };
    }
    case "document-saved": {
      const { document, fence, saveAs } = event;
      return { source: "save", ...fact, document, fence, saveAs };
    }
    case "work": {
      const key = parseWorkKey(event.key);
      if (key) return { source: "work", ...fact, key, revision: event.revision };
      return;
    }
    case "receipt": {
      const { id, revision, body, at, stamp } = event.receipt;
      const receipt = { seq, at: Date.parse(at), id, revision };
      if (body.kind === "document-read")
        return { source: "document-read", ...receipt, run: body.run, target: body.target };
      if (body.kind === "action") {
        const { target, caller, state } = body.value;
        const run = caller.kind === "pea" && caller.run;
        return {
          source: "action",
          ...receipt,
          id: body.value.id,
          state,
          run: run ? { thread: run.thread, turn: run.turn, attempt: run.attempt } : null,
          document: target.kind === "document" ? target.key : null,
          fence: target.kind === "document" && "fence" in target ? target.fence : null,
        };
      }
      if (
        body.kind === "usage" &&
        (body.event === "app_boot" ||
          body.event === "revit_closing" ||
          body.event === "revit_process_exit" ||
          body.event === "revit_watch_failed")
      )
        return {
          source: "machine",
          ...receipt,
          event: body.event,
          processSessionId: body.counters.revitProcessSessionId ?? stamp?.processSessionId ?? null,
          exitCode: body.counters.exitCode ?? null,
        };
    }
  }
  // Invalidation, MCP traffic and sync publications are not additional observations.
}

/** Sweep clipped spans once. An overlapping exclusion wins, a reused PID is a
 * different process, and even a matching focus point contributes no duration. */
function partition(rows: Row[], { fromMs, toMs }: Args) {
  const edges: { at: number; delta: number; event: Tray["event"] }[] = [];
  for (const row of rows) {
    if (row.source !== "tray" || row.clip.fromMs === row.clip.toMs) continue;
    edges.push(
      { at: row.clip.fromMs, delta: 1, event: row.event },
      { at: row.clip.toMs, delta: -1, event: row.event },
    );
  }
  edges.sort((a, b) => a.at - b.at);
  const processes = new Map<
    string,
    { event: Extract<Tray["event"], { kind: "foreground" }>; count: number }
  >();
  const excluded = { locked: 0, idle: 0 };
  const totals = { foregroundMs: 0, excludedMs: 0, conflictMs: 0, unknownMs: 0 };
  function current(): Attention["event"] {
    if (excluded.locked) return { kind: "locked" };
    if (excluded.idle) return { kind: "idle" };
    if (processes.size > 1) return { kind: "conflict" };
    return processes.values().next().value?.event ?? { kind: "unknown" };
  }
  let at = fromMs;
  function emit(through: number) {
    if (at === through) return;
    const event = current();
    rows.push({ source: "attention", at, through, event });
    const kind = event.kind === "idle" || event.kind === "locked" ? "excluded" : event.kind;
    totals[`${kind}Ms`] += through - at;
    at = through;
  }
  for (const edge of edges) {
    emit(edge.at);
    const { event, delta } = edge;
    if (event.kind !== "foreground") {
      excluded[event.kind] += delta;
      continue;
    }
    const key = JSON.stringify([event.pid, event.processStartMs, event.app]);
    const count = (processes.get(key)?.count ?? 0) + delta;
    if (count) processes.set(key, { event, count });
    else processes.delete(key);
  }
  emit(toMs);
  return totals;
}

function project(db: CoreDb, facts: HostFacts, args: Args) {
  const { fromMs, toMs } = args;
  const rows: Row[] = [];
  for (const record of readActivity(db, fromMs, toMs)) {
    if (record.source === "revit") rows.push(record);
    else if (record.through > fromMs || record.at >= fromMs)
      rows.push({
        ...record,
        clip: {
          fromMs: Math.max(fromMs, record.at),
          toMs: Math.min(toMs, record.through),
        },
      });
  }
  const { entries, gap } = facts.read(0);
  for (const entry of entries) {
    const row = factRow(entry);
    if (row && row.at >= fromMs && row.at < toMs) rows.push(row);
  }
  for (const { record, at } of datedSyncs(db, fromMs, toMs)) {
    const { id, document, status, before, after, capture } = record;
    rows.push({
      source: "sync",
      at,
      id,
      document,
      status,
      before,
      after,
      captureOutcome: capture.outcome,
    });
  }
  const totals = partition(rows, args);
  // Stable ties retain the owner's insertion order (activity key, fact seq, sync UUID).
  rows.sort((a, b) => a.at - b.at);
  const coverage: Page["coverage"] = {
    totalRows: rows.length,
    ...totals,
    activity: activityEvicted(db) ? "evicted" : "retained-only",
    hostFacts: gap ? "gap" : "retained-only",
    sync: "imported-only",
    peaRuns: "unavailable",
  };
  return { rows, coverage };
}

// No persisted snapshot or background feed. Hash only visible evidence, including in-place
// extensions and retention changes. Require a restart instead of skipping or duplicating a row.
function page(
  { rows, coverage }: ReturnType<typeof project>,
  { fromMs, toMs, after }: Args,
): Page | Refused {
  const start = after?.offset ?? 0;
  const hash = createHash("sha256").update(JSON.stringify([fromMs, toMs, coverage]));
  // Leave room for coverage, the stateless read and the tool envelope below MCP's spill limit.
  let remaining = 16_000;
  let offset = start;
  for (const [index, row] of rows.entries()) {
    const json = JSON.stringify(row);
    hash.update(json);
    if (index !== offset || offset - start >= 100) continue;
    remaining -= Buffer.byteLength(json) + 1;
    if (remaining >= 0) offset++;
  }
  const version = hash.digest("hex");
  if (after && (after.version !== version || start >= rows.length))
    return new Refused({
      problem: "activity.changed",
      status: 409,
      message: "Restart the activity read without after.",
    });
  if (offset === start)
    return new Refused({
      problem: "activity.size",
      status: 413,
      message: "One observation exceeds the activity page limit.",
    });
  const next = offset < rows.length ? { offset, version } : null;
  return { fromMs, toMs, version, coverage, rows: rows.slice(start, offset), next };
}

const unavailable = () =>
  new Refused({
    problem: "activity.unavailable",
    status: 503,
    message: "Local activity could not be read.",
  });

export const activityReader =
  (authority: AuthorityDb["Service"], facts: HostFacts) => (args: Args) =>
    authority
      .read((db) => {
        try {
          return page(project(db, facts, args), args);
        } catch {
          // No statement, parser error or private payload belongs in diagnostics.
          return unavailable();
        }
      })
      .pipe(
        Effect.mapError(unavailable),
        Effect.flatMap((result) =>
          result instanceof Refused ? Effect.fail(result) : Effect.succeed(result),
        ),
      );

export const shellActivityRead = (runtime: DesktopReadRuntime) =>
  defineRead({
    key: shellActivity.key,
    input: shellActivity.input,
    output: shellActivity.data,
    admit: Effect.gen(function* () {
      const identity = yield* RequestIdentity;
      // T3's owner role includes remote administrative pairings. A local engine hop
      // cannot attest where its turn was initiated, even with a verified run ID.
      if (identity.localOwner !== true || identity.readOnly !== false)
        return yield* new Refused({
          problem: "activity.local-only",
          status: 403,
          message: "Activity requires a verified local owner.",
        });
    }),
    run: Effect.fn("Shell.activity")(function* (args) {
      if (!runtime.shellActivity) return yield* unavailable();
      return yield* runtime.shellActivity(args);
    }),
  });
