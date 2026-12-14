/**
 * Work row integrity through the real journal on `:memory:` pe.db (the desktop DDL and triggers):
 * revisions never repeat at a key (P-113), Save As moves all or nothing (P-115), and only a
 * verified cell can retire (P-116). Every command is
 * a real journal command whose steps cross the in-memory Revit wire (`journal-harness.ts`).
 */
import { sql } from "drizzle-orm";
import { Context, Deferred, Effect } from "effect";
import { describe, expect } from "vite-plus/test";
import type { DocumentKey, WorkKey } from "@pe/host-contracts/agent";
import { AuthorityDb, defineWorkWrite, valueHashOf } from "../src/index.ts";
import { valueAt } from "../src/journal/json.ts";
import {
  ActionJournal,
  Refused,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  type ConfirmationToken,
} from "../src/services.ts";
import { effectTest } from "./effect-test.ts";
import { as, asWrite, bootHost, DOC, fence, human, SESSION, type Host } from "./journal-harness.ts";

const OTHER = "doc:rvt-2" as DocumentKey;
const THIRD = "doc:rvt-3" as DocumentKey;
const families = (target: DocumentKey): WorkKey => ({
  binding: "document",
  route: "families",
  target,
});
const rooms = (target: DocumentKey): WorkKey => ({ binding: "document", route: "rooms", target });
const address = (key: WorkKey) =>
  key.binding === "document" ? `${key.route}/document:${key.target}` : "";

/** Each named family receives a token, confirmed only by its own successful receipt. */
const familiesApply = defineWorkWrite<
  { readonly rid: string; readonly families: readonly string[] },
  { readonly rid: string; readonly tokens: ReadonlyArray<ConfirmationToken> }
>(
  { key: "families.apply" },
  {
    bind: (input, { mintConfirmation }) =>
      Effect.gen(function* () {
        const work = families(DOC);
        const { doc, revision } = yield* (yield* WorkRead).get(work);
        const tokens = input.families.map((name) => {
          const path = ["cells", name];
          return mintConfirmation({
            work,
            consumedAt: revision,
            path,
            valueHash: valueHashOf(valueAt(doc, path)),
            stepId: input.rid,
          });
        });
        return {
          prepared: { rid: input.rid, tokens },
          claims: [],
          consumes: [],
          footprint: [],
          target: { kind: "document", key: DOC, fence },
        };
      }),
    run: (prepared, step) =>
      Effect.gen(function* () {
        const sent = yield* step.native({
          key: "families.apply",
          sessionId: SESSION,
          body: {},
          target: { key: DOC, fence },
          requestId: prepared.rid,
        });
        if (sent.outcome.kind === "unknown") return {};
        if (sent.outcome.kind !== "succeeded")
          return yield* Effect.fail(
            new Refused({ problem: "test.failed", message: "The op failed", status: 422 }),
          );
        const receipts = (
          sent.outcome.result as { receipts?: { familyName: string; success: boolean }[] } | null
        )?.receipts;
        const ok = new Set((receipts ?? []).filter((r) => r.success).map((r) => r.familyName));
        return {
          result: sent.outcome.result,
          confirmedTokens: prepared.tokens
            .filter((token) => ok.has(String(token.path[1])))
            .map((token) => ({ token, evidence: { kind: "op-attempt", stepId: sent.stepId } })),
        };
      }),
  },
);
const succeeded = (...names: string[]) => ({
  verdict: "ok" as const,
  result: { receipts: names.map((familyName) => ({ familyName, success: true })) },
});

/** The whole write confirms both cells when its exact attempt succeeds. */
const wholeApply = defineWorkWrite<
  { readonly rid: string },
  { readonly rid: string; readonly tokens: ReadonlyArray<ConfirmationToken> }
>(
  { key: "families.apply-planned" },
  {
    bind: (input, { mintConfirmation }) =>
      Effect.gen(function* () {
        const work = families(DOC);
        const { doc, revision } = yield* (yield* WorkRead).get(work);
        const tokens = ["a", "b"].map((name) => {
          const path = ["cells", name];
          return mintConfirmation({
            work,
            consumedAt: revision,
            path,
            valueHash: valueHashOf(valueAt(doc, path)),
            stepId: input.rid,
          });
        });
        return {
          prepared: { rid: input.rid, tokens },
          claims: [],
          consumes: [],
          footprint: [],
          target: { kind: "document", key: DOC, fence },
        };
      }),
    run: (prepared, step) =>
      Effect.gen(function* () {
        const sent = yield* step.native({
          key: "families.apply.op",
          sessionId: SESSION,
          body: {},
          target: { key: DOC, fence },
          requestId: prepared.rid,
        });
        // An uncertain answer is the journal's to settle; a failed one fails the run.
        if (sent.outcome.kind === "unknown") return {};
        if (sent.outcome.kind !== "succeeded")
          return yield* Effect.fail(
            new Refused({ problem: "test.failed", message: "The op failed", status: 422 }),
          );
        return {
          result: sent.outcome.result,
          confirmedTokens: prepared.tokens.map((token) => ({
            token,
            evidence: { kind: "op-attempt", stepId: sent.stepId },
          })),
        };
      }),
  },
);

