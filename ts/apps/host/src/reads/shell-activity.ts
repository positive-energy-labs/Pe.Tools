import { activityLifetimeSchema, parseWorkKey, shellActivity } from "@pe/host-contracts/agent";
import { Refused, type AuthorityDb, type CoreDb } from "@pe/host-core";
import { defineRead } from "@pe/host-core/reads";
import { Clock, Effect } from "effect";
import { createHash } from "node:crypto";
import { z } from "zod";
import { activityEvicted, readActivity, type ActivityHistory } from "../activity.ts";
import { readBluebeamSessions } from "../bluebeam-sessions.ts";
import { readObserved } from "../observed.ts";
import type { HostFactEntry, HostFacts } from "../host-facts.ts";
import { datedSyncs } from "../sync-store.ts";
import type { DesktopReadRuntime } from "./desktop-reads.ts";

type Args = z.infer<typeof shellActivity.input>;
type Page = z.infer<typeof shellActivity.data>;
type Row = Page["rows"][number];
type Tray = Extract<Row, { source: "tray" }>;
type Attention = Extract<Row, { source: "attention" }>;

function actionLabel({ sourceName, sourcePath, commandId }: Record<string, unknown>) {
  const label = [sourceName, sourcePath, commandId].find((v) => typeof v === "string" && v);
  return typeof label === "string" ? label.slice(0, 128) : null;
}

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
        const { key, input, target, caller, state } = body.value;
        const run = caller.kind === "pea" && caller.run;
        return {
          source: "action",
          ...receipt,
          id: body.value.id,
          key,
          label: actionLabel(input),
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
}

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
type Span = { fromMs: number; toMs: number };
export type PeaTurns = (span: Span) => Promise<unknown>;
type Pea = { rows: Row[]; state: Page["coverage"]["pea"] };

const peaTurnsSchema = z.array(
  z.object({
    thread: z.string().min(1),
    title: z.string(),
    parent: z.string().min(1).nullable(),
    model: z.string(),
    turn: z.string().min(1),
    ordinal: z.int().positive(),
    status: z.enum([
      "preparing",
      "queued",
      "starting",
      "running",
      "waiting",
      "completed",
      "interrupted",
      "failed",
      "cancelled",
      "rolled_back",
    ]),
    requestedAt: z.int().nonnegative(),
    completedAt: z.int().nonnegative().nullable(),
  }),
);

export function peaRows(turns: unknown, asOfMs: number): Pea {
  const parsed = peaTurnsSchema.safeParse(turns);
  if (!parsed.success) return { rows: [], state: "unreadable" };
  return {
    state: "read",
    rows: parsed.data.map(
      ({ thread, turn, requestedAt: at, completedAt, title, model, ...row }) => {
        const ended = completedAt !== null && completedAt <= asOfMs;
        return {
          source: "pea",
          at,
          through: ended ? Math.max(at, completedAt) : Math.max(at, asOfMs),
          end: ended ? "ended" : "unknown",
          run: { thread, turn },
          ...row,
          title: title.slice(0, 512),
          model: model.slice(0, 128),
        };
      },
    ),
  };
}

const settled = (row: Row) =>
  row.source === "pea"
    ? { source: row.source, at: row.at, through: row.through, end: row.end, run: row.run }
    : row;

