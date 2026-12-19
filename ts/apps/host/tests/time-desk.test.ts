import {
  activityMarkId,
  shellActivity,
  timeDayStateSchema,
  timeDraftSaveSchema,
  timeLogEntrySchema,
  newTimeEntryKey,
  type TimeDayState,
} from "@pe/host-contracts/agent";
import { calendarWindow } from "@pe/host-contracts/calendar";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { AuthorityDb, Refused, type RequestIdentityValue } from "@pe/host-core";
import { peDbSchema, sharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { ActivityHistory } from "../src/activity.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { HostFacts } from "../src/host-facts.ts";
import { activityReader } from "../src/reads/shell-activity.ts";
import { compactActivity, localDraftEntries, type ActivityAnswer } from "../src/time/compact.ts";
import { timeDesk } from "../src/time/desk.ts";
import {
  finishDelivery,
  nextAttempt,
  readAcceptance,
  readDelivery,
  trimRefusals,
  reconcileDelivery,
  reserveDelivery,
  timeNamespaces,
  writeDraft,
  type Reservation,
} from "../src/time/store.ts";
import { effectTest } from "./effect-test.ts";

const day = "2027-03-15";
const zone = "UTC";
const window = calendarWindow(day, 1, zone);
const at = (minutes: number) => window.fromMs + 9 * 3_600_000 + minutes * 60_000;
const title = "private-title-" + randomUUID();
const marker = "private-context-" + randomUUID();
const id = (caller: RequestIdentityValue["caller"], extra: Partial<RequestIdentityValue> = {}) =>
  ({ caller, requestId: randomUUID(), readOnly: false, ...extra }) as RequestIdentityValue;
const run = { thread: "thread-1", turn: "turn-1" };
const people = {
  browser: id({ kind: "human", via: "local" }, { localOwner: true }),
  terminal: id({ kind: "human", via: "cli" }, { localOwner: true }),
  forwarded: id({ kind: "human", via: "tailnet" }),
  pea: id({ kind: "pea", context: "t3:thread-1:turn-1", thread: run.thread, run, root: run }),
  peaBetweenTurns: id({ kind: "pea", context: "t3:thread-1", thread: run.thread }),
  client: id(
    { kind: "external-mcp", context: "t3:client:thread-1", label: "t3-client" },
    {
      readOnly: true,
    },
  ),
};

test("a local day is its own calendar day, the band's, and a skipped date is named", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const spring = calendarWindow("2027-03-14", 1, "America/New_York");
  expect(spring.toMs - spring.fromMs).toBe(23 * 3_600_000);
  expect(iso(spring.fromMs)).toBe("2027-03-14T05:00:00.000Z");
  const fall = calendarWindow("2027-11-07", 1, "America/New_York");
  expect(fall.toMs - fall.fromMs).toBe(25 * 3_600_000);
  expect(window.toMs - window.fromMs).toBe(86_400_000);
  // Midnight does not exist on these days: the day starts at 01:00 local (review-1 L3).
  expect(iso(calendarWindow("2026-09-06", 1, "America/Santiago").fromMs)).toBe(
    "2026-09-06T04:00:00.000Z",
  );
  expect(iso(calendarWindow("2026-03-08", 1, "America/Havana").fromMs)).toBe(
    "2026-03-08T05:00:00.000Z",
  );
  const apia = calendarWindow("2011-12-30", 1, "Pacific/Apia");
  // A skipped day starts on the next day that exists and names it, as the band shows it.
  expect([apia.day, iso(apia.fromMs), (apia.toMs - apia.fromMs) / 3_600_000]).toEqual([
    "2011-12-31",
    "2011-12-30T10:00:00.000Z",
    24,
  ]);
  const across = calendarWindow("2011-12-29", 3, "Pacific/Apia");
  expect([across.day, (across.toMs - across.fromMs) / 3_600_000]).toEqual(["2011-12-29", 48]);
});

test("hours are whole hundredths exactly, never rounded", () => {
  const entry = (hours: number) =>
    timeLogEntrySchema.safeParse({ day, hours, activity: "pm", line: "l" }).success;
  expect([0.01, 0.29, 0.91, 24].map(entry)).toEqual([true, true, true, true]);
  expect([1e-9, 0.001, 0.015, 0, 24.01, Number.NaN].map(entry)).toEqual(Array(6).fill(false));
});