const me = (host: Host) => asWrite(host, human);
const put = (host: Host, key: WorkKey, doc: unknown) =>
  Effect.gen(function* () {
    const { revision } = yield* read(host, key);
    return yield* me(host)((by) =>
      Context.get(host.ctx, WorkWrite).put(key, { doc, expectedRevision: revision }, by),
    );
  });
const patch = (host: Host, key: WorkKey, path: string[], value: unknown) =>
  Effect.gen(function* () {
    const { revision } = yield* read(host, key);
    return yield* me(host)((by) =>
      Context.get(host.ctx, WorkWrite).put(
        key,
        {
          patches: [{ path, value }],
          expectedRevision: revision,
          press: `press-${path.join(".")}`,
        },
        by,
      ),
    );
  });
const read = (host: Host, key: WorkKey) =>
  as(host, human)(Context.get(host.ctx, WorkRead).get(key));
const history = (host: Host, key: WorkKey) =>
  as(host, human)(Context.get(host.ctx, WorkRead).history(key));
const move = (host: Host, lineage: string, moves: { from: WorkKey; to: WorkKey; at: number }[]) =>
  Context.get(host.ctx, WorkWrite).move({
    lineages: [lineage],
    moves: moves.map(({ from, to, at }) => ({
      route: from.route,
      fromAddress: address(from),
      toAddress: address(to),
      expectedRevision: at,
    })),
  });
/** Every `subject` + `work_edit` row, as text: equal digests mean nothing moved. */
const digest = (host: Host) =>
  Context.get(host.ctx, AuthorityDb)
    .read((db) =>
      JSON.stringify([
        db.all(sql`SELECT kind, scope_key, revision, doc_json FROM subject ORDER BY id`),
        db.all(sql`SELECT subject_id, ord, revision, base, record_json FROM work_edit ORDER BY id`),
        db.all(sql`SELECT lineage_id FROM document_lineage ORDER BY lineage_id`),
      ]),
    )
    .pipe(Effect.orDie);
/** No edit of this Work was stamped consumed, and none retired a cell. */
const untouchedByRetirement = (host: Host, key: WorkKey) =>
  Effect.gen(function* () {
    const edits = yield* history(host, key);
    expect(edits.filter((edit) => edit.record.consumedBy !== undefined)).toEqual([]);
    expect(edits.filter((edit) => edit.record.kind === "retire")).toEqual([]);
  });

