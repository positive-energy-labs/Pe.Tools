import {
  activityMarkId,
  shellActivity,
  timeDayStateSchema,
  timeLogEntrySchema,
  type TimeDayState,
} from "@pe/host-contracts/agent";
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
import {
  compactActivity,
  localDayWindow,
  localDraftEntries,
  type ActivityAnswer,
} from "../src/time/compact.ts";
import { timeDesk } from "../src/time/desk.ts";
import { readAcceptance, recordDelivery, timeNamespaces, writeDraft } from "../src/time/store.ts";
import { effectTest } from "./effect-test.ts";

const day = "2027-03-15";
const zone = "UTC";
const window = localDayWindow(day, zone);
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

test("a local day is its own calendar day, so a DST day is 23 hours", () => {
  const spring = localDayWindow("2027-03-14", "America/New_York");
  expect(spring.toMs - spring.fromMs).toBe(23 * 3_600_000);
  expect(new Date(spring.fromMs).toISOString()).toBe("2027-03-14T05:00:00.000Z");
  const fall = localDayWindow("2027-11-07", "America/New_York");
  expect(fall.toMs - fall.fromMs).toBe(25 * 3_600_000);
  expect(window.toMs - window.fromMs).toBe(86_400_000);
});

test("compaction keeps only additive attention, merges neighbours and refuses past its cap", () => {
  const base = { fromMs: 0, toMs: 100_000, asOfMs: 100_000, version: "a".repeat(64) };
  const coverage = {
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
  if (compact === "too-much-activity") throw Error("cap");
  expect(compact.intervals.map((i) => [i.kind, i.app ?? null, i.through - i.at])).toEqual([
    ["foreground", "Revit", 20_000],
    ["unknown", null, 10_000],
    ["idle", null, 10_000],
    ["foreground", "Mail", 20_000],
    ["conflict", null, 10_000],
    ["foreground", "Revit", 30_000],
  ]);
  const entries = localDraftEntries(compact);
  expect(entries.map((e) => [e.measured?.app, e.measured?.ms, e.hours, e.activity])).toEqual([
    ["Revit", 50_000, 0.01, null],
    ["Mail", 20_000, 0.01, null],
  ]);
  expect(entries[0].basis).toEqual(["attention:0", "attention:70000"]);
  const dense: ActivityAnswer = {
    ...answer,
    rows: Array.from({ length: 2000 }, (_, i) => ({
      source: "attention" as const,
      at: i * 10,
      through: i * 10 + 10,
      event: i % 2 ? fg("Revit") : { kind: "unknown" as const },
    })),
  };
  expect(compactActivity(dense)).toBe("too-much-activity");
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
  const reader = activityReader(authority, facts);
  return { db, file, authority, reader, desk: timeDesk({ authority, readActivity: reader }) };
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
      const { db, file, authority, reader, desk } = yield* open();
      const sample = record(new ActivityHistory(db));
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
        expect(entry.hours).toBe(Math.round(entry.measured!.ms / 36_000) / 100);
        expect(entry.activity).toBeNull();
        const marks = new Set(rows.map(activityMarkId));
        expect(entry.basis.every((mark) => marks.has(mark))).toBe(true);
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

      // Incomplete entries cannot be accepted; the person supplies activity and line.
      expect(yield* failure(desk.accept(people.browser, { day, digest: draft.digest }))).toEqual([
        422,
        "time.entry-incomplete",
      ]);
      const [revit, mail] = draft.entries;
      const edits = {
        day,
        baseDigest: draft.digest,
        contextIds: [contextId],
        entries: [
          {
            ...revit,
            activity: "m-design" as const,
            line: "line-7",
            detail: "Ductwork layout",
            basis: [...revit.basis, contextId],
          },
          { ...mail, activity: "coordination" as const, hours: 0.25 },
          {
            key: "eperson1",
            hours: 0.5,
            activity: "pm" as const,
            line: null,
            category: null,
            detail: "Call",
            unbilledReason: null,
            basis: [contextId],
          },
        ].map(({ measured: _m, ...entry }: { measured?: unknown } & typeof revit) => entry),
      };
      const forged = { ...edits, entries: [{ ...edits.entries[0], basis: ["tray:99999"] }] };
      expect(yield* failure(desk.save(people.browser, forged))).toEqual([
        422,
        "time.basis-unknown",
      ]);
      expect(
        yield* failure(desk.save(people.browser, { ...edits, contextIds: [randomUUID()] })),
      ).toEqual([422, "time.context-unknown"]);
      expect(yield* failure(desk.save(people.terminal, edits))).toEqual([403, "time.browser-only"]);
      const saved = (yield* desk.save(people.browser, edits)).draft!;
      expect(saved.revision).toBe(2);
      expect(saved.entries[2].measured).toBeNull();
      expect(saved.entries[0].measured).toEqual(revit.measured);
      // A second tab still holding the first revision cannot save or accept over the edit.
      expect(yield* failure(desk.save(people.browser, edits))).toEqual([409, "time.draft-changed"]);
      expect(yield* failure(desk.accept(people.browser, { day, digest: draft.digest }))).toEqual([
        409,
        "time.draft-changed",
      ]);
      expect(
        yield* failure(desk.accept(people.browser, { day: "2027-03-16", digest: saved.digest })),
      ).toEqual([409, "time.draft-changed"]);
      for (const who of [people.terminal, people.pea, people.forwarded, people.client])
        expect(yield* failure(desk.accept(who, { day, digest: saved.digest }))).toEqual([
          403,
          "time.browser-only",
        ]);

      const { acceptance, state } = yield* desk.accept(people.browser, {
        day,
        digest: saved.digest,
      });
      expect(state.acceptance?.acceptanceId).toBe(acceptance.acceptanceId);
      expect(acceptance.payload).toEqual([
        {
          day,
          hours: revit.hours,
          activity: "m-design",
          line: "line-7",
          detail: "Ductwork layout",
        },
        { day, hours: 0.25, activity: "coordination" },
        { day, hours: 0.5, activity: "pm", detail: "Call" },
      ]);
      for (const entry of acceptance.payload) timeLogEntrySchema.parse(entry);
      expect(acceptance.corrections).toEqual({ added: 1, removed: 0, changed: 2 });
      expect(acceptance.replaces).toBeNull();
      // Accepting the same revision again is the same acceptance.
      const again = yield* desk.accept(people.browser, { day, digest: saved.digest });
      expect(again.acceptance.acceptanceId).toBe(acceptance.acceptanceId);

      // Delivery seam: exact bytes by id, refused on any other digest.
      const delivered = yield* authority.tx("test.delivery", (tx) => [
        recordDelivery(tx, acceptance.acceptanceId, "f".repeat(64), { at: 1, refs: [] }),
        recordDelivery(tx, randomUUID(), acceptance.payloadDigest, { at: 1, refs: [] }),
        recordDelivery(tx, acceptance.acceptanceId, acceptance.payloadDigest, {
          at: 2,
          refs: ["entry-1"],
        }),
      ]);
      expect(delivered).toEqual(["digest-mismatch", "missing", "recorded"]);
      const read = yield* authority.read((db) => readAcceptance(db, acceptance.acceptanceId));
      expect(read?.delivery).toEqual({ at: 2, refs: ["entry-1"] });
      expect(read?.payload).toEqual(acceptance.payload);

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

effectTest("caps evict the oldest drafts and an undecodable row stays unread", () =>
  Effect.gen(function* () {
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
        ...window,
        asOfMs: window.toMs,
        version: "b".repeat(64),
        truncated: false,
        foregroundMs: 0,
        excludedMs: 0,
        unknownMs: 0,
        conflictMs: 0,
        syncs: 0,
        activity: "retained-only" as const,
        hostFacts: "retained-only" as const,
      },
      entries: [],
      contextIds: [],
      initial: [],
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
