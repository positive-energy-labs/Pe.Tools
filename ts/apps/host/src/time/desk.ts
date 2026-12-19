import {
  canonicalRouteInput,
  timeLogEntrySchema,
  type shellActivity,
  type timeContextStageSchema,
  type timeDraftSaveSchema,
  type timeProposeSchema,
  type TimeAcceptance,
  type TimeDayState,
  type TimeDelivery,
  type TimeDraft,
  type TimeDraftEntry,
} from "@pe/host-contracts/agent";
import { calendarWindow } from "@pe/host-contracts/calendar";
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
  localDraftEntries,
  observedOf,
  type ActivityAnswer,
} from "./compact.ts";
import { inspectDelivery, proposeEntry, reconcileEntry } from "./deliver.ts";
import {
  appendAcceptance,
  appendContext,
  currentAcceptance,
  finishDelivery,
  heldClaims,
  heldEntries,
  latestAcceptance,
  nextAttempt,
  payloadDigestOf,
  readContext,
  readDeliveries,
  readDelivery,
  readDraft,
  reconcileDelivery,
  reserveDelivery,
  writeDraft,
} from "./store.ts";

type Stage = z.output<typeof timeContextStageSchema>;
type Save = z.output<typeof timeDraftSaveSchema>;
type Page = z.output<typeof shellActivity.data>;
type Confirmation = z.output<typeof timeProposeSchema>;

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
export function localBrowser(identity: RequestIdentityValue) {
  const { caller } = identity;
  if (localOwner(identity) === undefined && caller.kind === "human" && caller.via === "local")
    return;
  return refused(
    "time.browser-only",
    403,
    "Only the person can draft, edit or accept time, in Activity on their desktop.",
  );
}

export function digestOf(draft: Omit<TimeDraft, "digest">) {
  const { day, zone, revision, entries, contextIds } = draft;
  return sha256Hex(canonicalRouteInput({ day, zone, revision, entries, contextIds }));
}

/** The day as `zone` sees it. A draft built for another zone is returned as it is, for the view to
 * name; nothing edits, accepts or sends it until the person returns or rebuilds. */
export function dayState(db: CoreDb, day: string, zone: string): TimeDayState {
  const { fromMs, toMs } = calendarWindow(day, 1, zone);
  return {
    day,
    zone,
    window: { fromMs, toMs },
    draft: readDraft(db, day) ?? null,
    context: readContext(db, day),
    acceptance: latestAcceptance(db, day) ?? null,
    deliveries: readDeliveries(db, day),
  };
}

export const windowChanged = () =>
  refused(
    "time.window-changed",
    409,
    "This draft was built for another time zone. Return to that zone, or rebuild for this one.",
  );
const held = () =>
  refused(
    "time.entry-held",
    409,
    "This entry was sent to The Current. It is never changed or sent again from here: check its status, and change it in The Current.",
  );

/** Entries already sent, kept exactly as sent through any rebuild: from the stored draft, or from
 * their own send when the draft no longer holds them. */