describe("Work row integrity through the real journal", () => {
  effectTest(
    "P-113: a retirement bound before Save As vacated the key never consumes the Work staged there after",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("aba-save-as");
        const journal = Context.get(host.ctx, ActionJournal);
        yield* put(host, families(DOC), { cells: { a: "OLD-A" } });
        const staged = yield* patch(host, families(DOC), ["cells", "b"], "OLD-B");
        expect(staged.revision).toBe(2);
        // A Revit apply binds its retirement at revision 2 and is held on the wire.
        const held = yield* host.controls.revit.holdOp("aba-1-step");
        yield* me(host)((by) =>
          journal.execute(familiesApply, { rid: "aba-1-step", families: ["a", "b"] }, by, {
            id: "aba-1",
            wait: false,
          }),
        );
        yield* Deferred.await(held.started);
        // Save As vacates the key. Restaging the same value for b must still create a new edit.
        expect(
          yield* move(host, "lin-aba", [{ from: families(DOC), to: families(OTHER), at: 2 }]),
        ).toBe(true);
        expect(yield* read(host, families(DOC))).toEqual({ doc: null, revision: 0 });
        const fresh = yield* put(host, families(DOC), { cells: { a: "NEW-STAGED", b: "OLD-B" } });
        // Revisions never repeat at a key: the vacated key held 3, so the new Work starts at 4.
        expect(fresh.revision).toBe(4);
        yield* held.release(succeeded("a", "b"));
        expect((yield* journal.wait("aba-1")).state).toBe("succeeded");

        expect(yield* read(host, families(DOC))).toEqual({
          doc: { cells: { a: "NEW-STAGED", b: "OLD-B" } },
          revision: 4,
        });
        yield* untouchedByRetirement(host, families(DOC));
        // The moved Work is another key: the tokens were minted for the original key.
        expect((yield* read(host, families(OTHER))).doc).toEqual({
          cells: { a: "OLD-A", b: "OLD-B" },
        });
        yield* untouchedByRetirement(host, families(OTHER));
      }),
  );

  effectTest(
    "P-113: a schema-stamp change continues the key's revisions, so a held retirement consumes nothing new",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("aba-stamp");
        const journal = Context.get(host.ctx, ActionJournal);
        yield* put(host, families(DOC), { cells: { a: "OLD-A" } });
        yield* patch(host, families(DOC), ["cells", "b"], "OLD-B");
        const held = yield* host.controls.revit.holdOp("aba-2-step");
        yield* me(host)((by) =>
          journal.execute(familiesApply, { rid: "aba-2-step", families: ["a", "b"] }, by, {
            id: "aba-2",
            wait: false,
          }),
        );
        yield* Deferred.await(held.started);
        // A new build declares the route's schema 2: the stored Work reads absent, not renumbered.
        Context.get(host.ctx, WorkRoutes).register("families", {
          schemaVersion: 2,
          check: () => null,
        });
        expect(yield* read(host, families(DOC))).toEqual({ doc: null, revision: 0 });
        const fresh = yield* put(host, families(DOC), { cells: { a: "NEW-STAGED" } });
        expect(fresh.revision).toBe(3);
        yield* held.release(succeeded("a", "b"));
        expect((yield* journal.wait("aba-2")).state).toBe("succeeded");

        expect((yield* read(host, families(DOC))).doc).toEqual({ cells: { a: "NEW-STAGED" } });
        const edits = yield* history(host, families(DOC));
        expect(edits.map((edit) => [edit.revision, edit.base, edit.record.kind])).toEqual([
          [3, 2, "apply"],
        ]);
        yield* untouchedByRetirement(host, families(DOC));
      }),
  );

  effectTest(
    "P-115: Save As rekeys every route's Work with its edits, leaves each source vacant, and numbers on above a vacant destination",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("save-as");
        const workRead = Context.get(host.ctx, WorkRead);
        yield* put(host, families(DOC), { cells: { a: 1 } });
        yield* patch(host, families(DOC), ["cells", "b"], 2);
        yield* put(host, rooms(DOC), { rooms: ["r1"] });
        const before = yield* history(host, families(DOC));
        expect(
          yield* move(host, "lin-1", [
            { from: families(DOC), to: families(OTHER), at: 2 },
            { from: rooms(DOC), to: rooms(OTHER), at: 1 },
          ]),
        ).toBe(true);
        expect(yield* read(host, families(OTHER))).toEqual({
          doc: { cells: { a: 1, b: 2 } },
          revision: 2,
        });
        expect(yield* history(host, families(OTHER))).toEqual(before);
        expect((yield* read(host, rooms(OTHER))).doc).toEqual({ rooms: ["r1"] });
        for (const vacated of [families(DOC), rooms(DOC)]) {
          expect(yield* read(host, vacated)).toEqual({ doc: null, revision: 0 });
          expect(yield* history(host, vacated)).toEqual([]);
        }
        expect(yield* workRead.landedMoves).toEqual(["lin-1"]);
        const census = yield* workRead.list;
        expect(census.records.map((record) => record.address).sort()).toEqual([
          address(families(OTHER)),
          address(rooms(OTHER)),
        ]);

        // A Work moved onto a vacant key numbers on above that key's floor (3 here), edits and all.
        yield* put(host, families(THIRD), { cells: { z: 0 } });
        const undone = yield* me(host)((by) =>
          Context.get(host.ctx, WorkWrite).undo(families(OTHER), by, { expectedRevision: 2 }),
        );
        expect(undone.revision).toBe(3);
        expect(
          yield* move(host, "lin-2", [{ from: families(OTHER), to: families(DOC), at: 3 }]),
        ).toBe(true);
        expect(yield* read(host, families(DOC))).toEqual({
          doc: { cells: { a: 1 } },
          revision: 6,
        });
        const lifted = yield* history(host, families(DOC));
        expect(lifted.map((edit) => [edit.revision, edit.base, edit.record.kind])).toEqual([
          [4, 3, "apply"],
          [5, 4, "apply"],
          [6, 5, "restore"],
        ]);
        expect(lifted[2]!.record.restores).toBe(5);
        expect(lifted[1]!.record.undone).toBe(true);
        // The vacated source numbers on as well.
        expect((yield* put(host, families(OTHER), { cells: { c: 3 } })).revision).toBe(5);
      }),
  );

  effectTest(
    "P-115: an occupied destination, a moved source, or a failure mid-move moves nothing at all",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("save-as-refused");
        yield* put(host, families(DOC), { cells: { a: 1 } });
        yield* put(host, rooms(DOC), { rooms: ["r1"] });
        const both = (lineage: string, roomsAt = 1) =>
          move(host, lineage, [
            { from: families(DOC), to: families(OTHER), at: 1 },
            { from: rooms(DOC), to: rooms(OTHER), at: roomsAt },
          ]);

        // 1. The second route's destination holds live Work: the first route does not move either.
        yield* put(host, rooms(OTHER), { rooms: ["already here"] });
        let before = yield* digest(host);
        expect(yield* both("lin-occupied")).toBe(false);
        expect(yield* digest(host)).toBe(before);
        expect(yield* Context.get(host.ctx, WorkRead).landedMoves).toEqual([]);
        const db = Context.get(host.ctx, AuthorityDb);
        yield* db
          .tx("test.clear-destination", (tx) =>
            tx.all(sql`DELETE FROM subject WHERE scope_key = ${address(rooms(OTHER))}`),
          )
          .pipe(Effect.orDie);

        // 2. The second source moved since the compare (revision 1, not 2): nothing moves.
        before = yield* digest(host);
        expect(yield* both("lin-stale", 2)).toBe(false);
        expect(yield* digest(host)).toBe(before);

        // 3. A failure after the first route moved rolls the whole Save As back.
        yield* db
          .tx("test.arm", (tx) =>
            tx.all(sql`CREATE TRIGGER fail_second_move BEFORE UPDATE OF scope_key ON subject
              WHEN NEW.kind = 'rooms'
              BEGIN SELECT RAISE(ABORT, 'injected mid-move failure'); END`),
          )
          .pipe(Effect.orDie);
        before = yield* digest(host);
        const failed = yield* both("lin-fail").pipe(Effect.flip);
        // The trigger's abort surfaces as the transaction's storage refusal.
        expect(failed.message).toContain("work.save-as failed");
        expect(yield* digest(host)).toBe(before);
        expect((yield* read(host, families(DOC))).doc).toEqual({ cells: { a: 1 } });
        expect(yield* read(host, families(OTHER))).toEqual({ doc: null, revision: 0 });
      }),
  );

  effectTest(
    "P-116: a confirmed-retirement command consumes nothing when the command fails or its fate is unknown",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("declared-outcomes");
        const journal = Context.get(host.ctx, ActionJournal);
        yield* put(host, families(DOC), { cells: { a: 1, b: 2 } });
        const seeded = yield* digest(host);

        const held = yield* host.controls.revit.holdOp("dec-failed-step");
        yield* me(host)((by) =>
          journal.execute(familiesApply, { rid: "dec-failed-step", families: ["a", "b"] }, by, {
            id: "dec-failed",
            wait: false,
          }),
        );
        yield* Deferred.await(held.started);
        // Revit answers failed, yet names both families as applied: only the verdict counts.
        yield* held.release({ ...succeeded("a", "b"), verdict: "failed" });
        expect(yield* journal.wait("dec-failed")).toMatchObject({
          state: "failed",
          retirements: [],
        });
        expect(yield* digest(host)).toBe(seeded);
        yield* untouchedByRetirement(host, families(DOC));

        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        yield* me(host)((by) =>
          journal.execute(familiesApply, { rid: "dec-unknown-step", families: ["a", "b"] }, by, {
            id: "dec-unknown",
            wait: false,
          }),
        );
        expect(yield* journal.wait("dec-unknown")).toMatchObject({
          state: "unknown",
          retirements: "undecided",
        });
        expect(yield* digest(host)).toBe(seeded);
        yield* untouchedByRetirement(host, families(DOC));
      }),
  );

  effectTest(
    "P-116: a whole-write command retires nothing when its attempt fails or its fate is unknown",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("execute-outcomes");
        const journal = Context.get(host.ctx, ActionJournal);
        yield* put(host, families(DOC), { cells: { a: 1, b: 2 } });
        const seeded = yield* digest(host);
        const execute = (rid: string) =>
          me(host)((by) => journal.execute(wholeApply, { rid }, by, { id: rid, wait: false }));

        yield* execute("exe-failed");
        const failHold = yield* host.controls.revit.holdOp("exe-failed");
        yield* Deferred.await(failHold.started);
        yield* failHold.release({ verdict: "failed" });
        expect(yield* journal.wait("exe-failed")).toMatchObject({
          state: "failed",
          retirements: [],
        });
        expect(yield* digest(host)).toBe(seeded);
        yield* untouchedByRetirement(host, families(DOC));

        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        yield* execute("exe-unknown");
        expect(yield* journal.wait("exe-unknown")).toMatchObject({
          state: "unknown",
          retirements: "undecided",
        });
        expect(yield* digest(host)).toBe(seeded);
        yield* untouchedByRetirement(host, families(DOC));

        // The same command, succeeding, does retire: the two refusals above are the outcome's.
        yield* execute("exe-ok");
        expect((yield* journal.wait("exe-ok")).state).toBe("succeeded");
        expect((yield* read(host, families(DOC))).doc).toEqual({ cells: {} });
      }),
  );
});