test("compaction keeps only additive attention, merges neighbours and never refuses a busy day", () => {
  const base = { fromMs: 0, toMs: 100_000, asOfMs: 100_000, version: "a".repeat(64) };
  const coverage = {
    trayCutoffMs: 100_000,
    totalRows: 0,
    truncated: false,
    activity: "retained-only",
    hostFacts: "retained-only",
    sync: "imported-only",
    skippedSyncs: 0,
    peaRuns: "unavailable",
    foregroundMs: 0,
    excludedMs: 0,
    unknownMs: 0,
    conflictMs: 0,
  } as const;
  const fg = (app: string) => ({ kind: "foreground", app, pid: 1, processStartMs: 1 }) as const;
  const answer: ActivityAnswer = {
    ...base,
    coverage,
    rows: [
      { source: "attention", at: 0, through: 10_000, event: fg("Revit") },
      { source: "attention", at: 10_000, through: 20_000, event: fg("Revit") },
      { source: "attention", at: 20_000, through: 30_000, event: { kind: "unknown" } },
      { source: "attention", at: 30_000, through: 40_000, event: { kind: "idle" } },
      { source: "attention", at: 40_000, through: 60_000, event: fg("Mail") },
      { source: "attention", at: 60_000, through: 70_000, event: { kind: "conflict" } },
      { source: "attention", at: 70_000, through: 100_000, event: fg("Revit") },
    ],
  };
  const compact = compactActivity(answer);
  expect(compact.intervals.map((i) => [i.kind, i.app ?? null, i.through - i.at])).toEqual([
    ["foreground", "Revit", 20_000],
    ["unknown", null, 10_000],
    ["idle", null, 10_000],
    ["foreground", "Mail", 20_000],
    ["conflict", null, 10_000],
    ["foreground", "Revit", 30_000],
  ]);
  // Hours round down: 50 s is 0.01 h; 20 s of Mail is under 0.01 h and cannot be an entry. Both
  // stay in the allocation, so the 14 s and the 20 s left out are visible.
  const { entries, apps, otherAppsMs } = localDraftEntries(compact, [0, 100_000]);
  expect(entries.map((e) => [e.measured?.app, e.measured?.ms, e.hours, e.activity])).toEqual([
    ["Revit", 50_000, 0.01, null],
  ]);
  expect(entries[0].measured).toMatchObject({
    spans: [[0, 100_000]],
    intervals: 2,
    marks: ["attention:0", "attention:70000"],
  });
  expect(entries[0].key).toMatch(/^e[0-9a-z]{16}$/);
  expect([apps, otherAppsMs]).toEqual([
    [
      { app: "Revit", ms: 50_000, held: 0, drafted: 36_000, review: false },
      { app: "Mail", ms: 20_000, held: 0, drafted: 0, review: false },
    ],
    0,
  ]);
  // An entry already sent keeps its own spans. Only Revit time outside them is new, by instant,
  // whatever the person typed for the sent entry's hours.
  const sent = { ...entries[0], hours: 0.25, activity: "pm" as const, line: "l-1" };
  const longer = compactActivity({
    ...answer,
    rows: [
      ...answer.rows,
      { source: "attention", at: 100_000, through: 172_000, event: fg("Revit") },
    ],
  });
  const again = localDraftEntries(longer, [0, 172_000], [sent]);
  expect(again.entries.map((e) => [e.key === sent.key, e.measured?.ms, e.hours])).toEqual([
    [true, 50_000, 0.25],
    [false, 72_000, 0.02],
  ]);
  expect(again.entries[1].measured).toMatchObject({
    spans: [[100_000, 172_000]],
    // The new time continues the last Revit interval, so it links that interval by its start.
    marks: ["attention:70000"],
  });
  expect(again.apps[0]).toEqual({
    app: "Revit",
    ms: 122_000,
    held: 50_000,
    drafted: 72_000,
    review: false,
  });
  // An interval that ran on past the sent entry's horizon: only the part after it is new.
  const extended = compactActivity({
    ...answer,
    rows: [{ source: "attention", at: 0, through: 90_000, event: fg("Revit") }],
  });
  const early = localDraftEntries(extended, [0, 40_000]).entries[0];
  const later = localDraftEntries(extended, [0, 90_000], [early]);
  expect(later.entries.map((e) => [e.measured?.ms, e.measured?.spans])).toEqual([
    [40_000, [[0, 40_000]]],
    [50_000, [[40_000, 90_000]]],
  ]);
  // A claim from another day's send, inside this window, is held the same way.
  const neighbour = localDraftEntries(
    extended,
    [0, 90_000],
    [],
    [{ app: "Revit", spans: [[0, 30_000]] }],
  );
  expect(neighbour.entries.map((e) => [e.measured?.ms, e.measured?.spans])).toEqual([
    [60_000, [[30_000, 90_000]]],
  ]);
  // When overlap cannot be determined the application is left for review, never drafted.
  const unknown = localDraftEntries(longer, [0, 172_000], [sent], [], true);
  expect([unknown.entries.length, unknown.apps[0].review, unknown.apps[0].drafted]).toEqual([
    1,
    true,
    0,
  ]);
  const shattered = localDraftEntries(
    longer,
    [0, 172_000],
    [],
    Array.from({ length: 70 }, (_, i) => ({
      app: "Revit",
      spans: [[i * 2000, i * 2000 + 1000] as const],
    })),
  );
  expect(shattered.apps.find((a) => a.app === "Revit")?.review).toBe(true);
  expect(shattered.entries.some((e) => e.measured?.app === "Revit")).toBe(false);
  const dense: ActivityAnswer = {
    ...answer,
    rows: Array.from({ length: 2000 }, (_, i) => ({
      source: "attention" as const,
      at: i * 10_000,
      through: i * 10_000 + 10_000,
      event: i % 2 ? fg("Revit") : { kind: "unknown" as const },
    })),
  };
  const busy = localDraftEntries(compactActivity(dense), [0, 20_000_000]);
  // 2,000 alternating ten-second intervals: far past the old 24 KiB refusal, drafted in full.
  // Links are bounded after allocation: the first 200 of the 1,000 intervals this entry claims.
  expect(
    busy.entries.map((e) => [
      e.measured?.app,
      e.measured?.ms,
      e.hours,
      e.measured?.marks.length,
      e.measured?.intervals,
    ]),
  ).toEqual([["Revit", 10_000_000, 2.77, 200, 1000]]);
  expect(busy.apps).toEqual([
    { app: "Revit", ms: 10_000_000, held: 0, drafted: 9_972_000, review: false },
  ]);
  const keys = new Set(
    Array.from({ length: 50 }, () => localDraftEntries(compact, [0, 100_000]).entries[0].key),
  );
  expect(keys.size).toBe(50);
});

const open = Effect.fn("TimeTest.open")(function* () {
  const rootPath = mkdtempSync(join(tmpdir(), "pe-time-"));
  const config = {
    ...resolveDesktopHostConfig(["--no-revit"]),
    rootPath,
    stateTree: () => stateTree(rootPath),
  };
  const ctx = yield* Layer.build(desktopHostLayer(config, { readRuntime: {} }));
  const file = desktopPeDbPath(config);
  const db = sharedPeDb(file);
  const facts = new HostFacts(() => db, Date.now);
  yield* Effect.addFinalizer(() => Effect.promise(() => facts.close()));
  const authority = Context.get(ctx, AuthorityDb);
  // The recorder that takes the lines also answers the Tray cutoff, as in the Host.
  const history = new ActivityHistory(db);
  const reader = activityReader(authority, facts, history);
  const desk = timeDesk({ authority, readActivity: reader, gateway: () => "https://gateway.test" });
  const unset = timeDesk({ authority, readActivity: reader, gateway: () => null });
  return { db, file, authority, history, reader, desk, unset };
});

/** Real Tray lines every five seconds through the recorder's own parser. */
function record(history: ActivityHistory) {
  const session = randomUUID();
  let sequence = 0;
  const line = (ms: number, event: object) =>
    history.line(JSON.stringify({ source: "tray", session, sequence: ++sequence, at: ms, event }));
  return (fromMin: number, toMin: number, kind: "foreground" | "idle", app = "Revit") => {
    for (let ms = at(fromMin); ms < at(toMin); ms += 5000)
      line(
        ms,
        kind === "idle"
          ? { kind, lastInputMs: at(fromMin) }
          : { kind, app, pid: 41, processStartMs: at(-60), title, lastInputMs: ms },
      );
  };
}