function carriedEntries(db: CoreDb, day: string, current: TimeDraft | undefined): TimeDraftEntry[] {
  const keys = heldEntries(db, day);
  const kept = current?.entries.filter((entry) => keys.has(entry.key)) ?? [];
  const seen = new Set(kept.map((entry) => entry.key));
  const restored = readDeliveries(db, day).flatMap((send): TimeDraftEntry[] => {
    if (send.state === "refused" || seen.has(send.entry)) return [];
    seen.add(send.entry);
    const { hours, activity, line, category, detail, unbilledReason } = send.args;
    return [
      {
        key: send.entry,
        hours,
        activity,
        line: line ?? null,
        category: category ?? null,
        detail: detail ?? "",
        unbilledReason: unbilledReason ?? null,
        notes: [],
        measured: send.measured,
      },
    ];
  });
  return [...kept, ...restored];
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

const replaced = () =>
  refused("time.acceptance-replaced", 409, "A newer acceptance replaced this one. Reload the day.");
const changedAcceptance = () =>
  refused("time.acceptance-changed", 409, "The accepted entries differ from what was confirmed.");
const accepted = ({ acceptanceId, day, entries, payloadDigest }: TimeAcceptance) => ({
  acceptanceId,
  day,
  entries,
  payloadDigest,
});

/** Days whose local window, in any zone, can overlap `day`'s: a send for one of them may already
 * claim time inside this window. */
const nearbyDays = (day: string) =>
  [-2, -1, 0, 1, 2].map((by) => Temporal.PlainDate.from(day).add({ days: by }).toString());

/** Inspect and propose act only on the newest acceptance of the stored draft as it is now, in the
 * zone it was built for. Another tab's save or a zone change refuses here and again at
 * reservation. */
function currentFor(db: CoreDb, acceptanceId: string, zone: string) {
  const acceptance = currentAcceptance(db, acceptanceId);
  if (!acceptance) return replaced();
  const draft = readDraft(db, acceptance.day);
  if (draft?.digest !== acceptance.draftDigest) return changed();
  if (draft.zone !== zone || acceptance.zone !== zone) return windowChanged();
  return acceptance;
}

/** The Current's exact arguments, or the contract's first reason they cannot be filed. */
function logEntry(day: string, entry: TimeDraftEntry) {
  if (entry.activity === null) return "Every entry needs an activity.";
  const parsed = timeLogEntrySchema.safeParse({
    day,
    hours: entry.hours,
    activity: entry.activity,
    ...(entry.line === null ? {} : { line: entry.line }),
    ...(entry.category === null ? {} : { category: entry.category }),
    ...(entry.detail === "" ? {} : { detail: entry.detail }),
    ...(entry.unbilledReason === null ? {} : { unbilledReason: entry.unbilledReason }),
  });
  return parsed.success ? parsed.data : (parsed.error.issues[0]?.message ?? "Check this entry.");
}

export interface TimeDeskPorts {
  readonly authority: AuthorityDb["Service"];
  readonly readActivity: ReturnType<typeof activityReader>;
  /** The configured Aperture gateway origin, from Host settings only. None: nothing leaves. */
  readonly gateway: () => string | null;
}

const deliveryFailed = () =>
  refused("time.delivery-failed", 502, "The Current could not be reached. Nothing was proposed.");
/** Only a Host refusal's code and fixed words cross; never raw MCP or gateway text. */
const fromDelivery = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({
    try: call,
    catch: (error) =>
      error instanceof Refused
        ? refused(error.problem, error.status, error.message)
        : deliveryFailed(),
  });

export function timeDesk({ authority, readActivity, gateway }: TimeDeskPorts) {
  /** Entries whose one send is under way in this Host. A lookup waits for its answer. */
  const sending = new Set<string>();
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

  /** Delivery needs a configured gateway. The adapter then refuses any The Current that does not
   * advertise keyed proposals with atomic person and editable-week checks (tc-key.md). */
  const configured = Effect.suspend(() => {
    const origin = gateway();
    return origin
      ? Effect.succeed(origin)
      : Effect.fail(
          refused("time.gateway-unset", 503, "No Aperture gateway is configured on this machine."),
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

    /** A local draft from the Host's own read. Durations are measured foreground attention only.
     * A rebuild keeps every entry already sent, exactly, and the person's context selection. */
    draft: Effect.fn("Time.draft")(function* (
      identity: RequestIdentityValue,
      { day, zone, replace }: { day: string; zone: string; replace?: string },
    ) {
      yield* admit(localBrowser(identity));
      const existing = yield* read<TimeDraft | null>((db) => readDraft(db, day) ?? null);
      if (existing && replace === undefined) return yield* read((db) => dayState(db, day, zone));
      if (existing?.digest !== replace) return yield* changed();
      const window = calendarWindow(day, 1, zone);
      if (window.day !== day)
        return yield* refused("time.day-skipped", 422, `${day} never occurred in ${zone}.`);
      const answer = yield* readAll(window);
      const compact = compactActivity(answer);
      const now = yield* Clock.currentTimeMillis;
      return yield* tx("time.draft", (db) => {
        const current = readDraft(db, day);
        if (current?.digest !== replace) return changed();
        const staged = new Set(readContext(db, day).map((item) => item.id));
        const contextIds = (current?.contextIds ?? []).filter((id) => staged.has(id));
        const kept = new Set(contextIds);
        const carried = carriedEntries(db, day, current).map((entry) => ({
          ...entry,
          notes: entry.notes.filter((id) => kept.has(id)),
        }));
        const { claims, unknowable } = heldClaims(db, nearbyDays(day));
        const allocation = localDraftEntries(
          compact,
          observedOf(answer),
          carried,
          claims,
          unknowable,
        );
        const body = {
          day,
          zone,
          revision: (current?.revision ?? 0) + 1,
          createdAt: now,
          updatedAt: now,
          evidence: evidenceOf(answer, compact, allocation),
          entries: allocation.entries,
          contextIds,
          initial: allocation.entries,
          assist: null,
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
        if (current.zone !== input.zone) return windowChanged();
        const keys = new Set(input.entries.map((entry) => entry.key));
        if (keys.size !== input.entries.length)
          return refused("time.entry-invalid", 422, "Each entry needs its own key.");
        // A sent entry stays exactly as sent; it may move, never change or leave.
        const sent = heldEntries(db, input.day);
        const stored = new Map(current.entries.map((entry) => [entry.key, entry]));
        const given = new Map(input.entries.map((entry) => [entry.key, entry]));
        for (const key of sent) {
          const before = stored.get(key);
          const after = given.get(key);
          if (!before ? after : !after || editableFields.some((f) => before[f] !== after[f]))
            return held();
        }
        const context = new Set(readContext(db, input.day).map((item) => item.id));
        if (!input.contextIds.every((id) => context.has(id)))
          return refused("time.context-unknown", 422, "Only staged context can be included.");
        // An entry cites only notes the person includes now. Recorded evidence is the Host's
        // measurement, which no save can name or change.
        const included = new Set(input.contextIds);
        if (!input.entries.every((entry) => entry.notes.every((id) => included.has(id))))
          return refused(
            "time.note-unknown",
            422,
            "An entry cites a note that is not included. Tick the note, or remove the citation.",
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
      { day, zone, digest }: { day: string; zone: string; digest: string },
    ) {
      yield* admit(localBrowser(identity));
      const now = yield* Clock.currentTimeMillis;
      return yield* tx("time.accept", (db) => {
        const draft = readDraft(db, day);
        if (!draft || draft.digest !== digest || draft.day !== day) return changed();
        if (draft.zone !== zone) return windowChanged();
        const prior = latestAcceptance(db, day);
        if (prior?.draftDigest === digest)
          return { state: dayState(db, day, draft.zone), acceptance: prior };
        if (!draft.entries.length)
          return refused("time.nothing-to-accept", 422, "Add at least one entry before accepting.");
        const filed = draft.entries.map((entry) => ({ entry, args: logEntry(day, entry) }));
        const problem = filed.find(({ args }) => typeof args === "string")?.args;
        if (typeof problem === "string") return refused("time.entry-incomplete", 422, problem);
        const entries = filed.flatMap(({ entry, args }) =>
          typeof args === "string" ? [] : [{ key: entry.key, args, measured: entry.measured }],
        );
        const acceptance: TimeAcceptance = {
          acceptanceId: randomUUID(),
          day,
          zone: draft.zone,
          revision: draft.revision,
          draftDigest: draft.digest,
          entries,
          payloadDigest: payloadDigestOf(entries),
          acceptedAt: now,
          corrections: corrections(draft.initial, draft.entries),
          replaces: prior?.acceptanceId ?? null,
        };
        appendAcceptance(db, acceptance);
        return { state: dayState(db, day, draft.zone), acceptance };
      });
    }),

    /** What The Current would receive and for whom, read live by the adapter. Sends nothing. */
    inspect: Effect.fn("Time.inspect")(function* (
      identity: RequestIdentityValue,
      { acceptanceId, zone }: { acceptanceId: string; zone: string },
    ) {
      yield* admit(localBrowser(identity));
      const origin = yield* configured;
      const acceptance = yield* read((db) => currentFor(db, acceptanceId, zone));
      const destination = yield* fromDelivery(() => inspectDelivery(origin, accepted(acceptance)));
      return { destination, acceptance };
    }),

    /** One explicit proposal for one accepted entry that has never been sent, or whose every send
     * The Current refused. The reservation commits before the call. */
    propose: Effect.fn("Time.propose")(function* (
      identity: RequestIdentityValue,
      confirmation: Confirmation,
    ) {
      yield* admit(localBrowser(identity));
      const origin = yield* configured;
      const { day, zone, entry } = confirmation;
      const { acceptance, attempt } = yield* read((db) => {
        const current = currentFor(db, confirmation.acceptanceId, zone);
        if (current instanceof Refused) return current;
        if (
          current.day !== day ||
          current.payloadDigest !== confirmation.payloadDigest ||
          !current.entries.some((item) => item.key === entry)
        )
          return changedAcceptance();
        const next = nextAttempt(db, day, entry);
        return next === "held" ? held() : { acceptance: current, attempt: next };
      });
      const flight = `${day}:${entry}`;
      if (sending.has(flight))
        return yield* refused("time.proposal-in-flight", 409, "This entry is being proposed now.");
      sending.add(flight);
      const { acceptanceId, payloadDigest, person, label, week } = confirmation;
      const outcome = yield* proposeEntry(
        origin,
        accepted(acceptance),
        { acceptanceId, day, payloadDigest, entry, attempt, person, label, week },
        {
          reserve: (asked, args, key) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const result = yield* tx("time.reserve", (db) =>
                reserveDelivery(db, { ...asked, zone }, args, key, now),
              );
              if (result !== "reserved")
                return yield* refused(
                  `time.reserve-${result}`,
                  409,
                  "This entry cannot be proposed from here now. Reload the day and check The Current.",
                );
            }),
          finish: (key, finished) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const result = yield* tx("time.finish", (db) =>
                finishDelivery(db, key, finished, now),
              );
              if (result !== "finished")
                return yield* refused(
                  `time.finish-${result}`,
                  409,
                  "This proposal was already recorded.",
                );
            }),
        },
      ).pipe(Effect.ensuring(Effect.sync(() => sending.delete(flight))));
      const state = yield* read((db) => dayState(db, day, zone));
      return { outcome, state };
    }),

    /** Looks an uncertain send up in The Current by its own stored key and scope. Never re-sends
     * and never reads a verdict: a receipt says The Current holds it, nothing more. Independent of
     * the draft and acceptance, which may have moved on. */
    status: Effect.fn("Time.status")(function* (
      identity: RequestIdentityValue,
      { key, zone }: { key: string; zone: string },
    ) {
      yield* admit(localBrowser(identity));
      const origin = yield* configured;
      const row = yield* read<TimeDelivery>((db) => {
        const found = readDelivery(db, key);
        if (!found)
          return refused("time.no-reservation", 404, "Nothing was proposed under this key.");
        if (found.state !== "proposing" && found.state !== "ambiguous")
          return refused("time.reservation-settled", 409, "This entry already has its answer.");
        return found;
      });
      if (sending.has(`${row.day}:${row.entry}`))
        return yield* refused("time.proposal-in-flight", 409, "This entry is being proposed now.");
      const receipt = yield* fromDelivery(() => reconcileEntry(origin, row));
      const now = yield* Clock.currentTimeMillis;
      return yield* tx("time.status", (db) => {
        if (receipt.state === "proposed") {
          const result = reconcileDelivery(db, key, receipt.proposalId, now);
          if (result !== "reconciled")
            return refused(
              `time.reservation-${result}`,
              409,
              "This entry changed while The Current was checked. Reload the day.",
            );
        }
        return { receipt, state: dayState(db, row.day, zone) };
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
