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
import { inspectDelivery, proposeEntry, reconcileEntry } from "./deliver.ts";
import {
  appendAcceptance,
  appendContext,
  currentAcceptance,
  finishOutbox,
  latestAcceptance,
  payloadDigestOf,
  readAcceptance,
  readContext,
  readDraft,
  readOutbox,
  reconcileOutbox,
  reserveOutbox,
  writeDraft,
  type Confirmation,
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

export function dayState(db: CoreDb, day: string, zone: string): TimeDayState {
  const acceptance = latestAcceptance(db, day) ?? null;
  return {
    day,
    zone,
    window: localDayWindow(day, zone),
    draft: readDraft(db, day) ?? null,
    context: readContext(db, day),
    acceptance,
    outbox: acceptance ? readOutbox(db, acceptance.acceptanceId) : [],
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

const replaced = () =>
  refused("time.acceptance-replaced", 409, "A newer acceptance replaced this one. Reload the day.");
const changedAcceptance = () =>
  refused("time.acceptance-changed", 409, "The accepted entries differ from what was confirmed.");
const accepted = ({ acceptanceId, day, payload, payloadDigest }: TimeAcceptance) => ({
  acceptanceId,
  day,
  payload,
  payloadDigest,
});

/** The Current's exact arguments, or nothing while the entry lacks an activity or a filing. */
function logEntry(day: string, entry: TimeDraftEntry) {
  if (entry.activity === null) return;
  return timeLogEntrySchema.safeParse({
    day,
    hours: entry.hours,
    activity: entry.activity,
    ...(entry.line === null ? {} : { line: entry.line }),
    ...(entry.category === null ? {} : { category: entry.category }),
    ...(entry.detail === "" ? {} : { detail: entry.detail }),
    ...(entry.unbilledReason === null ? {} : { unbilledReason: entry.unbilledReason }),
  }).data;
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

/** Every page of one frozen read. A change mid-read restarts from the first page; three changes in
 * a row refuse. A refusal or outage is never an empty day. */
export const readWholeWindow = (readActivity: TimeDeskPorts["readActivity"]) =>
  Effect.fn("Time.readActivity")(function* (window: { fromMs: number; toMs: number }) {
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

  const readAll = readWholeWindow(readActivity);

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
          return refused(
            "time.entry-incomplete",
            422,
            "Every entry needs an activity and either a line or a category.",
          );
        const entries = payload.filter((entry) => entry !== undefined);
        const acceptance: TimeAcceptance = {
          acceptanceId: randomUUID(),
          day,
          zone: draft.zone,
          revision: draft.revision,
          draftDigest: draft.digest,
          payload: entries,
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
      { acceptanceId }: { acceptanceId: string },
    ) {
      yield* admit(localBrowser(identity));
      const origin = yield* configured;
      const acceptance = yield* read((db) => currentAcceptance(db, acceptanceId) ?? replaced());
      const destination = yield* fromDelivery(() => inspectDelivery(origin, accepted(acceptance)));
      return { destination, acceptance };
    }),

    /** One explicit proposal for one accepted entry. The reservation commits before the call. */
    propose: Effect.fn("Time.propose")(function* (
      identity: RequestIdentityValue,
      confirmation: Confirmation,
    ) {
      yield* admit(localBrowser(identity));
      const origin = yield* configured;
      const acceptance = yield* read((db) => {
        const current = currentAcceptance(db, confirmation.acceptanceId);
        if (!current) return replaced();
        return current.day === confirmation.day &&
          current.payloadDigest === confirmation.payloadDigest &&
          current.payload[confirmation.index]
          ? current
          : changedAcceptance();
      });
      // The adapter's callbacks are synchronous: the desktop authority commits on this stack.
      const sync = <A>(label: string, f: (db: CoreDb, now: number) => A) => {
        const result = Effect.runSync(
          Effect.result(
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => tx(label, (db) => f(db, now) as Sync<A>)),
            ),
          ),
        );
        if (result._tag === "Failure") throw result.failure;
        return result.success;
      };
      const entry = `${confirmation.acceptanceId}#${confirmation.index}`;
      if (sending.has(entry))
        return yield* refused("time.proposal-in-flight", 409, "This entry is being proposed now.");
      sending.add(entry);
      const outcome = yield* fromDelivery(() =>
        proposeEntry(origin, accepted(acceptance), confirmation, {
          reserve: (asked, key) => {
            const result = sync("time.reserve", (db, now) => reserveOutbox(db, asked, key, now));
            if (result !== "reserved")
              throw refused(
                `time.reserve-${result}`,
                409,
                "This entry cannot be proposed again from here. Check The Current.",
              );
          },
          finish: (key, finished) => {
            const result = sync("time.finish", (db, now) => finishOutbox(db, key, finished, now));
            if (result !== "finished")
              throw refused(`time.finish-${result}`, 409, "This proposal was already recorded.");
          },
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => sending.delete(entry))));
      const state = yield* read((db) => dayState(db, acceptance.day, acceptance.zone));
      return { outcome, state };
    }),

    /** Looks an uncertain proposal up in The Current by its own stored key. Never re-sends and
     * never reads a verdict: a receipt says The Current holds it, nothing more. Reachable for a
     * replaced acceptance too, because its reservation still blocks a resend. */
    status: Effect.fn("Time.status")(function* (
      identity: RequestIdentityValue,
      { acceptanceId, index }: { acceptanceId: string; index: number },
    ) {
      yield* admit(localBrowser(identity));
      const origin = yield* configured;
      const { acceptance, row } = yield* read((db) => {
        const found = readAcceptance(db, acceptanceId);
        const reservation = readOutbox(db, acceptanceId).find((r) => r.index === index);
        if (!found || !reservation)
          return refused("time.no-reservation", 404, "Nothing was proposed for this entry.");
        if (reservation.state !== "proposing" && reservation.state !== "ambiguous")
          return refused("time.reservation-settled", 409, "This entry already has its answer.");
        return { acceptance: found, row: reservation };
      });
      if (sending.has(`${acceptanceId}#${index}`))
        return yield* refused("time.proposal-in-flight", 409, "This entry is being proposed now.");
      const { key, day, payloadDigest, person, label, week, state } = row;
      const receipt = yield* fromDelivery(() =>
        reconcileEntry(origin, {
          key,
          state,
          acceptanceId,
          day,
          payloadDigest,
          index,
          person,
          label,
          week,
        }),
      );
      const now = yield* Clock.currentTimeMillis;
      return yield* tx("time.status", (db) => {
        if (receipt.state === "proposed") {
          const result = reconcileOutbox(db, key, receipt.proposalId, now);
          if (result !== "reconciled")
            return refused(
              `time.reservation-${result}`,
              409,
              "This entry changed while The Current was checked. Reload the day.",
            );
        }
        return { receipt, state: dayState(db, acceptance.day, acceptance.zone) };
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