const failure = <A>(effect: Effect.Effect<A, Refused>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => [error.status, error.problem]),
  );

effectTest(
  "a local draft measures real recorded attention and acceptance binds the exact reviewed revision",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(window.toMs + 3_600_000);
      const { file, authority, history, reader, desk, unset } = yield* open();
      const sample = record(history);
      sample(0, 30, "foreground");
      sample(30, 45, "foreground", "Mail");
      sample(45, 50, "idle");
      sample(50, 60, "foreground");

      // Independent oracle: the T1 read itself, every page, summed per application.
      const rows = [];
      let after;
      do {
        const page = shellActivity.data.parse(
          yield* reader({ ...window, ...(after ? { after } : {}) }),
        );
        rows.push(...page.rows);
        after = page.next;
      } while (after);
      const measured = new Map<string, number>();
      for (const row of rows)
        if (row.source === "attention" && row.event.kind === "foreground")
          measured.set(row.event.app, (measured.get(row.event.app) ?? 0) + row.through - row.at);
      expect(measured.get("Revit")).toBeGreaterThan(39 * 60_000);
      expect(measured.get("Mail")).toBeGreaterThan(14 * 60_000);

      // Admission: only the local person's own surfaces see the day; only the browser drafts.
      for (const who of [people.forwarded, people.pea, people.client])
        expect(yield* failure(desk.day(who, { day, zone }))).toEqual([403, "time.local-only"]);
      const empty = yield* desk.day(people.terminal, { day, zone });
      expect(empty.draft).toBeNull();
      for (const who of [people.terminal, people.pea, people.forwarded])
        expect(yield* failure(desk.draft(who, { day, zone }))).toEqual([403, "time.browser-only"]);

      const built = timeDayStateSchema.parse(yield* desk.draft(people.browser, { day, zone }));
      const draft = built.draft!;
      expect(JSON.stringify(built)).not.toContain(title);
      expect(draft.evidence.truncated).toBe(false);
      expect(draft.entries.map((e) => [e.measured!.app, e.measured!.ms])).toEqual([
        ["Revit", measured.get("Revit")],
        ["Mail", measured.get("Mail")],
      ]);
      for (const entry of draft.entries) {
        expect(entry.hours).toBe(Math.floor(entry.measured!.ms / 36_000) / 100);
        expect(entry.activity).toBeNull();
        const marks = new Set(rows.map(activityMarkId));
        expect(entry.measured!.marks.every((mark) => marks.has(mark))).toBe(true);
      }
      // Asking again returns the same draft. Rebuilding needs the digest the person sees.
      expect((yield* desk.draft(people.browser, { day, zone })).draft!.digest).toBe(draft.digest);
      expect(
        yield* failure(desk.draft(people.browser, { day, zone, replace: "0".repeat(64) })),
      ).toEqual([409, "time.draft-changed"]);

      // Pea stages context from an owner-initiated turn and learns nothing back.
      const staged = yield* desk.stage(people.pea, {
        day,
        items: [{ source: "calendar", label: "Coordination call", excerpt: marker }],
      });
      expect(staged).toEqual({ staged: 1, open: `/activity?day=${day}` });
      for (const who of [people.peaBetweenTurns, people.browser, people.terminal, people.client])
        expect(
          yield* failure(
            desk.stage(who, { day, items: [{ source: "note", label: "x", excerpt: "" }] }),
          ),
        ).toEqual([403, "time.owner-turn-only"]);
      const withContext = yield* desk.day(people.browser, { day, zone });
      const contextId = withContext.context[0].id;
      expect(withContext.context[0]).toMatchObject({ excerpt: marker, from: run });

      // Incomplete entries cannot be accepted; the person supplies activity and a line or category.
      expect(
        yield* failure(desk.accept(people.browser, { day, zone, digest: draft.digest })),
      ).toEqual([422, "time.entry-incomplete"]);
      const [revit, mail] = draft.entries;
      expect(new Set(draft.entries.map((e) => e.key)).size).toBe(2);
      const drafted = (hours: number) => Math.round(hours * 100) * 36_000;
      expect(draft.evidence.apps).toEqual([
        {
          app: "Revit",
          ms: revit.measured!.ms,
          held: 0,
          drafted: drafted(revit.hours),
          review: false,
        },
        {
          app: "Mail",
          ms: mail.measured!.ms,
          held: 0,
          drafted: drafted(mail.hours),
          review: false,
        },
      ]);
      type Edit = Omit<typeof revit, "measured">;
      const strip = ({ measured: _m, ...entry }: Partial<typeof revit>) => entry as Edit;
      const added = newTimeEntryKey();
      const edits = {
        day,
        zone,
        baseDigest: draft.digest,
        contextIds: [contextId],
        entries: [
          {
            ...revit,
            activity: "m-design" as const,
            line: "line-7",
            detail: "Ductwork layout",
            notes: [contextId],
          },
          {
            ...mail,
            activity: "general" as const,
            category: "internal-meetings" as const,
            hours: 0.25,
          },
          {
            key: added,
            hours: 0.5,
            activity: "pm" as const,
            line: null,
            category: null,
            detail: "Call",
            unbilledReason: null,
            notes: [contextId],
          },
        ].map(strip),
      };
      expect(timeDraftSaveSchema.safeParse(edits).success).toBe(true);
      const hoursOff = { ...edits, entries: [{ ...edits.entries[0], hours: 1e-9 }] };
      expect(timeDraftSaveSchema.safeParse(hoursOff).success).toBe(false);
      // An entry cites only notes included now; recorded evidence is the Host's, never cited.
      for (const notes of [["attention:1"], [randomUUID()], [contextId]]) {
        const forged = {
          ...edits,
          contextIds: notes[0] === contextId ? [] : edits.contextIds,
          entries: [{ ...edits.entries[0], notes }],
        };
        expect(yield* failure(desk.save(people.browser, forged))).toEqual([
          422,
          "time.note-unknown",
        ]);
      }
      expect(
        yield* failure(desk.save(people.browser, { ...edits, contextIds: [randomUUID()] })),
      ).toEqual([422, "time.context-unknown"]);
      expect(yield* failure(desk.save(people.terminal, edits))).toEqual([403, "time.browser-only"]);
      // A different zone is a different day window: nothing edits a draft built for another.
      expect(yield* failure(desk.save(people.browser, { ...edits, zone: "Asia/Tokyo" }))).toEqual([
        409,
        "time.window-changed",
      ]);
      const tokyo = yield* desk.day(people.browser, { day, zone: "Asia/Tokyo" });
      expect([tokyo.zone, tokyo.draft?.zone, tokyo.window.fromMs]).toEqual([
        "Asia/Tokyo",
        zone,
        calendarWindow(day, 1, "Asia/Tokyo").fromMs,
      ]);
      // Neither a line nor a category: The Current could not file it, so it cannot be accepted.
      const unfiled = (yield* desk.save(people.browser, edits)).draft!;
      expect(
        yield* failure(desk.accept(people.browser, { day, zone, digest: unfiled.digest })),
      ).toEqual([422, "time.entry-incomplete"]);
      edits.baseDigest = unfiled.digest;
      edits.entries[2] = { ...edits.entries[2], line: "line-8" };
      // Two tabs save from the same revision at once: exactly one wins.
      const raced = yield* Effect.all(
        [desk.save(people.browser, edits), desk.save(people.browser, edits)].map((save) =>
          Effect.result(save),
        ),
        { concurrency: "unbounded" },
      );
      expect(raced.map((r) => (r._tag === "Success" ? "saved" : r.failure.problem)).sort()).toEqual(
        ["saved", "time.draft-changed"],
      );
      const saved = (yield* desk.day(people.browser, { day, zone })).draft!;
      expect(saved.revision).toBe(3);
      // R2-L1: a saved citation does not outlive its note's selection.
      expect(
        yield* failure(
          desk.save(people.browser, { ...edits, baseDigest: saved.digest, contextIds: [] }),
        ),
      ).toEqual([422, "time.note-unknown"]);
      // R2-L2: The Current files a category as non-billable and refuses a reason on it, and an
      // Other reason needs words. Neither can be accepted.
      for (const [entry, message] of [
        [
          { ...edits.entries[1], unbilledReason: "contract" as const },
          "A category is never billed",
        ],
        [
          { ...edits.entries[2], unbilledReason: "other" as const, detail: " " },
          "Describe the work",
        ],
      ] as const) {
        const entries = edits.entries.map((e) => (e.key === entry.key ? entry : e));
        const bad = (yield* desk.save(people.browser, {
          ...edits,
          baseDigest: saved.digest,
          entries,
        })).draft!;
        const refusal = yield* desk
          .accept(people.browser, { day, zone, digest: bad.digest })
          .pipe(Effect.flip);
        expect([refusal.problem, refusal.message.startsWith(message)]).toEqual([
          "time.entry-incomplete",
          true,
        ]);
        // Back to the reviewed revision, by the person's own save.
        const back = (yield* desk.save(people.browser, {
          ...edits,
          baseDigest: bad.digest,
        })).draft!;
        saved.digest = back.digest;
        saved.revision = back.revision;
      }
      expect(
        timeLogEntrySchema.safeParse({
          day,
          hours: 1,
          activity: "general",
          line: "line-1",
          unbilledReason: "other",
          detail: "Warranty visit",
        }).success,
      ).toBe(true);
      expect(saved.entries[2].measured).toBeNull();
      expect(saved.entries[0].measured).toEqual(revit.measured);
      expect(
        yield* failure(desk.accept(people.browser, { day, zone, digest: draft.digest })),
      ).toEqual([409, "time.draft-changed"]);
      expect(
        yield* failure(
          desk.accept(people.browser, { day: "2027-03-16", zone, digest: saved.digest }),
        ),
      ).toEqual([409, "time.draft-changed"]);
      expect(
        yield* failure(
          desk.accept(people.browser, { day, zone: "Asia/Tokyo", digest: saved.digest }),
        ),
      ).toEqual([409, "time.window-changed"]);
      for (const who of [people.terminal, people.pea, people.forwarded, people.client])
        expect(yield* failure(desk.accept(who, { day, zone, digest: saved.digest }))).toEqual([
          403,
          "time.browser-only",
        ]);

      const { acceptance, state } = yield* desk.accept(people.browser, {
        day,
        zone,
        digest: saved.digest,
      });
      expect(state.acceptance?.acceptanceId).toBe(acceptance.acceptanceId);
      expect(acceptance.entries.map((e) => e.args)).toEqual([
        {
          day,
          hours: revit.hours,
          activity: "m-design",
          line: "line-7",
          detail: "Ductwork layout",
        },
        { day, hours: 0.25, activity: "general", category: "internal-meetings" },
        { day, hours: 0.5, activity: "pm", line: "line-8", detail: "Call" },
      ]);
      expect(acceptance.entries.map((e) => e.key)).toEqual([revit.key, mail.key, added]);
      expect(acceptance.entries.map((e) => e.measured)).toEqual([
        revit.measured,
        mail.measured,
        null,
      ]);
      for (const entry of acceptance.entries) timeLogEntrySchema.parse(entry.args);
      expect(acceptance.corrections).toEqual({ added: 1, removed: 0, changed: 2 });
      expect(acceptance.replaces).toBeNull();
      const again = yield* desk.accept(people.browser, { day, zone, digest: saved.digest });
      expect(again.acceptance.acceptanceId).toBe(acceptance.acceptanceId);

      // Proposing is a second explicit act through the real adapter. No gateway: nothing leaves.
      // With one configured, every refusal below comes before any network call.
      const confirm = {
        acceptanceId: acceptance.acceptanceId,
        day,
        zone,
        payloadDigest: acceptance.payloadDigest,
        entry: revit.key,
        person: "person-1",
        label: "Disposable Person",
        week: "2027-W11",
      };
      expect(yield* failure(unset.propose(people.browser, confirm))).toEqual([
        503,
        "time.gateway-unset",
      ]);
      for (const [change, problem] of [
        [{ payloadDigest: "f".repeat(64) }, "time.acceptance-changed"],
        [{ entry: newTimeEntryKey() }, "time.acceptance-changed"],
        [{ zone: "Asia/Tokyo" }, "time.window-changed"],
        [{ acceptanceId: randomUUID() }, "time.acceptance-replaced"],
      ] as const)
        expect(yield* failure(desk.propose(people.browser, { ...confirm, ...change }))).toEqual([
          409,
          problem,
        ]);
      for (const who of [people.terminal, people.pea, people.forwarded])
        expect(
          yield* failure(desk.inspect(who, { acceptanceId: acceptance.acceptanceId, zone })),
        ).toEqual([403, "time.browser-only"]);

      // Delivery ledger: one row per send of one logical entry, committed before the call, only
      // for the current exact acceptance of the stored draft in its own zone.
      const [args0, args1, args2] = acceptance.entries.map((e) => e.args);
      const base: Reservation = { ...confirm, attempt: 1 };
      const key = (entry: string, attempt: number) => `pe:time:${day}:${entry}#${attempt}@test`;
      const ask = (over: Partial<Reservation>, args = args0, k = key(revit.key, 1), now = 1) =>
        [{ ...base, ...over }, args, k, now] as const;
      const steps = yield* authority.tx("test.delivery", (tx) => [
        reserveDelivery(tx, ...ask({ payloadDigest: "f".repeat(64) })),
        reserveDelivery(tx, ...ask({ day: "2027-03-16" })),
        reserveDelivery(tx, ...ask({ zone: "Asia/Tokyo" })),
        reserveDelivery(tx, ...ask({ entry: newTimeEntryKey() })),
        reserveDelivery(tx, ...ask({}, args1)),
        reserveDelivery(tx, ...ask({ acceptanceId: randomUUID() })),
        reserveDelivery(tx, ...ask({ attempt: 2 })),
        reserveDelivery(tx, ...ask({}, args0, key(revit.key, 1), 2)),
        reserveDelivery(tx, ...ask({}, args0, key(revit.key, 1) + "x", 3)),
        reserveDelivery(tx, ...ask({ entry: mail.key }, args1, key(mail.key, 1), 4)),
        finishDelivery(tx, key(revit.key, 1), { state: "proposed", proposalId: "proposal-9" }, 5),
        finishDelivery(tx, key(revit.key, 1), { state: "refused" }, 6),
        finishDelivery(tx, key(mail.key, 1), { state: "ambiguous" }, 7),
        reserveDelivery(tx, ...ask({ entry: mail.key, attempt: 2 }, args1, key(mail.key, 2), 8)),
        // Only a refusal opens a next attempt, under a new key.
        reserveDelivery(tx, ...ask({ entry: added }, args2, key(added, 1), 9)),
        finishDelivery(tx, key(added, 1), { state: "refused" }, 10),
        reserveDelivery(tx, ...ask({ entry: added }, args2, key(added, 9), 11)),
        reserveDelivery(tx, ...ask({ entry: added, attempt: 2 }, args2, key(added, 2), 12)),
        finishDelivery(tx, key(added, 2), { state: "ambiguous" }, 13),
        finishDelivery(tx, "missing", { state: "refused" }, 14),
      ]);
      expect(steps).toEqual([
        "changed",
        "changed",
        "window-changed",
        "entry",
        "entry",
        "not-current",
        "held",
        "reserved",
        "held",
        "reserved",
        "finished",
        "finished-already",
        "finished",
        "held",
        "reserved",
        "finished",
        "held",
        "reserved",
        "finished",
        "missing",
      ]);
      // A lookup names one uncertain send by its key, in the browser, through a gateway.
      const look = (k: string) => ({ key: k, zone });
      expect(yield* failure(desk.status(people.browser, look(key(revit.key, 1))))).toEqual([
        409,
        "time.reservation-settled",
      ]);
      expect(yield* failure(desk.status(people.browser, look(key(added, 1))))).toEqual([
        409,
        "time.reservation-settled",
      ]);
      expect(yield* failure(desk.status(people.browser, look("pe:time:nothing")))).toEqual([
        404,
        "time.no-reservation",
      ]);
      expect(yield* failure(unset.status(people.browser, look(key(mail.key, 1))))).toEqual([
        503,
        "time.gateway-unset",
      ]);
      for (const who of [people.terminal, people.pea, people.forwarded])
        expect(yield* failure(desk.status(who, look(key(mail.key, 1))))).toEqual([
          403,
          "time.browser-only",
        ]);
      // A receipt found by the row's own key settles it as proposed, once. Nothing re-opens a send.
      const receipts = yield* authority.tx("test.receipt", (tx) => [
        reconcileDelivery(tx, key(revit.key, 1), "other", 21),
        reconcileDelivery(tx, key(mail.key, 1), "proposal-10", 22),
        reconcileDelivery(tx, key(mail.key, 1), "proposal-11", 23),
        reconcileDelivery(tx, "missing", "proposal-12", 24),
        nextAttempt(tx, day, mail.key),
      ]);
      expect(receipts).toEqual(["settled", "reconciled", "settled", "missing", "held"]);
      const sends = () =>
        desk
          .day(people.browser, { day, zone })
          .pipe(
            Effect.map((s) =>
              s.deliveries.map((row) => [row.entry, row.attempt, row.state, row.proposalId]),
            ),
          );
      const ledger = [
        [revit.key, 1, "proposed", "proposal-9"],
        [mail.key, 1, "proposed", "proposal-10"],
        [added, 1, "refused", null],
        [added, 2, "ambiguous", null],
      ];
      expect(yield* sends()).toEqual(ledger);
      // Each send keeps the accepted measurement as its own provenance.
      expect(yield* authority.read((db) => readDelivery(db, key(revit.key, 1))?.measured)).toEqual(
        revit.measured,
      );

      // S1: untick the context, save and accept again. No sent argument changed. Every send stays
      // visible and checkable, and none of the three entries can be proposed again.
      const unticked = (yield* desk.save(people.browser, {
        ...edits,
        baseDigest: saved.digest,
        contextIds: [],
        entries: edits.entries.map((e) => ({
          ...e,
          notes: e.notes.filter((b) => b !== contextId),
        })),
      })).draft!;
      const second = yield* desk.accept(people.browser, { day, zone, digest: unticked.digest });
      expect(second.acceptance.replaces).toBe(acceptance.acceptanceId);
      expect(second.acceptance.payloadDigest).toBe(acceptance.payloadDigest);
      expect(yield* sends()).toEqual(ledger);
      const confirm2 = {
        ...confirm,
        acceptanceId: second.acceptance.acceptanceId,
        payloadDigest: second.acceptance.payloadDigest,
      };
      for (const entry of [revit.key, mail.key, added])
        expect(yield* failure(desk.propose(people.browser, { ...confirm2, entry }))).toEqual([
          409,
          "time.entry-held",
        ]);
      expect(
        yield* authority.tx("test.replay", (tx) =>
          reserveDelivery(tx, { ...confirm2, attempt: 2 }, args0, key(revit.key, 2), 30),
        ),
      ).toBe("held");
      expect(yield* failure(desk.status(people.browser, look(key(added, 2))))).not.toEqual([
        404,
        "time.no-reservation",
      ]);
      // The old acceptance can no longer reserve anything.
      expect(
        yield* authority.tx("test.replaced", (tx) =>
          reserveDelivery(tx, base, args0, key(revit.key, 2), 31),
        ),
      ).toBe("not-current");

      // A sent entry may move but never change or leave. An equal new row is its own entry.
      const sentEdits = { ...edits, baseDigest: unticked.digest, contextIds: [] };
      const current = unticked.entries.map(strip);
      for (const entries of [
        [{ ...current[0], hours: 0.5 }, current[1], current[2]],
        [current[0], current[2]],
      ])
        expect(yield* failure(desk.save(people.browser, { ...sentEdits, entries }))).toEqual([
          409,
          "time.entry-held",
        ]);
      const twin = { ...current[1], key: newTimeEntryKey(), notes: [] };
      const reordered = (yield* desk.save(people.browser, {
        ...sentEdits,
        entries: [current[2], twin, current[1], current[0]],
      })).draft!;
      const third = yield* desk.accept(people.browser, { day, zone, digest: reordered.digest });
      expect(third.acceptance.entries.map((e) => e.key)).toEqual([
        added,
        twin.key,
        mail.key,
        revit.key,
      ]);
      expect(third.acceptance.entries[1].args).toEqual(third.acceptance.entries[2].args);
      const confirm3 = {
        ...confirm,
        acceptanceId: third.acceptance.acceptanceId,
        payloadDigest: third.acceptance.payloadDigest,
      };
      // L1: another tab saves after this acceptance. The stale acceptance cannot send.
      const moved = (yield* desk.save(people.browser, {
        ...sentEdits,
        baseDigest: reordered.digest,
        entries: [current[2], { ...twin, detail: "Typed elsewhere" }, current[1], current[0]],
      })).draft!;
      expect(
        yield* failure(desk.propose(people.browser, { ...confirm3, entry: twin.key })),
      ).toEqual([409, "time.draft-changed"]);
      expect(
        yield* failure(desk.inspect(people.browser, { acceptanceId: confirm3.acceptanceId, zone })),
      ).toEqual([409, "time.draft-changed"]);
      expect(
        yield* authority.tx("test.stale", (tx) =>
          reserveDelivery(
            tx,
            { ...confirm3, entry: twin.key, attempt: 1 },
            args1,
            key(twin.key, 1),
            40,
          ),
        ),
      ).toBe("changed");
      // Accepted again, the equal row reserves under its own key beside the sent one.
      const fourth = yield* desk.accept(people.browser, { day, zone, digest: moved.digest });
      const twinArgs = { ...args1, detail: "Typed elsewhere" };
      expect(
        yield* authority.tx("test.twin", (tx) => [
          reserveDelivery(
            tx,
            {
              ...confirm,
              acceptanceId: fourth.acceptance.acceptanceId,
              payloadDigest: fourth.acceptance.payloadDigest,
              entry: twin.key,
              attempt: 1,
            },
            twinArgs,
            key(twin.key, 1),
            41,
          ),
          finishDelivery(tx, key(twin.key, 1), { state: "refused" }, 42),
        ]),
      ).toEqual(["reserved", "finished"]);

      // A rebuild keeps every sent entry exactly, with its key, and the context selection. Their
      // measured time is not drafted again; the unsent twin is replaced like any edit.
      const reticked = (yield* desk.save(people.browser, {
        ...sentEdits,
        baseDigest: moved.digest,
        contextIds: [contextId],
        entries: [current[2], current[1], current[0]],
      })).draft!;
      const rebuilt = (yield* desk.draft(people.browser, { day, zone, replace: reticked.digest }))
        .draft!;
      expect(rebuilt.contextIds).toEqual([contextId]);
      const fields = (e: Edit) => [e.key, e.hours, e.activity, e.line, e.category, e.detail];
      expect(rebuilt.entries.map(fields)).toEqual(reticked.entries.map(fields));
      expect(yield* sends()).toEqual([...ledger, [twin.key, 1, "refused", null]]);
      expect(
        yield* authority.read((db) => readAcceptance(db, acceptance.acceptanceId)?.entries),
      ).toEqual(acceptance.entries);

      // A date the zone skipped is refused before any read.
      expect(
        yield* failure(desk.draft(people.browser, { day: "2011-12-30", zone: "Pacific/Apia" })),
      ).toEqual([422, "time.day-skipped"]);

      // Private words stay in private namespaces. Titles never leave the recorder.
      const sql = new DatabaseSync(file, { readOnly: true });
      try {
        const tables = sql
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all() as { name: string }[];
        const hits: string[] = [];
        for (const { name } of tables) {
          const columns = sql.prepare("SELECT name FROM pragma_table_info(?)").all(name) as {
            name: string;
          }[];
          const q = (x: string) => '"' + x.replaceAll('"', '""') + '"';
          const where = columns
            .map((c) => `instr(CAST(${q(c.name)} AS TEXT), $m) > 0`)
            .join(" OR ");
          const select = name === "kv" ? "ns" : "'" + name + "'";
          for (const needle of [marker, title])
            for (const row of sql
              .prepare(`SELECT ${select} AS at FROM ${q(name)} WHERE ${where}`)
              .all({ m: needle }) as { at: string }[])
              hits.push(`${needle === marker ? "marker" : "title"}@${row.at}`);
        }
        expect(hits.sort()).toEqual([
          `marker@${timeNamespaces.context}`,
          ...Array(hits.filter((h) => h.startsWith("title@")).length).fill(
            "title@private_activity",
          ),
        ]);
      } finally {
        sql.close();
      }
    }),
);

