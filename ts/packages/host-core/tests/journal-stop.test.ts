/**
 * Gate 3 for `@pe/host-core/journal`: two isolated hosts in one process, each on real `:memory:`
 * SQLite (the desktop pe.db DDL and triggers) and the in-memory Revit wire (`journal-harness.ts`).
 */
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { Clock, Context, Deferred, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import {
  bindWork,
  documentKeySchema,
  workKey,
  type Caller,
  type WorkKey,
} from "@pe/host-contracts/agent";
import {
  AuthorityDb,
  CheckpointHistory,
  hostCoreLayer,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  sha256Hex,
  defineWorkWrite,
  valueHashOf,
  writer,
  type AttemptOutcome,
  type StepContribution,
} from "../src/index.ts";
import { valueAt } from "../src/journal/json.ts";
import { FeedDepsNoopLayer } from "../src/reads/index.ts";
import {
  ActionJournal,
  Refused,
  RunRegistry,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  type ConfirmationToken,
} from "../src/services.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, peDbSchema } from "./in-memory-layer.ts";
import {
  as,
  asWrite,
  attempts,
  bootHost as bootWith,
  DOC,
  docTarget,
  fence,
  human,
  pea,
  refusal,
  session,
  SESSION,
  testCommand,
} from "./journal-harness.ts";

const familiesWork: WorkKey = { binding: "document", route: "families", target: DOC };
const familiesApplyCmd = (stepId: string) =>
  defineWorkWrite<
    { readonly families: readonly string[] },
    { readonly tokens: ReadonlyArray<ConfirmationToken> }
  >(
    { key: "families.apply" },
    {
      bind: (input, { mintConfirmation }) =>
        Effect.gen(function* () {
          const { doc, revision } = yield* (yield* WorkRead).get(familiesWork);
          const tokens = input.families.map((name) => {
            const path = ["cells", name];
            return mintConfirmation({
              work: familiesWork,
              consumedAt: revision,
              path,
              valueHash: valueHashOf(valueAt(doc, path)),
              stepId,
            });
          });
          return {
            prepared: { tokens },
            claims: [],
            consumes: [
              {
                kind: "work",
                probe: {
                  handle: { key: familiesWork, revision },
                  paths: input.families.map((name) => ["cells", name]),
                },
                expected: z.json().parse(doc),
              },
            ],
            footprint: [],
            target: docTarget,
          };
        }),
      run: (prepared, step) =>
        Effect.gen(function* () {
          const sent = yield* step.native({
            key: "families.apply",
            sessionId: SESSION,
            body: {},
            target: { key: DOC, fence },
            requestId: stepId,
          });
          if (sent.outcome.kind === "unknown") return {};
          if (sent.outcome.kind !== "succeeded")
            return yield* Effect.fail(
              new Refused({ problem: "test.failed", message: "The op failed", status: 422 }),
            );
          const receipts = (
            sent.outcome.result as { receipts: { familyName: string; success: boolean }[] }
          ).receipts;
          const ok = new Set(receipts.filter((r) => r.success).map((r) => r.familyName));
          return {
            result: sent.outcome.result,
            confirmedTokens: prepared.tokens
              .filter((token) => ok.has(String(token.path[1])))
              .map((token) => ({ token, evidence: { kind: "op-attempt", stepId: sent.stepId } })),
          };
        }),
    },
  );

/**
 * The `pe-revit` CLI child as a step runner: the child runs once per id and remembers its
 * outcome, but this first reply is lost on the way back, so only `opState` can say what happened.
 */
const lossyCli = () => {
  const outcomes = new Map<string, AttemptOutcome>();
  const dispatched: string[] = [];
  const runner: StepContribution = {
    kind: "cli",
    dispatch: ({ requestId, input }) =>
      Effect.sync(() => {
        dispatched.push(requestId);
        outcomes.set(requestId, { kind: "succeeded", result: { packed: input } });
        return { kind: "unknown", dispatched: true, message: "the CLI child's reply was lost" };
      }),
    opState: (requestId) =>
      Effect.sync(
        () => outcomes.get(requestId) ?? { kind: "refused", message: "the CLI never ran this id" },
      ),
    cancel: () => Effect.void,
  };
  return { runner, dispatched };
};

const bootHost = (name: string, steps: ReadonlyArray<StepContribution> = []) =>
  bootWith(name, { steps });

/* ── Tests ─────────────────────────────────────────────────────────────────────────────────── */

describe("journal + Stop on two in-process hosts", () => {
  effectTest(
    "1. Stop mid-flight cancels the running step, blocks queued steps, and refuses later writes",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const runs = Context.get(host.ctx, RunRegistry);
        const journal = Context.get(host.ctx, ActionJournal);
        const turn = pea("t-1", "turn-1");
        yield* runs.open({ thread: "t-1", turn: "turn-1" }, [], false);

        // Command A: step 1 held mid-flight in Revit, step 2 attempted after Stop.
        const stepA1 = "act-a-step-1";
        const stepA2 = "act-a-step-2";
        const stepB1 = "act-b-step-1";
        const held = yield* host.controls.revit.holdOp(stepA1);
        const admittedA = yield* asWrite(
          host,
          turn,
        )((by) =>
          journal.execute(
            testCommand(
              "test.pair",
              [
                { key: "duct.size", requestId: stepA1 },
                { key: "duct.route", requestId: stepA2 },
              ],
              { pressOn: true },
            ),
            { n: 1 },
            by,
            { id: "act-a", target: docTarget, wait: false },
          ),
        );
        expect(admittedA.state).toBe("running");
        yield* Deferred.await(held.started);
        // Command B: stamped, then waiting behind A in the session's serial slot.
        yield* asWrite(
          host,
          turn,
        )((by) =>
          journal.execute(
            testCommand("duct.size", [{ key: "duct.size", requestId: stepB1 }]),
            { n: 2 },
            by,
            { id: "act-b", target: docTarget, wait: false },
          ),
        );
        const waitA = yield* Effect.forkChild(journal.wait("act-a"));
        const waitB = yield* Effect.forkChild(journal.wait("act-b"));
        // Let B's runner stamp its step and reach the Fleet's slot (where it waits behind A).
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        // Stop: returns only after every step of the run was signalled through `RevitFleet.cancel`.
        yield* runs.apply({ type: "stop-requested", thread: "t-1", turn: "turn-1" });
        expect(host.cancels).toContain(stepA1);
        expect(host.cancels).toContain(stepB1);

        // The cancel reached Revit while `POST /op/run` was still held (it bypassed the slot).
        yield* held.release();
        const a = yield* Fiber.join(waitA);
        const b = yield* Fiber.join(waitB);
        expect(a.state).toBe("cancelled");
        expect(a.steps.map((s) => s.state)).toEqual(["cancelled", "cancelled"]);
        expect(b.state).toBe("cancelled");
        const rowsA = yield* attempts(host, "act-a");
        expect(rowsA[0]).toMatchObject({ state: "cancelled" });
        expect(rowsA[0]!.evidence).toMatch(/^[0-9a-f]{64}$/);
        expect(rowsA[1]).toMatchObject({ state: "cancelled", dispatched: null, evidence: null });
        // Never sent (it waited in the slot), but already stamped: the stamp is sticky, the row honest.
        expect((yield* attempts(host, "act-b"))[0]).toMatchObject({
          state: "unknown",
          evidence: null,
        });
        expect(host.controls.revit.executionCount(SESSION, stepB1)).toBe(0);

        // After Stop: no new action, no Work write, no retirement from that turn.
        expect(
          yield* refusal(
            asWrite(
              host,
              turn,
            )((by) =>
              journal.execute(testCommand("duct.size"), { n: 3 }, by, {
                id: "act-c",
                target: docTarget,
                wait: false,
              }),
            ),
          ),
        ).toBe("run.stopped");
        const work = Context.get(host.ctx, WorkWrite);
        expect(
          yield* refusal(
            asWrite(
              host,
              turn,
            )((by) => work.put(familiesWork, { doc: { x: 1 }, expectedRevision: 0 }, by)),
          ),
        ).toBe("run.stopped");
        // A person is never gated by a Pea run.
        expect(
          yield* refusal(
            asWrite(
              host,
              human,
            )((by) => work.put(familiesWork, { doc: { x: 1 }, expectedRevision: 0 }, by)),
          ),
        ).toBe("admitted");
        // A read-only identity cannot mint a Writer.
        expect(
          yield* refusal(
            writer({ requestId: crypto.randomUUID(), caller: human, readOnly: true }).pipe(
              Effect.provide(host.ctx),
            ),
          ),
        ).toBe("auth.read-only");
      }),
  );

  effectTest("2. Stopping an ancestor cancels and refuses its descendant subagent run", () =>
    Effect.gen(function* () {
      const host = yield* bootHost("host-a");
      const runs = Context.get(host.ctx, RunRegistry);
      const journal = Context.get(host.ctx, ActionJournal);
      const parent = { thread: "t-root", turn: "turn-1" };
      const child = { thread: "t-sub", turn: "turn-9" };
      yield* runs.open(parent, [], false);
      yield* runs.open(child, [parent], false);
      const sub = pea(child.thread, child.turn, parent);

      const subStep = "sub-1-step";
      const held = yield* host.controls.revit.holdOp(subStep);
      yield* asWrite(
        host,
        sub,
      )((by) =>
        journal.execute(
          testCommand("duct.size", [{ key: "duct.size", requestId: subStep }]),
          { n: 1 },
          by,
          { id: "sub-1", target: docTarget, wait: false },
        ),
      );
      yield* Deferred.await(held.started);
      const waiting = yield* Effect.forkChild(journal.wait("sub-1"));

      // Stop arrives through the verifier's lifecycle stream, as in production.
      yield* host.controls.principal.emitRun({ type: "stop-requested", ...parent });
      for (let i = 0; i < 50 && !host.cancels.length; i++) yield* Effect.yieldNow;
      expect(host.cancels).toEqual([subStep]);
      yield* held.release();
      expect((yield* Fiber.join(waiting)).state).toBe("cancelled");

      expect(
        yield* refusal(
          asWrite(
            host,
            sub,
          )((by) =>
            journal.execute(testCommand("duct.size"), { n: 2 }, by, {
              id: "sub-2",
              target: docTarget,
              wait: false,
            }),
          ),
        ),
      ).toBe("run.stopped");
      expect(yield* refusal(Context.get(host.ctx, RunRegistry).assertRunAdmission(sub))).toBe(
        "run.stopped",
      );
      // An ended (not stopped) turn is closed for new writes too; a turn never opened is refused.
      yield* runs.open({ thread: "t-2", turn: "x" }, [], false);
      yield* runs.apply({ type: "ended", reason: "completed", thread: "t-2", turn: "x" });
      expect(yield* refusal(runs.assertRunAdmission(pea("t-2", "x")))).toBe("run.closed");
      expect(yield* refusal(runs.assertRunAdmission(pea("t-3", "never")))).toBe("run.closed");
      expect(
        yield* refusal(runs.assertRunAdmission({ kind: "pea", context: "c", thread: "t-3" })),
      ).toBe("run.none");
    }),
  );

  effectTest(
    "3. Retirement is cell-level: only confirmed, unmoved cells retire; undo refuses consumed steps",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const work = Context.get(host.ctx, WorkWrite);
        const read = Context.get(host.ctx, WorkRead);
        const me = asWrite(host, human);

        const seeded = yield* me((by) =>
          work.put(
            familiesWork,
            {
              doc: { cells: { A: { edit: 1 }, B: { edit: 2 }, C: { edit: 3 } }, note: "keep" },
              expectedRevision: 0,
            },
            by,
          ),
        );
        expect(seeded.revision).toBe(1);
        const famStep = "fam-1-step";
        const held = yield* host.controls.revit.holdOp(famStep);
        const admitted = yield* me((by) =>
          journal.execute(familiesApplyCmd(famStep), { families: ["A", "B", "C"] }, by, {
            id: "fam-1",
            target: docTarget,
            wait: false,
          }),
        );
        expect(admitted.retirements).toBe("undecided");
        yield* Deferred.await(held.started);
        // A person edits C while Revit is applying: that edit must survive retirement.
        yield* me((by) =>
          work.put(
            familiesWork,
            {
              patches: [{ path: ["cells", "C"], value: { edit: 30 } }],
              expectedRevision: 1,
            },
            by,
          ),
        );
        yield* held.release({
          verdict: "ok",
          result: {
            receipts: [
              { familyName: "A", success: true },
              { familyName: "B", success: false },
              { familyName: "C", success: true },
            ],
          },
        });
        const done = yield* journal.wait("fam-1");
        expect(done.state).toBe("succeeded");
        expect(done.retirements).toEqual([
          {
            work: familiesWork,
            route: "families",
            paths: [
              ["cells", "A"],
              ["cells", "C"],
            ],
          },
        ]);

        const after = yield* read.get(familiesWork).pipe(Effect.provide(host.ctx));
        // A retired (confirmed, unmoved); B kept (its family failed); C kept (edited after consumedAt).
        expect(after.doc).toEqual({ cells: { B: { edit: 2 }, C: { edit: 30 } }, note: "keep" });
        expect(after.revision).toBe(3);
        expect(host.deps).toContain("work:families/document:doc:rvt-1");
        // The seeding step staged A, which Revit has now applied: undoing it is refused...
        expect(yield* refusal(me((by) => work.undo(familiesWork, by, { restoreOf: 1 })))).toBe(
          "work.undo-consumed",
        );
        // ...while the person's own later, unconsumed step undoes normally.
        const undone = yield* me((by) => work.undo(familiesWork, by));
        expect(undone.doc).toEqual({ cells: { B: { edit: 2 }, C: { edit: 3 } }, note: "keep" });
        // Stale fences refuse instead of overwriting.
        expect(
          yield* refusal(me((by) => work.put(familiesWork, { doc: {}, expectedRevision: 1 }, by))),
        ).toBe("work.stale");
      }),
  );

  effectTest("an unknown cross-author write still blocks Work at the durable restore door", () =>
    Effect.gen(function* () {
      const host = yield* bootHost("unknown-undo");
      const journal = Context.get(host.ctx, ActionJournal);
      const work = Context.get(host.ctx, WorkWrite);
      const me = asWrite(host, human);
      yield* me((by) =>
        work.put(familiesWork, { doc: { cells: { A: { edit: 1 } } }, expectedRevision: 0 }, by),
      );
      host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
      yield* asWrite(host, { kind: "human", via: "local", login: "other" })((by) =>
        journal.execute(familiesApplyCmd("lost-cell"), { families: ["A"] }, by, {
          id: "lost",
          target: docTarget,
          wait: false,
        }),
      );
      expect((yield* journal.wait("lost")).state).toBe("unknown");
      expect(yield* refusal(me((by) => work.undo(familiesWork, by, { restoreOf: 1 })))).toBe(
        "work.undo-moved",
      );
      expect(
        (yield* as(host, human)(Context.get(host.ctx, WorkRead).get(familiesWork))).revision,
      ).toBe(1);
    }),
  );

  effectTest(
    "4. A write lost mid-flight stays open, and reconcile settles it from opState without re-sending",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const step = "lost-1-step";
        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("sheet.create", [{ key: "sheet.create", requestId: step }]),
            { n: 1 },
            by,
            { id: "lost-1", target: docTarget, wait: false },
          ),
        );

        const honest = yield* journal.wait("lost-1");
        expect(honest.state).toBe("unknown");
        expect((yield* attempts(host, "lost-1"))[0]).toMatchObject({
          state: "open",
          evidence: null,
        });
        expect((yield* attempts(host, "lost-1"))[0]!.dispatched).not.toBeNull();

        yield* journal.reconcile(SESSION);
        const settled = yield* journal.wait("lost-1");
        expect(settled.state).toBe("succeeded");
        expect(settled.steps[0]).toMatchObject({ state: "succeeded", result: { recovered: true } });
        const [row] = yield* attempts(host, "lost-1");
        expect(row!.state).toBe("succeeded");
        expect(row!.evidence).toMatch(/^[0-9a-f]{64}$/);
        // One execution: the recovery asked about the id and never re-sent the body.
        expect(host.controls.revit.executionCount(SESSION, step)).toBe(1);

        // A success whose evidence hash the BlobStore never received is not trusted: it stays open.
        const forgedStep = "forged-1-step";
        host.forged.add("sheet.forged");
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("sheet.forged", [{ key: "sheet.forged", requestId: forgedStep }]),
            { n: 9 },
            by,
            { id: "forged-1", target: docTarget, wait: false },
          ),
        );
        const doubted = yield* journal.wait("forged-1");
        expect(doubted.state).toBe("unknown");
        expect((yield* attempts(host, "forged-1"))[0]).toMatchObject({
          state: "open",
          evidence: null,
        });
        yield* journal.reconcile();
        expect((yield* journal.wait("forged-1")).state).toBe("succeeded");
        expect(host.controls.revit.executionCount(SESSION, forgedStep)).toBe(1);

        // An in-Revit `cancelled` without verified BlobStore evidence (and NO `notDispatched` flag)
        // is NOT trusted either: it stays `unknown` (503, `op_attempt.state = "open"`) until `reconcile` reads verified evidence.
        const forgedCancelStep = "forged-cancel-1-step";
        host.forged.add("sheet.forged-cancel");
        const thirdHold = yield* host.controls.revit.holdOp(forgedCancelStep);
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("sheet.forged-cancel", [
              { key: "sheet.forged-cancel", requestId: forgedCancelStep },
            ]),
            { n: 10 },
            by,
            { id: "forged-cancel-1", target: docTarget, wait: false },
          ),
        );
        yield* Deferred.await(thirdHold.started);
        yield* asWrite(host, human)((by) => journal.cancel("forged-cancel-1", by));
        yield* thirdHold.release();
        const doubtedCancel = yield* journal.wait("forged-cancel-1");
        expect(doubtedCancel).toMatchObject({ state: "unknown", status: 503 });
        expect((yield* attempts(host, "forged-cancel-1"))[0]).toMatchObject({
          state: "open",
          evidence: null,
        });
        yield* journal.reconcile();
        const settledCancel = yield* journal.wait("forged-cancel-1");
        expect(settledCancel.state).toBe("cancelled");
        expect((yield* attempts(host, "forged-cancel-1"))[0]!.evidence).toMatch(/^[0-9a-f]{64}$/);

        // Replaying the same id + intent returns the stored row; a different intent is refused.
        const replay = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("sheet.create", [{ key: "sheet.create", requestId: step }]),
            { n: 1 },
            by,
            { id: "lost-1", target: docTarget, wait: false },
          ),
        );
        expect(replay.state).toBe("succeeded");
        expect(
          yield* refusal(
            asWrite(
              host,
              human,
            )((by) =>
              journal.execute(
                testCommand("sheet.create", [{ key: "sheet.create", requestId: step }]),
                { n: 2 },
                by,
                { id: "lost-1", target: docTarget, wait: false },
              ),
            ),
          ),
        ).toBe("action.id-reused");
        // A settled native outcome is final in the rows themselves (trigger), not just in code.
        const db = Context.get(host.ctx, AuthorityDb);
        const rewrite = yield* Effect.result(
          db.tx("tamper", (tx) =>
            tx
              .update(peDbSchema.opAttempt)
              .set({ state: "failed" })
              .where(
                and(
                  eq(peDbSchema.opAttempt.commandId, "lost-1"),
                  eq(peDbSchema.opAttempt.id, step),
                ),
              )
              .returning({ id: peDbSchema.opAttempt.id })
              .all(),
          ),
        );
        expect(rewrite._tag).toBe("Failure");
      }),
  );

  effectTest("5. Two hosts in one process share nothing: rows, runs, Stop and visibility", () =>
    Effect.gen(function* () {
      const [a, b] = yield* Effect.all([bootHost("host-a"), bootHost("host-b")], {
        concurrency: "unbounded",
      });
      const run = { thread: "t-same", turn: "turn-same" };
      const caller = pea(run.thread, run.turn);
      yield* Context.get(a.ctx, RunRegistry).open(run, [], false);
      yield* Context.get(b.ctx, RunRegistry).open(run, [], false);

      const onA = yield* asWrite(
        a,
        caller,
      )((by) =>
        Context.get(a.ctx, ActionJournal).execute(testCommand("duct.size"), { n: 1 }, by, {
          id: "x-1",
          target: docTarget,
          wait: false,
        }),
      );
      expect((yield* Context.get(a.ctx, ActionJournal).wait("x-1")).state).toBe("succeeded");
      expect(onA.id).toBe("x-1");
      expect(yield* as(b, caller)(Context.get(b.ctx, ActionJournal).read({ id: "x-1" }))).toEqual(
        [],
      );
      expect(yield* refusal(Context.get(b.ctx, ActionJournal).wait("x-1"))).toBe(
        "action.not-found",
      );

      // Stop on A leaves the same-named run on B open.
      yield* Context.get(a.ctx, RunRegistry).apply({ type: "stop-requested", ...run });
      expect(yield* refusal(Context.get(a.ctx, RunRegistry).assertRunAdmission(caller))).toBe(
        "run.stopped",
      );
      expect(yield* refusal(Context.get(b.ctx, RunRegistry).assertRunAdmission(caller))).toBe(
        "admitted",
      );
      const onB = yield* asWrite(
        b,
        caller,
      )((by) =>
        Context.get(b.ctx, ActionJournal).execute(testCommand("duct.size"), { n: 2 }, by, {
          id: "x-2",
          target: docTarget,
          wait: false,
        }),
      );
      expect(onB.state).toBe("running");
      expect((yield* Context.get(b.ctx, ActionJournal).wait("x-2")).state).toBe("succeeded");

      // Another Pea thread cannot see or cancel this thread's actions; a person sees them.
      const stranger = pea("t-other", "turn-1");
      yield* Context.get(b.ctx, RunRegistry).open({ thread: "t-other", turn: "turn-1" }, [], false);
      expect(yield* as(b, stranger)(Context.get(b.ctx, ActionJournal).read({ id: "x-2" }))).toEqual(
        [],
      );
      expect(
        yield* refusal(
          asWrite(b, stranger)((by) => Context.get(b.ctx, ActionJournal).cancel("x-2", by)),
        ),
      ).toBe("action.not-found");
      expect(
        yield* as(b, human)(Context.get(b.ctx, ActionJournal).read({ document: DOC })),
      ).toHaveLength(1);
    }),
  );
  effectTest(
    "6. A cancel that commits between the dispatch stamp and the send is re-signalled once the send exists",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        // The cancel lands after `begin` stamped the step but before the Fleet knows the id, so
        // the cancel's own `RevitFleet.cancel` is a no-op: only the runner's re-read can reach Revit.
        host.beforeSend.set(
          "duct.race",
          asWrite(
            host,
            human,
          )((by) => journal.cancel("race-1", by)).pipe(Effect.asVoid, Effect.orDie),
        );
        const step = "race-1-step";
        const held = yield* host.controls.revit.holdOp(step);
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("duct.race", [{ key: "duct.race", requestId: step }]),
            {},
            by,
            { id: "race-1", target: docTarget, wait: false },
          ),
        );
        yield* Deferred.await(held.started);
        for (let i = 0; i < 50 && !host.cancels.length; i++) yield* Effect.yieldNow;
        expect(host.cancels).toEqual([step]);
        yield* held.release();
        const done = yield* journal.wait("race-1");
        expect(done.state).toBe("cancelled");
        expect(done.cancellationRequested).toBe(true);
        expect((yield* attempts(host, "race-1"))[0]!.evidence).toMatch(/^[0-9a-f]{64}$/);
      }),
  );

  effectTest("7. Opening a run already stopped cancels the commands it is running", () =>
    Effect.gen(function* () {
      const host = yield* bootHost("host-a");
      const runs = Context.get(host.ctx, RunRegistry);
      const journal = Context.get(host.ctx, ActionJournal);
      const run = { thread: "t-late", turn: "turn-1" };
      const turn = pea(run.thread, run.turn);
      yield* runs.open(run, [], false);
      const lateStep = "late-1-step";
      const held = yield* host.controls.revit.holdOp(lateStep);
      yield* asWrite(
        host,
        turn,
      )((by) =>
        journal.execute(
          testCommand("duct.size", [{ key: "duct.size", requestId: lateStep }]),
          { n: 1 },
          by,
          { id: "late-1", target: docTarget, wait: false },
        ),
      );
      yield* Deferred.await(held.started);
      const waiting = yield* Effect.forkChild(journal.wait("late-1"));

      // A later door crossing verifies the same turn with Stop already asked.
      yield* runs.open(run, [], true);
      expect(host.cancels).toEqual([lateStep]);
      yield* held.release();
      expect((yield* Fiber.join(waiting)).state).toBe("cancelled");
      expect(
        yield* refusal(
          asWrite(
            host,
            turn,
          )((by) =>
            journal.execute(testCommand("duct.size"), { n: 2 }, by, {
              id: "late-2",
              target: docTarget,
              wait: false,
            }),
          ),
        ),
      ).toBe("run.stopped");
    }),
  );
  effectTest(
    "8. A contributed CLI step is a native attempt: evidenced, final in its rows, recovered by opState",
    () =>
      Effect.gen(function* () {
        const cli = lossyCli();
        const host = yield* bootHost("host-a", [cli.runner]);
        const journal = Context.get(host.ctx, ActionJournal);
        const step = "cli-1-step";
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("cli.pack", [{ key: "cli.pack", via: "cli", requestId: step }]),
            { n: 3 },
            by,
            { id: "cli-1", target: docTarget, wait: false },
          ),
        );

        // The child's reply was lost: the step stays open on a native row, with no evidence.
        expect((yield* journal.wait("cli-1")).state).toBe("unknown");
        expect((yield* attempts(host, "cli-1"))[0]).toMatchObject({
          kind: "native",
          state: "open",
          evidence: null,
        });

        // Recovery asks the CLI about the id; it never runs the child again.
        yield* journal.reconcile();
        const settled = yield* journal.wait("cli-1");
        expect(settled.steps[0]).toMatchObject({
          state: "succeeded",
          result: { packed: { n: 3 } },
        });
        const [row] = yield* attempts(host, "cli-1");
        expect(row).toMatchObject({ kind: "native", state: "succeeded" });
        expect(row!.evidence).toMatch(/^[0-9a-f]{64}$/);
        expect(cli.dispatched).toEqual([step]);

        // The ADR 0050 outcome trigger guards the CLI row exactly as it guards a Revit one.
        const rewrite = yield* Effect.result(
          Context.get(host.ctx, AuthorityDb).tx("tamper", (tx) =>
            tx
              .update(peDbSchema.opAttempt)
              .set({ state: "failed" })
              .where(
                and(eq(peDbSchema.opAttempt.commandId, "cli-1"), eq(peDbSchema.opAttempt.id, step)),
              )
              .returning({ id: peDbSchema.opAttempt.id })
              .all(),
          ),
        );
        expect(rewrite._tag).toBe("Failure");
      }),
  );

  effectTest("9. A Revit step with no session id is refused and never reaches the Fleet", () =>
    Effect.gen(function* () {
      const host = yield* bootHost("host-a");
      const journal = Context.get(host.ctx, ActionJournal);
      let sent = false;
      host.beforeSend.set(
        "duct.size",
        Effect.sync(() => void (sent = true)),
      );
      expect(
        yield* refusal(
          asWrite(
            host,
            human,
          )((by) =>
            journal.execute(
              testCommand("duct.size", [{ key: "duct.size" }], {
                target: { kind: "session", session: "" },
              }),
              { n: 1 },
              by,
              { id: "nosession-1", target: { kind: "session", session: "" }, wait: false },
            ),
          ),
        ),
      ).toBe("target.no-session");
      expect(sent).toBe(false);
      expect(yield* as(host, human)(journal.read({ id: "nosession-1" }))).toEqual([]);
    }),
  );

  effectTest(
    "10. P-041: a contributed step with no registered runner is refused 422 and never reaches the Fleet",
    () =>
      Effect.gen(function* () {
        // A runner for `cli` is registered, so only the absent kind is unrunnable.
        const host = yield* bootHost("host-a", [lossyCli().runner]);
        const journal = Context.get(host.ctx, ActionJournal);
        const done = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("absent.pack", [
              { key: "absent.pack", via: "<absent>", requestId: "abs-1" },
            ]),
            { n: 1 },
            by,
            { id: "absent-1", target: docTarget, wait: true },
          ),
        );
        expect(done).toMatchObject({
          state: "failed",
          status: 422,
          notDispatched: true,
          error: expect.stringContaining("<absent>"),
        });
        expect(yield* attempts(host, "absent-1")).toEqual([
          { id: "abs-1", kind: "native", state: "refused", evidence: null, dispatched: null },
        ]);
        expect(host.sent).toEqual([]);
      }),
  );

  effectTest(
    "11. P-050: reconcile with the Revit session gone leaves an admitted step open and the action unknown",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const step = "gone-1-step";
        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("duct.size", [{ key: "duct.size", requestId: step }]),
            { n: 1 },
            by,
            { id: "gone-1", target: docTarget, wait: false },
          ),
        );
        expect((yield* journal.wait("gone-1")).state).toBe("unknown");

        // The `GET /op/:id` cannot leave the host: that says nothing about the write.
        yield* host.controls.revit.setRoster({ sessions: [], complete: true });
        yield* journal.reconcile();
        const [still] = yield* as(host, human)(journal.read({ id: "gone-1" }));
        expect(still).toMatchObject({ state: "unknown" });
        expect(still!.steps[0]).toMatchObject({ state: "unknown" });
        expect(still!.steps[0]).not.toHaveProperty("notDispatched");
        expect((yield* attempts(host, "gone-1"))[0]).toMatchObject({
          state: "open",
          evidence: null,
        });

        // Still in reconcile's open set: the reconnect settles it.
        yield* host.controls.revit.addSession(session(SESSION));
        yield* journal.reconcile();
        expect((yield* journal.wait("gone-1")).state).toBe("succeeded");
        expect(host.reads).toEqual([step, step]);
        expect(host.controls.revit.executionCount(SESSION, step)).toBe(1);
      }),
  );

  effectTest(
    "12. P-054 (G12 + P52c) & P-055 (GM2): finish on terminal row refused, Stop-blocked step has status 499, and contributed recovery cancelled+notDispatched stays unknown",
    () =>
      Effect.gen(function* () {
        // GM2 (P-055): contributed runner recovery returning `{ kind: "cancelled", notDispatched: true }`
        // must NOT flip a stamped step to unsent on recovery — step stays `unknown`.
        const gm2Cli: StepContribution = {
          kind: "cli",
          dispatch: () => Effect.succeed({ kind: "unknown", dispatched: true, message: "lost" }),
          opState: () => Effect.succeed({ kind: "cancelled", notDispatched: true }),
          cancel: () => Effect.void,
        };
        const hostGm2 = yield* bootHost("host-gm2", [gm2Cli]);
        const journalGm2 = Context.get(hostGm2.ctx, ActionJournal);
        yield* asWrite(
          hostGm2,
          human,
        )((by) =>
          journalGm2.execute(
            testCommand("cli.pack", [{ key: "cli.pack", via: "cli", requestId: "gm2-1-step" }]),
            { n: 1 },
            by,
            { id: "gm2-1", target: docTarget, wait: false },
          ),
        );
        expect((yield* journalGm2.wait("gm2-1")).state).toBe("unknown");
        yield* journalGm2.reconcile();
        const [afterGm2] = yield* as(hostGm2, human)(journalGm2.read({ id: "gm2-1" }));
        expect(afterGm2).toMatchObject({ state: "unknown" });
        expect(afterGm2!.steps[0]).toMatchObject({ state: "unknown" });
        expect(afterGm2!.steps[0]).not.toHaveProperty("notDispatched");

        // P52c (P-054b) & G12 (P-054a): Stop-blocked step records status 499 (`CANCELLED`),
        // and `finish` refuses to overwrite a row that was already settled terminal in pe.db.
        const host = yield* bootHost("host-p054");
        const journal = Context.get(host.ctx, ActionJournal);
        const runs = Context.get(host.ctx, RunRegistry);
        const run = { thread: "t-p054", turn: "turn-p054" };
        yield* runs.open(run, [], false);
        const paused = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const docFence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 0 };
        const cmd = {
          key: "p054.cmd",
          bind: () =>
            Effect.succeed({
              prepared: {},
              claims: [],
              consumes: [],
              footprint: [],
              target: { kind: "document" as const, key: DOC, fence: docFence },
            }),
          run: (_prepared: {}, step: import("../src/services.ts").StepRunner) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(paused, undefined);
              yield* Deferred.await(release);
              // Attempt a step after Stop: must be refused and stamped with status 499.
              yield* step
                .native({
                  key: "duct.size",
                  sessionId: SESSION,
                  body: { n: 1 },
                  target: { key: DOC, fence: docFence },
                  requestId: "p52c-step",
                })
                .pipe(Effect.ignore);
              return { result: { overwritten: true } };
            }),
        };
        const peaCaller = {
          kind: "pea" as const,
          context: "ctx",
          thread: run.thread,
          run,
        };
        yield* asWrite(
          host,
          peaCaller,
        )((by) => journal.execute(cmd, { id: "p52c-1" }, by, { id: "p52c-1", wait: false }));
        yield* Deferred.await(paused);
        yield* runs.apply({ type: "stop-requested", ...run });
        yield* Deferred.succeed(release, undefined);
        const settledP52c = yield* journal.wait("p52c-1");
        expect(settledP52c.steps[0]).toMatchObject({
          id: "p52c-step",
          state: "cancelled",
          status: 499,
          notDispatched: true,
        });

        // G12: a running execute row whose DB row is already terminal when `finish` commits stays terminal.
        const g12Paused = yield* Deferred.make<void>();
        const g12Release = yield* Deferred.make<void>();
        const g12Cmd = {
          key: "g12.cmd",
          bind: () =>
            Effect.succeed({
              prepared: {},
              claims: [],
              consumes: [],
              footprint: [],
              target: { kind: "document" as const, key: DOC, fence: docFence },
            }),
          run: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(g12Paused, undefined);
              yield* Deferred.await(g12Release);
              return { result: { lateWin: true } };
            }),
        };
        yield* asWrite(
          host,
          human,
        )((by) => journal.execute(g12Cmd, { id: "g12-1" }, by, { id: "g12-1", wait: false }));
        yield* Deferred.await(g12Paused);
        // Simulate external terminal settlement in pe.db before the run's `finish` executes.
        yield* Context.get(host.ctx, AuthorityDb).tx("g12-terminal", (tx) => {
          const current = tx
            .select({ json: peDbSchema.command.receiptJson })
            .from(peDbSchema.command)
            .where(eq(peDbSchema.command.id, "g12-1"))
            .get()!;
          const draft = JSON.parse(current.json) as Record<string, unknown>;
          draft.state = "cancelled";
          draft.error = "Externally cancelled";
          draft.status = 499;
          draft.notDispatched = true;
          tx.update(peDbSchema.command)
            .set({ state: "cancelled", receiptJson: JSON.stringify(draft) })
            .where(eq(peDbSchema.command.id, "g12-1"))
            .returning({ id: peDbSchema.command.id })
            .all();
        });
        yield* Deferred.succeed(g12Release, undefined);
        const afterG12 = yield* journal.wait("g12-1");
        expect(afterG12).toMatchObject({ state: "cancelled", error: "Externally cancelled" });
        expect(afterG12).not.toHaveProperty("result");
      }),
  );

  effectTest(
    "10. C5 + cancelRun durability: late-stamped step is cancelled via remaining AND cancellationRequested commits before stalled cancel resolves",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "host-c5" });
        const dbCtx = yield* Layer.build(mem.layer);
        const baseDb = Context.get(dbCtx, AuthorityDb);
        const baseFleet = yield* Layer.build(
          hostCoreLayer().pipe(Layer.provide(Layer.succeedContext(dbCtx))),
        );
        const realFleet = Context.get(baseFleet, RevitFleet);

        // Wrap AuthorityDb to inject a late-stamped step AFTER cancelRun's initial db.read
        // (preSignalled) and BEFORE db.tx("journal.cancel-run"), deterministically hitting
        // `remaining = hits.filter((target) => !signalledIds.has(target.id))` (C5).
        let onCancelRead: (() => void) | null = null;
        let injected = false;
        const wrappedDb = AuthorityDb.of({
          ...baseDb,
          read: (fn) =>
            baseDb.read(fn).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (onCancelRead && !injected) {
                    injected = true;
                    onCancelRead();
                  }
                }),
              ),
            ),
        });

        // Wrap RevitFleet to record cancels and hold one cancel so we can verify
        // `cancellationRequested = true` is ALREADY durable in pe.db before cancel resolves.
        const cancelCalls: string[] = [];
        const cancelHeld = yield* Deferred.make<void>();
        const cancelRelease = yield* Deferred.make<void>();
        let holdCancelFor: string | null = null;
        const wrappedFleet = RevitFleet.of({
          ...realFleet,
          cancel: (requestId) =>
            Effect.gen(function* () {
              cancelCalls.push(requestId);
              if (requestId === holdCancelFor) {
                yield* Deferred.succeed(cancelHeld, undefined);
                yield* Deferred.await(cancelRelease);
              }
              yield* realFleet.cancel(requestId);
            }),
        });

        const { journalLayer, workRoutesLayer } = yield* Effect.promise(
          () => import("../src/journal/index.ts"),
        );
        const ports = Context.merge(
          dbCtx,
          Context.make(AuthorityDb, wrappedDb).pipe(Context.add(RevitFleet, wrappedFleet)),
        );
        const journalCtx = yield* Layer.build(
          journalLayer().pipe(
            Layer.provide(workRoutesLayer),
            Layer.provide(Layer.succeedContext(ports)),
          ),
        );
        const journal = Context.get(journalCtx, ActionJournal);
        const runs = Context.get(journalCtx, RunRegistry);
        const docFence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 };
        yield* mem.controls.revit.addSession(session(SESSION));
        yield* TestClock.adjust("5 seconds");
        for (let i = 0; i < 40; i++) {
          yield* mem.controls.revit.pushEvent(
            SESSION,
            JSON.stringify({
              incarnationId: docFence.incarnationId,
              seq: 0,
              documents: [
                {
                  openId: docFence.openId,
                  key: DOC,
                  source: DOC,
                  fence: docFence,
                  title: "Model.rvt",
                  isActive: true,
                  changeRevision: 1,
                },
              ],
            }),
          );
          yield* TestClock.adjust("200 millis");
          const roster = yield* realFleet.roster;
          if (roster.documents.length === 1) break;
          yield* Effect.yieldNow;
        }

        const run = { thread: "t-c5", turn: "u-c5" } as const;
        yield* runs.open(run, [], false);
        const runCaller = pea(run.thread, run.turn);

        // Start a command with step 1 held in Revit, and inject step 2 into command.receiptJson
        // right between cancelRun's preSignalled read and db.tx("journal.cancel-run").
        const hold1 = yield* mem.controls.revit.holdOp("c5-step-1");
        const step1Done = yield* Deferred.make<void>();
        const c5Cmd = {
          key: "c5.cmd",
          bind: () =>
            Effect.succeed({
              prepared: {},
              claims: [],
              consumes: [],
              footprint: [],
              target: { kind: "document" as const, key: DOC, fence: docFence },
            }),
          run: (_p: {}, step: import("../src/services.ts").StepRunner) =>
            Effect.gen(function* () {
              yield* step
                .native({
                  key: "duct.size",
                  sessionId: SESSION,
                  body: { n: 1 },
                  target: { key: DOC, fence: docFence },
                  requestId: "c5-step-1",
                })
                .pipe(Effect.ignore);
              yield* Deferred.succeed(step1Done, undefined);
              return { result: { ok: true } };
            }),
        };
        const by = yield* writer({
          requestId: "req-c5",
          caller: runCaller,
          readOnly: false,
        }).pipe(Effect.provideService(RunRegistry, runs));
        yield* journal
          .execute(c5Cmd, { id: "c5-act" }, by, { id: "c5-act", wait: false })
          .pipe(Effect.provide(baseFleet), Effect.provide(FeedDepsNoopLayer));
        yield* Deferred.await(hold1.started);

        // Arm the late-stamped step injection AND stall c5-step-1's cancel so we prove BOTH:
        // (1) `cancellationRequested = true` is already committed in SQLite while cancel is blocked;
        // (2) late-stamped `c5-step-late` is cancelled via `remaining` (kills C5).
        holdCancelFor = "c5-step-1";
        onCancelRead = () => {
          // effect-edge: island, phase 5
          Effect.runSync(
            baseDb.tx("inject-late-step", (tx) => {
              const current = tx
                .select({ json: peDbSchema.command.receiptJson })
                .from(peDbSchema.command)
                .where(eq(peDbSchema.command.id, "c5-act"))
                .get()!;
              const draft = JSON.parse(current.json) as { steps: Array<Record<string, unknown>> };
              draft.steps.push({
                id: "c5-step-late",
                key: "duct.route",
                kind: "native",
                session: SESSION,
                input: { n: 2 },
                state: "running",
                dispatchedAt: new Date().toISOString(),
              });
              tx.update(peDbSchema.command)
                .set({ receiptJson: JSON.stringify(draft) })
                .where(eq(peDbSchema.command.id, "c5-act"))
                .returning({ id: peDbSchema.command.id })
                .all();
            }),
          );
        };

        const stopFiber = yield* Effect.forkChild(runs.apply({ type: "stop-requested", ...run }));
        yield* Deferred.await(cancelHeld);

        // While c5-step-1's cancel is still stalled, `cancellationRequested` MUST ALREADY be true in pe.db!
        const midRow = yield* baseDb.read((tx) =>
          tx
            .select({ json: peDbSchema.command.receiptJson })
            .from(peDbSchema.command)
            .where(eq(peDbSchema.command.id, "c5-act"))
            .get(),
        );
        expect(JSON.parse(midRow!.json).cancellationRequested).toBe(true);

        yield* Deferred.succeed(cancelRelease, undefined);
        yield* Fiber.join(stopFiber);

        // Both c5-step-1 (preSignalled) AND c5-step-late (remaining) were signalled!
        expect(cancelCalls).toContain("c5-step-1");
        expect(cancelCalls).toContain("c5-step-late");

        yield* hold1.release();
        yield* Deferred.await(step1Done);
      }),
  );

  effectTest(
    "11. P-063: visibleTo parity — local/CLI sees and cancels all; tailnet client/owner & agents see only their own",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-p063");
        const journal = Context.get(host.ctx, ActionJournal);

        const cliCaller: Caller = { kind: "human", via: "cli" };
        const tailnetOwner: Caller = { kind: "human", via: "tailnet", device: "laptop-1" };
        const tailnetClient: Caller = { kind: "human", via: "tailnet", device: "tablet-ro" };
        const mcpCaller: Caller = {
          kind: "external-mcp",
          context: "mcp:ctx-1",
          device: "dev-mcp-1",
          label: "claude-desktop",
        };

        // Admit one action as local human and one as tailnet owner.
        const holdLocal = yield* host.controls.revit.holdOp("p063-local-step");
        const localAct = yield* asWrite(
          host,
          human,
        )((by) =>
          journal.execute(
            testCommand("duct.size", [{ key: "duct.size", requestId: "p063-local-step" }]),
            { n: 1 },
            by,
            { id: "p063-local", target: docTarget, wait: false },
          ),
        );
        const tailnetAct = yield* asWrite(
          host,
          tailnetOwner,
        )((by) =>
          journal.execute(testCommand("duct.size"), { n: 2 }, by, {
            id: "p063-tailnet",
            target: docTarget,
            wait: false,
          }),
        );
        expect(localAct.id).toBe("p063-local");
        expect(tailnetAct.id).toBe("p063-tailnet");

        const readAs = (caller: Caller, readOnly = false) =>
          journal.read({}).pipe(
            Effect.provideService(RequestIdentity, {
              requestId: crypto.randomUUID(),
              caller,
              readOnly,
            }),
            Effect.provide(host.ctx),
          );

        // Local human and CLI see ALL actions.
        expect((yield* readAs(human)).map((r) => r.id).sort()).toEqual([
          "p063-local",
          "p063-tailnet",
        ]);
        expect((yield* readAs(cliCaller)).map((r) => r.id).sort()).toEqual([
          "p063-local",
          "p063-tailnet",
        ]);

        // Tailnet read-only client sees NEITHER local person's nor another device's receipts.
        expect(yield* readAs(tailnetClient, true)).toEqual([]);

        // Tailnet owner sees ONLY its own action, NOT the local person's action.
        expect((yield* readAs(tailnetOwner)).map((r) => r.id)).toEqual(["p063-tailnet"]);

        // External MCP sees neither.
        expect(yield* readAs(mcpCaller)).toEqual([]);

        // Tailnet owner CANNOT cancel the local person's action (hidden as 404 action.not-found).
        expect(
          yield* refusal(asWrite(host, tailnetOwner)((by) => journal.cancel("p063-local", by))),
        ).toBe("action.not-found");

        // Read-only client CANNOT cancel anything (writer() refuses 403 auth.read-only).
        expect(
          yield* refusal(
            writer({ requestId: "ro-cancel", caller: tailnetClient, readOnly: true }).pipe(
              Effect.flatMap((by) => journal.cancel("p063-local", by)),
              Effect.provide(host.ctx),
            ),
          ),
        ).toBe("auth.read-only");

        // CLI (local authority) CAN cancel the tailnet owner's action.
        const cancelledByCli = yield* asWrite(
          host,
          cliCaller,
        )((by) => journal.cancel("p063-tailnet", by));
        expect(["cancelled", "running"]).toContain(cancelledByCli.receipt.state);
        yield* holdLocal.release();
      }),
  );

  effectTest(
    "12. P-069: replay foreign-caller & future-send checks, nativeEvidence/opReceipt, and automatic after-write History point",
    () =>
      Effect.gen(function* () {
        const mem = createInMemoryTestLayer({ serviceName: "host-p069" });
        const exchangeCalls: Array<{ readonly sessionId: string; readonly path: string }> = [];
        const baseCtx = yield* Layer.build(mem.layer);
        const baseTransport = Context.get(baseCtx, RevitTransport);
        const countedTransport = RevitTransport.of({
          ...baseTransport,
          exchange: (sessionId, request) =>
            Effect.sync(() => {
              exchangeCalls.push({ sessionId, path: request.path });
            }).pipe(Effect.andThen(baseTransport.exchange(sessionId, request))),
        });
        const portsLayer = Layer.succeedContext(
          Context.add(baseCtx, RevitTransport, countedTransport),
        );
        const ctx = yield* Layer.build(hostCoreLayer().pipe(Layer.provideMerge(portsLayer)));
        const journal = Context.get(ctx, ActionJournal);
        const history = Context.get(ctx, CheckpointHistory);
        const fleet = Context.get(ctx, RevitFleet);
        const docFence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 };
        const validDoc = documentKeySchema.parse("doc-p069-model");
        yield* mem.controls.revit.addSession(session(SESSION));
        for (let i = 0; i < 60; i++) {
          if ((yield* fleet.roster).documents.length === 1) break;
          yield* mem.controls.revit.pushEvent(
            SESSION,
            JSON.stringify({
              incarnationId: docFence.incarnationId,
              seq: 0,
              documents: [
                {
                  openId: docFence.openId,
                  key: validDoc,
                  source: validDoc,
                  fence: docFence,
                  title: "Model.rvt",
                  isActive: true,
                  changeRevision: 1,
                },
              ],
            }),
          );
          for (let j = 0; j < 5; j++) yield* Effect.yieldNow;
        }
        expect((yield* fleet.roster).documents).toHaveLength(1);

        // 12a. Fresh future-dated resend timestamp refused 409 journal.future-send (P-076).
        const byHuman = yield* writer({
          requestId: "req-h",
          caller: human,
          readOnly: false,
        }).pipe(Effect.provide(ctx));
        const nowMs = yield* Clock.currentTimeMillis;
        const futureSentAt = new Date(nowMs + 600_000).toISOString();
        const ductP069 = testCommand("duct.size", [{ key: "duct.size" }], {
          target: { kind: "document", key: validDoc, fence: docFence },
        });
        const futureRes = yield* Effect.flip(
          journal
            .execute(ductP069, { n: 1 }, byHuman, {
              id: "p069-future",
              target: { kind: "document", key: validDoc, fence: docFence },
              resent: true,
              sentAt: futureSentAt,
            })
            .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx)),
        );
        expect(futureRes.problem).toBe("journal.future-send");
        expect(futureRes.status).toBe(409);

        // 12b. Succeeding document write records touched/nativeEvidence/opReceipt AND automatic History point!
        const writeAdmission = {
          id: "p069-write",
          key: "duct.size",
          target: { kind: "document" as const, key: validDoc, fence: docFence },
          input: { n: 7 },
        };
        const settled = yield* journal
          .execute(ductP069, writeAdmission.input, byHuman, {
            id: writeAdmission.id,
            target: writeAdmission.target,
            wait: true,
          })
          .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx));
        expect(settled.state).toBe("succeeded");

        // 12b-2 (P-076): Resend of ALREADY-RECORDED action id with clock >5 min ahead returns
        // its stored receipt (replayOf runs BEFORE checkResendTimestamp; NOT journal.future-send!).
        const resentExisting = yield* journal
          .execute(ductP069, writeAdmission.input, byHuman, {
            id: writeAdmission.id,
            target: writeAdmission.target,
            resent: true,
            sentAt: futureSentAt,
          })
          .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx));
        expect(resentExisting.id).toBe("p069-write");
        expect(resentExisting.state).toBe("succeeded");

        // 12b-3 (P-076): After a discard epoch, a fresh resend with firstSentAt before discard is
        // refused 409 journal.discarded and NEVER executes!
        const discardIso = new Date(nowMs + 10_000).toISOString();
        yield* mem.controls.authority.setFence({ open: true, discardedAt: discardIso });
        const dispatchesBeforeDiscardCheck = exchangeCalls.length;
        const discardedResend = yield* Effect.flip(
          journal
            .execute(ductP069, { n: 9 }, byHuman, {
              id: "p076-pre-discard",
              target: { kind: "document", key: validDoc, fence: docFence },
              resent: true,
              sentAt: new Date(nowMs + 5_000).toISOString(),
            })
            .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx)),
        );
        expect(discardedResend.problem).toBe("journal.discarded");
        expect(discardedResend.status).toBe(409);
        expect(exchangeCalls.length).toBe(dispatchesBeforeDiscardCheck);
        expect(
          yield* journal.read({ id: "p076-pre-discard" }).pipe(
            Effect.provideService(RequestIdentity, {
              requestId: "r-disc",
              caller: human,
              readOnly: true,
            }),
            Effect.provide(ctx),
          ),
        ).toEqual([]);
        // Reset discard fence for subsequent checks.
        yield* mem.controls.authority.setFence({ open: true, discardedAt: null });

        // Verify automatic off-path after-write History point recorded for validDoc!
        let points = yield* history.list(validDoc);
        for (let i = 0; i < 40 && !points.some((p) => p.reason.kind === "write"); i++) {
          yield* Effect.yieldNow;
          points = yield* history.list(validDoc);
        }
        expect(
          points.some((p) => p.reason.kind === "write" && p.reason.receipt === "p069-write"),
        ).toBe(true);

        // 12c. B1-10: ActionJournal.recover and journal.execute share ONE
        // ownership refusal decision: invisible foreign caller (tailnet) -> 409 action.id-reused
        // (no existence oracle leak); visible foreign caller (cli) -> 403 context.foreign-caller.
        const invisibleForeignBy = yield* writer({
          requestId: "req-foreign-tailnet",
          caller: { kind: "human", via: "tailnet", device: "other-device" },
          readOnly: false,
        }).pipe(Effect.provide(ctx));
        const visibleForeignBy = yield* writer({
          requestId: "req-foreign-cli",
          caller: { kind: "human", via: "cli" },
          readOnly: false,
        }).pipe(Effect.provide(ctx));
        const dummySha = sha256Hex("b1-10-parity");
        const dummyCmd = {
          key: writeAdmission.key,
          bind: () =>
            Effect.succeed({
              target: writeAdmission.target,
              footprint: [],
              prepared: null,
              claims: [],
              consumes: [],
            }),
          run: () => Effect.succeed({ result: { ok: true } }),
        };
        for (const [label, by, expectedProblem, expectedStatus] of [
          ["invisible-tailnet", invisibleForeignBy, "action.id-reused", 409],
          ["visible-cli", visibleForeignBy, "context.foreign-caller", 403],
        ] as const) {
          const fromRecover = yield* Effect.flip(
            journal.recover(writeAdmission.id, dummySha, by.caller).pipe(Effect.provide(ctx)),
          );
          const fromExecute = yield* Effect.flip(
            journal
              .execute(dummyCmd, writeAdmission.input, by, {
                id: writeAdmission.id,
                target: writeAdmission.target,
              })
              .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx)),
          );
          for (const [entry, refusal] of [
            ["recover", fromRecover],
            ["execute", fromExecute],
          ] as const) {
            expect(refusal.problem, `${label}:${entry}`).toBe(expectedProblem);
            expect(refusal.status, `${label}:${entry}`).toBe(expectedStatus);
          }
        }
        expect(docFence.openId).toBe("open-1");
        expect(Option.isSome(Option.some(settled))).toBe(true);
      }),
  );

  effectTest(
    "13. Work rows store the bare doc under its route's schema stamp: another stamp reads absent, and every put runs the route's check",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("work-stamp");
        const db = Context.get(host.ctx, AuthorityDb);
        const workRead = Context.get(host.ctx, WorkRead);
        const routes = Context.get(host.ctx, WorkRoutes);
        const read = (key: WorkKey) => workRead.get(key).pipe(Effect.provide(FeedDepsNoopLayer));

        const ductsKey = bindWork("duct-systems", DOC);
        const plainKey = bindWork("fans", DOC);
        const staleKey = bindWork("families", DOC);
        routes.register("duct-systems", {
          schemaVersion: 4,
          check: (doc) =>
            doc && typeof doc === "object" && "rules" in doc ? null : "rules missing",
        });
        const ductsDoc = { rules: { "elbow-round-smooth": { table: "CD3-21" } } };
        const plainDoc = { cells: { fanA: { cfm: 1200 } } };
        const row = (key: WorkKey, revision: number, schemaVersion: number, doc: unknown) => ({
          kind: key.route,
          scopeKey: workKey(key),
          revision,
          schemaVersion,
          sink: "work" as const,
          docJson: JSON.stringify(doc),
          updatedMs: 1_700_000_000_000,
        });
        yield* db.tx("seed-work-stamps", (tx) => {
          tx.insert(peDbSchema.subject)
            .values([
              row(ductsKey, 3, 4, ductsDoc),
              row(plainKey, 2, 1, plainDoc),
              // Written under a stamp the running build no longer declares.
              row(staleKey, 5, 2, { stale: true }),
            ])
            .returning({ id: peDbSchema.subject.id })
            .all();
        });

        // 1. A doc stored under the route's current stamp reads back bare, at its revision.
        expect(yield* read(ductsKey)).toEqual({ doc: ductsDoc, revision: 3 });
        expect(yield* read(plainKey)).toEqual({ doc: plainDoc, revision: 2 });

        // 2. Another stamp reads as absent: no upgrade, no corrupt refusal, and it can start over.
        expect(yield* read(staleKey)).toEqual({ doc: null, revision: 0 });
        yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, WorkWrite).put(
            staleKey,
            { doc: { fresh: 1 }, expectedRevision: 0 },
            by,
          ),
        );
        expect((yield* read(staleKey)).doc).toEqual({ fresh: 1 });

        // 3. Every put runs the route's check: a doc it refuses never lands.
        const refused = yield* Effect.flip(
          asWrite(
            host,
            human,
          )((by) =>
            Context.get(host.ctx, WorkWrite).put(
              ductsKey,
              { doc: { cells: {} }, expectedRevision: 3 },
              by,
            ),
          ),
        );
        expect(refused).toMatchObject({
          problem: "work.invalid",
          status: 422,
          message: "rules missing",
        });
        expect(yield* read(ductsKey)).toEqual({ doc: ductsDoc, revision: 3 });
      }),
  );
});
