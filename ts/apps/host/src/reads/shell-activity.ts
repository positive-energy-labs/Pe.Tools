import { activityLifetimeSchema, parseWorkKey, shellActivity } from "@pe/host-contracts/agent";
import { Refused, RequestIdentity, type AuthorityDb, type CoreDb } from "@pe/host-core";
import { defineRead } from "@pe/host-core/reads";
import { Clock, Effect } from "effect";
import { createHash } from "node:crypto";
import type { z } from "zod";
import { activityEvicted, readActivity, type ActivityHistory } from "../activity.ts";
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
      const { action, document, next } = event;
      try {
        const lifetime = activityLifetimeSchema.parse(JSON.parse(event.lifetime));
        return { source: "document", ...fact, action, document, lifetime, next };
      } catch {
        return;
      }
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

type Recorder = Pick<ActivityHistory, "trayCutoff"> | undefined;

function project(
  db: CoreDb,
  facts: HostFacts,
  recorder: Recorder,
  { fromMs, toMs, after }: Args,
  now: number,
) {
  // Only Tray spans can extend behind the read during a pause. Keep later points
  // visible and let the attention partition fill the unsettled tail with unknown.
  const asOfMs = after?.asOfMs ?? Math.min(now, toMs);
  const trayCutoffMs = after?.trayCutoffMs ?? Math.min(asOfMs, recorder?.trayCutoff(now) ?? now);
  const until = Math.min(toMs, asOfMs + 1);
  const rows: Row[] = [];
  for (const record of readActivity(db, fromMs, until)) {
    if (record.source === "revit") rows.push(record);
    else {
      // Unlike focus points, a Tray end or a backdated idle start at the cutoff
      // can be learned on the next sample. Only show transitions strictly before it.
      if (record.at >= trayCutoffMs) continue;
      const through = Math.min(trayCutoffMs, record.through);
      if (through < record.at || (through <= fromMs && record.at < fromMs)) continue;
      rows.push({
        ...record,
        through,
        end: record.through >= trayCutoffMs ? "unknown" : record.end,
        clip: { fromMs: Math.max(fromMs, record.at), toMs: through },
      });
    }
  }
  const { entries, gap } = facts.read(0);
  let missingFacts = gap;
  for (const entry of entries) {
    const row = factRow(entry);
    if (row && row.at >= fromMs && row.at < until) rows.push(row);
    if (!row && entry.event.kind === "document-lifecycle") missingFacts = true;
  }
  const { occurrences, skippedSyncs } = datedSyncs(db, fromMs, until);
  for (const { record, at } of occurrences) {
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
  const totals = partition(rows, { fromMs, toMs: Math.max(fromMs, asOfMs) });
  // Stable ties retain the owner's insertion order (activity key, fact seq, sync UUID).
  rows.sort((a, b) => a.at - b.at);
  const coverage: Page["coverage"] = {
    trayCutoffMs,
    totalRows: rows.length,
    truncated: asOfMs < toMs,
    ...totals,
    activity: activityEvicted(db) ? "evicted" : "retained-only",
    hostFacts: missingFacts ? "gap" : "retained-only",
    sync: "imported-only",
    skippedSyncs,
    peaRuns: "unavailable",
  };
  return { rows, coverage, asOfMs };
}

const changed = () =>
  new Refused({
    problem: "activity.changed",
    status: 409,
    message: "Restart the activity read without after.",
  });

// Hash only what is visible at the frozen horizon. A correction inside it requires
// a restart. Further samples outside it need no stored snapshot to keep pages stable.
function page(
  { rows, coverage, asOfMs }: ReturnType<typeof project>,
  { fromMs, toMs, after }: Args,
): Page | Refused {
  const start = after?.offset ?? 0;
  const hash = createHash("sha256").update(JSON.stringify([fromMs, toMs, asOfMs, coverage]));
  // MCP embeds the result as JSON text. Count each fragment after that second
  // escaping, excluding its two string delimiters. Reserve 4k of the 20k limit
  // for the cursor, read metadata and tool envelope. MCP still checks the final bytes.
  const escapedBytes = (json: string) => Buffer.byteLength(JSON.stringify(json)) - 2;
  let remaining = 16_000 - escapedBytes(JSON.stringify(coverage)) - 2; // rows array brackets
  let offset = start;
  for (const [index, row] of rows.entries()) {
    const json = JSON.stringify(row);
    hash.update(json);
    if (index !== offset || offset - start >= 100) continue;
    remaining -= escapedBytes(json) + (index === start ? 0 : 1); // comma between rows
    if (remaining >= 0) offset++;
  }
  const version = hash.digest("hex");
  if (after && (after.version !== version || start >= rows.length)) return changed();
  if (offset === start && rows.length)
    return new Refused({
      problem: "activity.size",
      status: 413,
      message: "One observation exceeds the activity page limit.",
    });
  const next =
    offset < rows.length ? { offset, version, asOfMs, trayCutoffMs: coverage.trayCutoffMs } : null;
  return { fromMs, toMs, asOfMs, version, coverage, rows: rows.slice(start, offset), next };
}

const unavailable = () =>
  new Refused({
    problem: "activity.unavailable",
    status: 503,
    message: "Local activity could not be read.",
  });

export const activityReader = (
  authority: AuthorityDb["Service"],
  facts: HostFacts,
  recorder: Recorder,
) =>
  Effect.fn("Activity.read")(function* (args: Args) {
    const now = yield* Clock.currentTimeMillis;
    if (args.after && args.after.asOfMs > Math.min(now, args.toMs)) return yield* changed();
    return yield* authority
      .read((db) => {
        try {
          return page(project(db, facts, recorder, args, now), args);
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
  });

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
          message:
            "Provider credentials and remote sessions do not grant activity access. Ask the person to use the local desktop or terminal. The Host trusts processes on this machine.",
        });
    }),
    run: Effect.fn("Shell.activity")(function* (args) {
      if (!runtime.shellActivity) return yield* unavailable();
      return yield* runtime.shellActivity(args);
    }),
  });