effectTest("a busy day through the real recorder drafts in full (review-1 L5)", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(window.toMs + 3_600_000);
    const { history, desk } = yield* open();
    const sample = record(history);
    for (let i = 0; i < 150; i++)
      sample(i / 6, (i + 1) / 6, "foreground", i % 2 ? "Mail" : "Revit");
    const built = (yield* desk.draft(people.browser, { day, zone })).draft!;
    expect(built.entries.map((e) => e.measured?.app)).toEqual(["Revit", "Mail"]);
    const listed = built.evidence.apps.reduce((sum, app) => sum + app.ms, 0);
    expect(listed).toBe(built.evidence.foregroundMs);
    // The recorder counts from one line to the next of the same app; each switch leaves its
    // five-second gap unknown. 150 segments, 5 s each.
    expect(listed).toBe(150 * 5000);
  }),
);

/** Fills every unsent entry, accepts, and records one received send per unsent entry, through
 * the real reservation. Returns the stored draft as sent. */
const holdAll = Effect.fn("TimeTest.holdAll")(function* (
  t: Effect.Success<ReturnType<typeof open>>,
  d: string,
  z: string,
) {
  const { desk, authority } = t;
  const before = (yield* desk.day(people.browser, { day: d, zone: z })).draft!;
  const sent = new Set(
    (yield* desk.day(people.browser, { day: d, zone: z })).deliveries.map((r) => r.entry),
  );
  const saved = (yield* desk.save(people.browser, {
    day: d,
    zone: z,
    baseDigest: before.digest,
    contextIds: before.contextIds,
    entries: before.entries.map(({ measured: _m, ...e }) =>
      sent.has(e.key) ? e : { ...e, activity: "m-design" as const, line: "line-1" },
    ),
  })).draft!;
  const { acceptance } = yield* desk.accept(people.browser, {
    day: d,
    zone: z,
    digest: saved.digest,
  });
  yield* authority.tx("test.hold", (tx) => {
    for (const { key: entry, args } of acceptance.entries) {
      if (sent.has(entry)) continue;
      const k = `pe:time:${d}:${entry}#1@test`;
      const reservation: Reservation = {
        acceptanceId: acceptance.acceptanceId,
        day: d,
        zone: z,
        payloadDigest: acceptance.payloadDigest,
        entry,
        attempt: 1,
        person: "person-1",
        label: "Disposable Person",
        week: "2027-W11",
      };
      expect(reserveDelivery(tx, reservation, args, k, 1)).toBe("reserved");
      expect(finishDelivery(tx, k, { state: "proposed", proposalId: "p-" + entry }, 2)).toBe(
        "finished",
      );
    }
  });
  return saved;
});
const rebuild = Effect.fn("TimeTest.rebuild")(function* (
  t: Effect.Success<ReturnType<typeof open>>,
  d: string,
  z: string,
) {
  const current = (yield* t.desk.day(people.browser, { day: d, zone: z })).draft;
  return (yield* t.desk.draft(people.browser, {
    day: d,
    zone: z,
    ...(current ? { replace: current.digest } : {}),
  })).draft!;
});
const markAt = (mark: string) => Number(mark.slice(mark.indexOf(":") + 1));

