import {
  canonicalRouteInput,
  timeLogEntrySchema,
  type shellActivity,
  type timeContextStageSchema,
  type timeDraftSaveSchema,
  type TimeAcceptance,
  type TimeDayState,
  type TimeDraft,
  type TimeDraftEntry,
} from "@pe/host-contracts/agent";
import {
  Refused,
  type AuthorityDb,
  type CoreDb,
  type RequestIdentityValue,
  type Sync,
} from "@pe/host-core";
import { sha256Hex } from "@pe/host-core/sha256";
import { Clock, Effect } from "effect";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { activityReader } from "../reads/shell-activity.ts";
import {
  compactActivity,
  evidenceOf,
  localDayWindow,
  localDraftEntries,
  type ActivityAnswer,
} from "./compact.ts";
import {
  appendAcceptance,
  appendContext,
  latestAcceptance,
  readContext,
  readDraft,
  writeDraft,
} from "./store.ts";

type Stage = z.output<typeof timeContextStageSchema>;
type Save = z.output<typeof timeDraftSaveSchema>;
type Page = z.output<typeof shellActivity.data>;

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const unavailable = () => refused("time.unavailable", 503, "Local time drafts could not be read.");
const changed = () =>
  refused(
    "time.draft-changed",
    409,
    "The draft changed since this view loaded. Reload it and review the current entries.",
  );

/** Day state, drafts and context are private to the local person: the desktop browser or their
 * own terminal. Provider turns, paired clients and forwarded owners never see them. */
function localOwner(identity: RequestIdentityValue) {
  if (identity.localOwner === true && identity.readOnly === false) return;
  return refused(
    "time.local-only",
    403,
    "Time drafts are open only on the local desktop. Ask the person to open Activity there.",
  );
}
/** Drafting, editing and acceptance are the person's own acts in their desktop browser. A local
 * terminal, an agent shell or Pea cannot accept on their behalf. */
function localBrowser(identity: RequestIdentityValue) {
  const { caller } = identity;
  if (localOwner(identity) === undefined && caller.kind === "human" && caller.via === "local")
    return;
  return refused(
    "time.browser-only",
    403,
    "Only the person can draft, edit or accept time, in Activity on their desktop.",
  );
}

function digestOf(draft: Omit<TimeDraft, "digest">) {
  const { day, zone, revision, entries, contextIds } = draft;
  return sha256Hex(canonicalRouteInput({ day, zone, revision, entries, contextIds }));
}

function dayState(db: CoreDb, day: string, zone: string): TimeDayState {
  return {
    day,
    zone,
    window: localDayWindow(day, zone),
    draft: readDraft(db, day) ?? null,
    context: readContext(db, day),
    acceptance: latestAcceptance(db, day) ?? null,
  };
}

const editableFields = [
  "hours",
  "activity",
  "line",
  "category",
  "detail",
  "unbilledReason",
] as const;
function corrections(initial: TimeDraftEntry[], final: TimeDraftEntry[]) {
  const before = new Map(initial.map((entry) => [entry.key, entry]));
  const after = new Set(final.map((entry) => entry.key));
  let added = 0;
  let changedCount = 0;
  for (const entry of final) {
    const original = before.get(entry.key);
    if (!original) added++;
    else if (editableFields.some((field) => original[field] !== entry[field])) changedCount++;
  }
  const removed = initial.filter((entry) => !after.has(entry.key)).length;
  return { added, removed, changed: changedCount };
}

function logEntry(day: string, entry: TimeDraftEntry) {
  if (entry.activity === null) return;
  return timeLogEntrySchema.parse({
    day,
    hours: entry.hours,
    activity: entry.activity,
    ...(entry.line === null ? {} : { line: entry.line }),
    ...(entry.category === null ? {} : { category: entry.category }),
    ...(entry.detail === "" ? {} : { detail: entry.detail }),
    ...(entry.unbilledReason === null ? {} : { unbilledReason: entry.unbilledReason }),
  });
}