function project(
  db: CoreDb,
  facts: HostFacts,
  recorder: Recorder,
  bluebeamRoot: string | undefined,
  pea: Pea,
  { fromMs, toMs, sources, after }: Args,
  now: number,
  asOfMs: number,
) {
  const trayCutoffMs = after?.trayCutoffMs ?? Math.min(asOfMs, recorder?.trayCutoff(now) ?? now);
  const until = Math.min(toMs, asOfMs + 1);
  const rows: Row[] = [];
  for (const record of readActivity(db, fromMs, until)) {
    if (record.source === "revit") rows.push(record);
    else {
      if (record.at >= trayCutoffMs) continue;
      const through = Math.min(trayCutoffMs, record.through);
      if (through < record.at || (through <= fromMs && record.at < fromMs)) continue;
      const end = record.through >= trayCutoffMs ? "unknown" : record.end;
      if (record.source === "capture") rows.push({ ...record, through, end });
      else
        rows.push({
          ...record,
          through,
          end,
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
  const bluebeam = readBluebeamSessions(bluebeamRoot, fromMs, until);
  rows.push(...bluebeam.rows);
  const observed = readObserved(db, fromMs, until, asOfMs);
  rows.push(...observed.rows, ...pea.rows);
  const totals = partition(rows, { fromMs, toMs: Math.max(fromMs, asOfMs) });
  const kept = sources ? rows.filter((row) => sources.includes(row.source)) : rows;
  kept.sort((a, b) => a.at - b.at);
  const coverage: Page["coverage"] = {
    trayCutoffMs,
    totalRows: kept.length,
    truncated: asOfMs < toMs,
    ...totals,
    activity: activityEvicted(db) ? "evicted" : "retained-only",
    hostFacts: missingFacts ? "gap" : "retained-only",
    skippedSyncs,
    bluebeam: bluebeam.state,
    pea: pea.state,
    observed: observed.coverage,
  };
  return { rows: kept, coverage, asOfMs };
}

const changed = () =>
  new Refused({
    next: { kind: "again" },
    problem: "activity.changed",
    status: 409,
    message:
      "The record changed while you were paging it. Send the same activity read without after to start again from its first page.",
  });

function page(
  { rows, coverage, asOfMs }: ReturnType<typeof project>,
  { fromMs, toMs, after, newestFirst = false, sources = [] }: Args,
): Page | Refused {
  if (newestFirst) rows.reverse();
  const start = after?.offset ?? 0;
  const hash = createHash("sha256").update(
    JSON.stringify([fromMs, toMs, asOfMs, newestFirst, sources, { ...coverage, observed: null }]),
  );
  const escapedBytes = (json: string) => Buffer.byteLength(JSON.stringify(json)) - 2;
  let remaining = 16_000 - escapedBytes(JSON.stringify(coverage)) - 2;
  let offset = start;
  for (const [index, row] of rows.entries()) {
    const json = JSON.stringify(row);
    hash.update(JSON.stringify(settled(row)));
    if (index !== offset || offset - start >= 100) continue;
    remaining -= escapedBytes(json) + (index === start ? 0 : 1);
    if (remaining >= 0) offset++;
  }
  const version = hash.digest("hex");
  if (after && (after.version !== version || start >= rows.length)) return changed();
  const large = rows[start];
  if (offset === start && large) {
    const through = "through" in large ? large.through : large.at;
    return new Refused({
      next: { kind: "again" },
      problem: "activity.size",
      status: 413,
      message: `One ${large.source} row is too large to return. Ask for a shorter range on either side of it: one ending at toMs ${large.at}, then one starting at fromMs ${through + 1}. Or pass sources without "${large.source}".`,
    });
  }
  const next =
    offset < rows.length ? { offset, version, asOfMs, trayCutoffMs: coverage.trayCutoffMs } : null;
  return { fromMs, toMs, asOfMs, version, coverage, rows: rows.slice(start, offset), next };
}

const unavailable = () =>
  new Refused({
    next: { kind: "again" },
    problem: "activity.unavailable",
    status: 503,
    message:
      "This computer's activity record could not be read. Pe.Tools may still be starting, so try once more in a few seconds. If it refuses again, read op:logs.tail for the Host's error.",
  });

export const activityReader = (
  authority: AuthorityDb["Service"],
  facts: HostFacts,
  recorder: Recorder,
  bluebeamRoot?: string,
  peaTurns?: PeaTurns,
) =>
  Effect.fn("Activity.read")(function* (args: Args) {
    const now = yield* Clock.currentTimeMillis;
    if (args.after && args.after.asOfMs > Math.min(now, args.toMs)) return yield* changed();
    const asOfMs = args.after?.asOfMs ?? Math.min(now, args.toMs);
    const span = { fromMs: args.fromMs, toMs: Math.min(args.toMs, asOfMs + 1) };
    const pea: Pea = peaTurns
      ? yield* Effect.promise(() =>
          peaTurns(span).then(
            (turns) => peaRows(turns, asOfMs),
            (): Pea => ({ rows: [], state: "unreadable" }),
          ),
        )
      : { rows: [], state: "absent" };
    return yield* authority
      .read((db) => {
        try {
          return page(project(db, facts, recorder, bluebeamRoot, pea, args, now, asOfMs), args);
        } catch (error) {
          console.error("Activity read failed", error);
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
    run: Effect.fn("Shell.activity")(function* (args) {
      if (!runtime.shellActivity) return yield* unavailable();
      if (runtime.importSyncs) yield* Effect.promise(runtime.importSyncs);
      return yield* runtime.shellActivity(args);
    }),
  });