effectTest(
  "a rebuild drafts only recorded time no sent entry claims (review-2 S1, real recorder)",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(at(75) + 1000);
      const t = yield* open();
      const sample = record(t.history);
      // 450 alternating ten-second segments: 225 Revit intervals, past the 200 links an entry
      // shows. The Tray is live: its cutoff is the last line.
      for (let i = 0; i < 450; i++)
        sample(i / 6, (i + 1) / 6, "foreground", i % 2 ? "Mail" : "Revit");
      const first = yield* rebuild(t, day, zone);
      const revit = first.entries.find((e) => e.measured?.app === "Revit")!;
      expect([revit.measured!.intervals, revit.measured!.marks.length]).toEqual([225, 200]);
      const sent = yield* holdAll(t, day, zone);
      // New work later the same day, then a rebuild.
      const later = record(t.history);
      later(90, 100, "foreground");
      yield* TestClock.setTime(at(100) + 1000);
      const next = yield* rebuild(t, day, zone);
      const kept = next.entries.slice(0, 2);
      expect(kept.map((e) => [e.key, e.hours, e.measured])).toEqual(
        sent.entries.map((e) => [e.key, e.hours, e.measured]),
      );
      const fresh = next.entries.slice(2);
      expect(fresh.map((e) => [e.measured?.app, e.measured?.ms])).toEqual([["Revit", 595_000]]);
      // Every link of the new row is the new work; none is the sent row's.
      const links = fresh[0].measured!.marks;
      expect(links.length).toBe(1);
      expect(links.every((m) => markAt(m) >= at(90))).toBe(true);
      expect(links.some((m) => revit.measured!.marks.includes(m))).toBe(false);
      const app = next.evidence.apps.find((a) => a.app === "Revit")!;
      expect([app.held, app.drafted, app.review]).toEqual([
        revit.measured!.ms,
        Math.floor(595_000 / 36_000) * 36_000,
        false,
      ]);
    }),
);