export interface TimeDeskPorts {
  readonly authority: AuthorityDb["Service"];
  readonly readActivity: ReturnType<typeof activityReader>;
}

export function timeDesk({ authority, readActivity }: TimeDeskPorts) {
  const read = <A>(f: (db: CoreDb) => Sync<A | Refused>) =>
    authority.read(f).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((a) => (a instanceof Refused ? Effect.fail(a) : Effect.succeed(a as A))),
    );
  const tx = <A>(label: string, f: (db: CoreDb) => Sync<A | Refused>) =>
    authority.tx(label, f).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((a) => (a instanceof Refused ? Effect.fail(a) : Effect.succeed(a as A))),
    );
  const admit = (refusal: Refused | undefined) => (refusal ? Effect.fail(refusal) : Effect.void);

  /** Every page of one frozen read. A change mid-read restarts from the first page; three
   * changes in a row refuse. A refusal or outage is never an empty day. */
  const readAll = Effect.fn("Time.readActivity")(function* (window: {
    fromMs: number;
    toMs: number;
  }) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const rows: Page["rows"] = [];
      let first: Page | undefined;
      let after: Page["next"] = null;
      const pages = yield* Effect.gen(function* () {
        do {
          const page: Page = yield* readActivity({ ...window, ...(after ? { after } : {}) });
          first ??= page;
          rows.push(...page.rows);
          after = page.next;
        } while (after);
        return first;
      }).pipe(
        Effect.map((page) => ({ page })),
        Effect.catchIf(
          (error): error is Refused =>
            error instanceof Refused && error.problem === "activity.changed",
          () => Effect.succeed({ page: undefined }),
        ),
      );
      if (!pages.page) continue;
      const { next: _next, rows: _rows, ...head } = pages.page;
      return { ...head, rows } satisfies ActivityAnswer;
    }
    return yield* refused(
      "activity.changed",
      409,
      "Activity kept changing while the draft was read. Try again.",
    );
  });

  return {
    day: Effect.fn("Time.day")(function* (
      identity: RequestIdentityValue,
      { day, zone }: { day: string; zone: string },
    ) {
      yield* admit(localOwner(identity));
      return yield* read((db) => dayState(db, day, zone));
    }),

    /** A local draft from the Host's own read. Durations are measured foreground attention only. */
    draft: Effect.fn("Time.draft")(function* (
      identity: RequestIdentityValue,
      { day, zone, replace }: { day: string; zone: string; replace?: string },
    ) {
      yield* admit(localBrowser(identity));
      const existing = yield* read<TimeDraft | null>((db) => readDraft(db, day) ?? null);
      if (existing && replace === undefined) return yield* read((db) => dayState(db, day, zone));
      if (existing?.digest !== replace) return yield* changed();
      const answer = yield* readAll(localDayWindow(day, zone));
      const compact = compactActivity(answer);
      if (compact === "too-much-activity")
        return yield* refused(
          "time.too-much-activity",
          413,
          "This day holds more activity than one draft can carry.",
        );
      const now = yield* Clock.currentTimeMillis;
      const entries = localDraftEntries(compact);
      return yield* tx("time.draft", (db) => {
        const current = readDraft(db, day);
        if (current?.digest !== replace) return changed();
        const body = {
          day,
          zone,
          revision: (current?.revision ?? 0) + 1,
          createdAt: now,
          updatedAt: now,
          evidence: evidenceOf(answer, compact),
          entries,
          contextIds: [],
          initial: entries,
        };
        writeDraft(db, { ...body, digest: digestOf(body) });
        return dayState(db, day, zone);
      });
    }),

    save: Effect.fn("Time.save")(function* (identity: RequestIdentityValue, input: Save) {
      yield* admit(localBrowser(identity));
      const now = yield* Clock.currentTimeMillis;
      return yield* tx("time.save", (db) => {
        const current = readDraft(db, input.day);
        if (!current || current.digest !== input.baseDigest) return changed();
        const keys = new Set(input.entries.map((entry) => entry.key));
        if (keys.size !== input.entries.length)
          return refused("time.entry-invalid", 422, "Each entry needs its own key.");
        const context = new Set(readContext(db, input.day).map((item) => item.id));
        if (!input.contextIds.every((id) => context.has(id)))
          return refused("time.context-unknown", 422, "Only staged context can be included.");
        // Basis cites evidence the Host already showed, or context the person included.
        const known = new Set([
          ...[...current.initial, ...current.entries].flatMap((entry) => entry.basis),
          ...input.contextIds,
        ]);
        if (!input.entries.every((entry) => entry.basis.every((id) => known.has(id))))
          return refused(
            "time.basis-unknown",
            422,
            "An entry cites evidence this draft never showed.",
          );
        const measured = new Map(
          [...current.initial, ...current.entries].map((entry) => [entry.key, entry.measured]),
        );
        const body = {
          ...current,
          revision: current.revision + 1,
          updatedAt: now,
          entries: input.entries.map((entry) => ({
            ...entry,
            measured: measured.get(entry.key) ?? null,
          })),
          contextIds: input.contextIds,
        };
        writeDraft(db, { ...body, digest: digestOf(body) });
        return dayState(db, input.day, current.zone);
      });
    }),

    /** Binds to the exact stored revision the person is looking at. Anything else refuses. */
    accept: Effect.fn("Time.accept")(function* (
      identity: RequestIdentityValue,
      { day, digest }: { day: string; digest: string },
    ) {
      yield* admit(localBrowser(identity));
      const now = yield* Clock.currentTimeMillis;
      return yield* tx("time.accept", (db) => {
        const draft = readDraft(db, day);
        if (!draft || draft.digest !== digest || draft.day !== day) return changed();
        const prior = latestAcceptance(db, day);
        if (prior?.draftDigest === digest)
          return { state: dayState(db, day, draft.zone), acceptance: prior };
        if (!draft.entries.length)
          return refused("time.nothing-to-accept", 422, "Add at least one entry before accepting.");
        const payload = draft.entries.map((entry) => logEntry(day, entry));
        if (payload.some((entry) => entry === undefined))
          return refused("time.entry-incomplete", 422, "Choose an activity for every entry.");
        const entries = payload.filter((entry) => entry !== undefined);
        const acceptance: TimeAcceptance = {
          acceptanceId: randomUUID(),
          day,
          zone: draft.zone,
          revision: draft.revision,
          draftDigest: draft.digest,
          payload: entries,
          payloadDigest: sha256Hex(canonicalRouteInput(entries)),
          acceptedAt: now,
          corrections: corrections(draft.initial, draft.entries),
          replaces: prior?.acceptanceId ?? null,
          delivery: null,
        };
        appendAcceptance(db, acceptance);
        return { state: dayState(db, day, draft.zone), acceptance };
      });
    }),

    /** Write-only for Pea. The answer is a constant shape that reveals nothing private. */
    stage: Effect.fn("Time.stage")(function* (identity: RequestIdentityValue, input: Stage) {
      const { caller } = identity;
      if (caller.kind !== "pea" || !caller.run || identity.readOnly !== false)
        return yield* refused(
          "time.owner-turn-only",
          403,
          "Only Pea, in a turn the owner started, can stage time context.",
        );
      const { thread, turn } = caller.run;
      const now = yield* Clock.currentTimeMillis;
      yield* tx("time.stage", (db) =>
        appendContext(
          db,
          input.items.map((item) => ({
            id: randomUUID(),
            day: input.day,
            ...item,
            stagedAt: now,
            from: { thread, turn },
          })),
        ),
      );
      return { staged: input.items.length, open: `/activity?day=${input.day}` };
    }),
  };
}
export type TimeDesk = ReturnType<typeof timeDesk>;