effectTest("another zone and a neighbouring day draft only their own sessions (review-2 S1)", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at(30 * 60));
    const t = yield* open();
    const kiritimati = "Pacific/Kiritimati";
    const sample = record(t.history);
    // A: inside Kiritimati's 2027-03-15 only. B: inside UTC's 2027-03-15 only. C: inside
    // Kiritimati's 2027-03-16 and UTC's 2027-03-16. Each 20 minutes of Revit.
    sample(-13 * 60, -13 * 60 + 20, "foreground");
    sample(3 * 60, 3 * 60 + 20, "foreground");
    sample(17 * 60, 17 * 60 + 20, "foreground");
    const utc = yield* rebuild(t, day, zone);
    expect(utc.entries.map((e) => [e.measured?.app, e.measured?.ms])).toEqual([
      ["Revit", 1_195_000],
    ]);
    const sentB = (yield* holdAll(t, day, zone)).entries[0];
    // The same date rebuilt in Kiritimati keeps the sent entry and drafts session A only.
    const k = yield* rebuild(t, day, kiritimati);
    expect(k.zone).toBe(kiritimati);
    expect(k.entries.map((e) => [e.key, e.measured?.ms])).toEqual([
      [sentB.key, 1_195_000],
      [k.entries[1].key, 1_195_000],
    ]);
    const a = k.entries[1].measured!;
    expect(a.marks.every((m) => markAt(m) >= at(-13 * 60) && markAt(m) < at(-12 * 60))).toBe(true);
    expect(a.spans.every(([from, to]) => from >= k.evidence.fromMs && to <= k.evidence.toMs)).toBe(
      true,
    );
    expect(k.evidence.apps).toEqual([
      { app: "Revit", ms: 1_195_000, held: 0, drafted: 33 * 36_000, review: false },
    ]);
    // The next day in Kiritimati overlaps UTC's sent day: session B stays held, C is new.
    const next = "2027-03-16";
    const k2 = yield* rebuild(t, next, kiritimati);
    expect(k2.entries.map((e) => [e.measured?.ms, e.measured?.marks.map(markAt)])).toEqual([
      [1_195_000, [at(17 * 60)]],
    ]);
    expect(k2.evidence.apps).toEqual([
      {
        app: "Revit",
        ms: 2 * 1_195_000,
        held: 1_195_000,
        drafted: 33 * 36_000,
        review: false,
      },
    ]);
  }),
);

effectTest("an interval that runs on after a send yields only its new part (review-2 S1)", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at(30));
    const t = yield* open();
    const sample = record(t.history);
    sample(0, 30, "foreground");
    const first = yield* rebuild(t, day, zone);
    const sent = (yield* holdAll(t, day, zone)).entries[0];
    expect(first.entries[0].measured!.ms).toBe(sent.measured!.ms);
    // The same Tray session carries on: one interval, extended.
    sample(30, 60, "foreground");
    yield* TestClock.setTime(at(60));
    const next = yield* rebuild(t, day, zone);
    const fresh = next.entries[1].measured!;
    const horizon = sent.measured!.spans.at(-1)![1];
    expect(fresh.spans[0][0]).toBe(horizon);
    expect(sent.measured!.ms + fresh.ms).toBe(
      next.evidence.apps.find((x) => x.app === "Revit")!.ms,
    );
    expect(fresh.ms).toBe(30 * 60_000);
    // A sent record that no longer decodes makes overlap unknowable: nothing is drafted for it.
    const { kv } = peDbSchema;
    yield* t.authority.tx("test.unreadable", (tx) =>
      tx
        .insert(kv)
        .values({
          ns: timeNamespaces.delivery,
          key: "pe:time:unreadable",
          value: JSON.stringify({ day: "2027-03-16", entry: newTimeEntryKey(), state: "proposed" }),
        })
        .run(),
    );
    sample(60, 70, "foreground");
    yield* TestClock.setTime(at(70));
    const blind = yield* rebuild(t, day, zone);
    expect(blind.entries.map((e) => e.key)).toEqual([sent.key]);
    expect(blind.evidence.apps.map((x) => [x.app, x.review, x.drafted])).toEqual([
      ["Revit", true, 0],
    ]);
  }),
);

effectTest("caps evict the oldest drafts and an undecodable row stays unread", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2027, 3, 1));
    const { authority, desk } = yield* open();
    const { kv } = peDbSchema;
    const template = (d: string) => ({
      day: d,
      zone,
      revision: 1,
      digest: "a".repeat(64),
      createdAt: 1,
      updatedAt: 1,
      evidence: {
        fromMs: window.fromMs,
        toMs: window.toMs,
        asOfMs: window.toMs,
        trayCutoffMs: window.toMs,
        version: "b".repeat(64),
        truncated: false,
        foregroundMs: 0,
        excludedMs: 0,
        unknownMs: 0,
        conflictMs: 0,
        syncs: 0,
        activity: "retained-only" as const,
        hostFacts: "retained-only" as const,
        apps: [],
        otherAppsMs: 0,
      },
      entries: [],
      contextIds: [],
      initial: [],
      assist: null,
    });
    const days = Array.from({ length: 70 }, (_, i) =>
      new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10),
    );
    yield* authority.tx("test.fill", (tx) => {
      for (const d of days) writeDraft(tx, template(d));
    });
    const kept = yield* authority.read((db) =>
      db.select({ key: kv.key }).from(kv).where(eqNs(timeNamespaces.draft)).all(),
    );
    expect(kept.map((row) => row.key)).toEqual(days.slice(6));
    // R2-L5: drafting an older day keeps its own draft; the oldest other day goes instead.
    const older = (yield* desk.draft(people.browser, { day: days[0], zone })).draft;
    expect(older?.day).toBe(days[0]);
    expect((yield* desk.day(people.browser, { day: days[0], zone })).draft?.day).toBe(days[0]);
    const after = yield* authority.read((db) =>
      db.select({ key: kv.key }).from(kv).where(eqNs(timeNamespaces.draft)).all(),
    );
    expect(after.map((row) => row.key)).toEqual([days[0], ...days.slice(7)]);
    // Refusals are trimmed only past their cap, oldest first; below it nothing goes.
    const refusal = (n: number) => ({
      key: `pe:time:${days[0]}:e000000000000000${n % 10}#${n}@x`,
      day: days[0],
      entry: "e000000000000000" + (n % 10),
      attempt: n,
      args: { day: days[0], hours: 1, activity: "pm", line: "l" },
      measured: null,
      acceptanceId: randomUUID(),
      person: "p",
      label: "P",
      week: "2027-W01",
      state: "refused",
      proposalId: null,
      reservedAt: n,
      finishedAt: n,
    });
    const count = () =>
      authority.read(
        (db) =>
          db.select({ key: kv.key }).from(kv).where(eqNs(timeNamespaces.delivery)).all().length,
      );
    yield* authority.tx("test.refusals", (tx) => {
      for (let n = 1; n <= 2049; n++)
        tx.insert(kv)
          .values({
            ns: timeNamespaces.delivery,
            key: refusal(n).key,
            value: JSON.stringify(refusal(n)),
          })
          .run();
      trimRefusals(tx);
    });
    expect(yield* count()).toBe(2049);
    yield* authority.tx("test.refusals-over", (tx) => {
      for (let n = 2050; n <= 4100; n++)
        tx.insert(kv)
          .values({
            ns: timeNamespaces.delivery,
            key: refusal(n).key,
            value: JSON.stringify(refusal(n)),
          })
          .run();
      trimRefusals(tx);
    });
    expect(yield* count()).toBe(4096);
    expect(yield* authority.read((db) => readDelivery(db, refusal(4).key)?.state ?? "gone")).toBe(
      "gone",
    );
    expect(yield* authority.read((db) => readDelivery(db, refusal(5).key)?.state)).toBe("refused");
    yield* authority.tx("test.corrupt", (tx) =>
      tx.update(kv).set({ value: "{not json" }).where(eqKey(timeNamespaces.draft, days[69])).run(),
    );
    const state: TimeDayState = yield* desk.day(people.browser, { day: days[69], zone });
    expect(state.draft).toBeNull();
    expect((yield* desk.day(people.browser, { day: days[68], zone })).draft?.day).toBe(days[68]);
  }),
);

import { and, eq } from "drizzle-orm";
const eqNs = (ns: string) => eq(peDbSchema.kv.ns, ns);
const eqKey = (ns: string, key: string) => and(eqNs(ns), eq(peDbSchema.kv.key, key));
