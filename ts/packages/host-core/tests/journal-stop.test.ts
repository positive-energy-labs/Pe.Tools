/**
 * Gate 3 for `@pe/host-core/journal`: two isolated hosts in one process, each on real `:memory:`
 * SQLite (the desktop pe.db DDL and triggers) and the in-memory Revit wire. No mocks: the Fleet
 * below is a thin wire adapter over `RevitTransport` (serial slot per session, cancel bypassing
 * it, `GET /op/:id` recovery, evidence = the raw reply bytes put into `BlobStore`).
 */
import { and, eq } from "drizzle-orm";
import { Context, Deferred, Effect, Fiber, Layer, Ref, Semaphore, Stream } from "effect";
import { describe, expect } from "vite-plus/test";
import type { ActionAdmission, Caller, DocumentKey, WorkKey } from "@pe/host-contracts/agent";
import {
  AuthorityDb,
  BlobStore,
  HostContributions,
  RequestIdentity,
  RevitTransport,
  sha256Hex,
  TransportLost,
  writer,
  type AttemptOutcome,
  type RevitSessionRef,
  type StepContribution,
  type Writer,
} from "../src/index.ts";
import {
  ActionJournal,
  FeedDeps,
  RevitFleet,
  RunRegistry,
  WorkRead,
  WorkWrite,
  type Dispatched,
  type FleetDocument,
} from "../src/services.ts";
import { journalLayer, type JournalCommand } from "../src/journal/index.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer, peDbSchema } from "./in-memory-layer.ts";

const decoder = new TextDecoder();

/* ── A wire Fleet over the in-memory transport ─────────────────────────────────────────────── */

/**
 * `forged`: op keys whose live reply names a hash the BlobStore never received (a lying Fleet).
 * `beforeSend`: a one-shot effect per op key, run as the send starts and before its id is
 * registered, i.e. inside the window between the journal's dispatch stamp and the wire.
 * `cancels` records only cancels that reached a known id: by contract an unknown id is a no-op.
 */
const wireFleet = (
  documents: Ref.Ref<ReadonlyArray<FleetDocument>>,
  cancels: string[],
  forged: Set<string>,
  beforeSend: Map<string, Effect.Effect<void>>,
) =>
  Layer.effect(
    RevitFleet,
    Effect.gen(function* () {
      const transport = yield* RevitTransport;
      const blobs = yield* BlobStore;
      const slots = new Map<string, Semaphore.Semaphore>();
      const sessionOf = new Map<string, string>();
      const cancelledBeforeSend = new Set<string>();
      const slot = (session: string) => {
        const existing = slots.get(session);
        if (existing) return existing;
        const made = Semaphore.makeUnsafe(1);
        slots.set(session, made);
        return made;
      };
      const decode = (status: number, body: Uint8Array) =>
        Effect.gen(function* () {
          const reply = JSON.parse(decoder.decode(body)) as {
            verdict: string;
            result?: unknown;
          };
          if (status === 404 || reply.verdict === "refused")
            return {
              outcome: { kind: "refused", message: "Revit never saw this id" },
              ranOn: null,
              evidence: null,
            } satisfies Dispatched;
          if (reply.verdict === "running")
            return {
              outcome: { kind: "unknown", dispatched: true, message: "still running" },
              ranOn: null,
              evidence: null,
            } satisfies Dispatched;
          const evidence = yield* blobs.put(body, true).pipe(Effect.orDie);
          const outcome: AttemptOutcome =
            reply.verdict === "ok"
              ? { kind: "succeeded", result: reply.result ?? null }
              : reply.verdict === "cancelled"
                ? { kind: "cancelled" }
                : { kind: "failed", status: 422, message: "Revit failed the op" };
          return { outcome, ranOn: null, evidence } satisfies Dispatched;
        });
      const lost = (error: TransportLost): Dispatched => ({
        outcome:
          error.sent === "not-sent"
            ? { kind: "refused", message: "never left" }
            : { kind: "unknown", dispatched: true, message: "transport lost after send" },
        ranOn: null,
        evidence: null,
      });
      return RevitFleet.of({
        roster: Effect.gen(function* () {
          return { sessions: [], documents: yield* Ref.get(documents), complete: true };
        }),
        events: Stream.empty,
        dispatch: (attempt) =>
          Effect.gen(function* () {
            const hook = beforeSend.get(attempt.key);
            beforeSend.delete(attempt.key);
            if (hook) yield* hook;
            sessionOf.set(attempt.requestId, attempt.sessionId);
            return yield* slot(attempt.sessionId).withPermit(
              Effect.gen(function* () {
                if (cancelledBeforeSend.has(attempt.requestId))
                  return {
                    outcome: { kind: "refused", message: "cancelled in the slot" },
                    ranOn: null,
                    evidence: null,
                  } satisfies Dispatched;
                const reply = yield* transport.exchange(attempt.sessionId, {
                  method: "POST",
                  path: "/op/run",
                  body: JSON.stringify({
                    requestId: attempt.requestId,
                    key: attempt.key,
                    body: attempt.body,
                  }),
                });
                const answer = yield* decode(reply.status, reply.body);
                return forged.has(attempt.key) && answer.evidence
                  ? { ...answer, evidence: { sha256: sha256Hex("forged"), sizeBytes: 6 } }
                  : answer;
              }),
            );
          }).pipe(Effect.catchTag("TransportLost", (error) => Effect.succeed(lost(error)))),
        opState: (sessionId, requestId) =>
          transport
            .exchange(sessionId, { method: "GET", path: `/op/${encodeURIComponent(requestId)}` })
            .pipe(
              Effect.flatMap((reply) => decode(reply.status, reply.body)),
              Effect.catchTag("TransportLost", (error) => Effect.succeed(lost(error))),
            ),
        cancel: (requestId) =>
          Effect.gen(function* () {
            const session = sessionOf.get(requestId);
            if (!session) return;
            cancels.push(requestId);
            cancelledBeforeSend.add(requestId);
            // No slot: cancel never waits behind the in-flight `POST /op/run`.
            yield* transport
              .exchange(session, {
                method: "POST",
                path: `/op/${encodeURIComponent(requestId)}/cancel`,
              })
              .pipe(Effect.ignore);
          }),
      });
    }),
  );

/* ── Harness ───────────────────────────────────────────────────────────────────────────────── */

const SESSION = "sess-1";
const DOC = "doc:rvt-1" as DocumentKey;
const fence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 0 };
const session = (sessionId: string): RevitSessionRef => ({
  sessionId,
  process: { id: 4242, startUtcUnixMs: 1_700_000_000_000, instanceId: `inst-${sessionId}` },
  year: 2026,
  sdkSessionId: null,
  buildStamp: null,
  selector: { lane: "test", serviceName: sessionId, sourceRoot: null, installedRoot: null },
});

const familiesWork: WorkKey = { binding: "document", route: "families", target: DOC };
const commands: Record<string, JournalCommand> = {
  "test.pair": {
    steps: (input) => [
      { key: "duct.size", body: { n: input.n } },
      { key: "duct.route", body: { n: input.n } },
    ],
  },
  "cli.pack": { steps: (input) => [{ key: "cli.pack", kind: "cli", body: input }] },
  "families.apply": {
    retirement: {
      declare: (input) => ({
        work: familiesWork,
        consumedAt: input.consumedAt as number,
        paths: (input.families as string[]).map((name) => ["cells", name]),
      }),
      // Each cell retires only on its own family's successful receipt.
      confirm: (declared, [result]) => {
        const receipts = (result as { receipts: { familyName: string; success: boolean }[] })
          .receipts;
        const ok = new Set(receipts.filter((r) => r.success).map((r) => r.familyName));
        return declared.paths.filter((path) => ok.has(String(path[1])));
      },
    },
  },
};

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
  Effect.gen(function* () {
    const memory = createInMemoryTestLayer({ serviceName: name });
    const documents = yield* Ref.make<ReadonlyArray<FleetDocument>>([
      {
        sessionId: SESSION,
        act: { key: DOC, fence },
        title: "Model",
        isActive: true,
        changeRevision: 1,
      },
    ]);
    const cancels: string[] = [];
    const forged = new Set<string>();
    const beforeSend = new Map<string, Effect.Effect<void>>();
    const deps: string[] = [];
    const feed = Layer.succeed(FeedDeps, {
      record: (dep) => Effect.sync(() => void deps.push(dep)),
    });
    const layer = journalLayer({ commands }).pipe(
      Layer.provide(Layer.succeed(HostContributions, { ...HostContributions.none, steps })),
      Layer.provideMerge(wireFleet(documents, cancels, forged, beforeSend)),
      Layer.provideMerge(memory.layer),
    );
    const ctx = Context.merge(yield* Layer.build(layer), yield* Layer.build(feed));
    yield* memory.controls.revit.addSession(session(SESSION));
    return { ctx, controls: memory.controls, cancels, deps, forged, beforeSend };
  });
type Host = Effect.Success<ReturnType<typeof bootHost>>;

const human: Caller = { kind: "human", via: "local" };
const pea = (thread: string, turn: string, root?: { thread: string; turn: string }): Caller => ({
  kind: "pea",
  context: `t3:${thread}`,
  thread,
  run: { thread, turn },
  ...(root && { root }),
});
const as =
  (host: Host, caller: Caller) =>
  <A, E>(
    effect: Effect.Effect<
      A,
      E,
      RequestIdentity | ActionJournal | RunRegistry | WorkRead | WorkWrite | FeedDeps
    >,
  ) =>
    effect.pipe(
      Effect.provideService(RequestIdentity, {
        requestId: crypto.randomUUID(),
        caller,
        readOnly: false,
      }),
      Effect.provide(host.ctx),
    );
const asWrite =
  (host: Host, caller: Caller) =>
  <A, E>(
    fn: (
      by: Writer,
    ) => Effect.Effect<
      A,
      E,
      RequestIdentity | ActionJournal | RunRegistry | WorkRead | WorkWrite | FeedDeps
    >,
  ) =>
    writer({ requestId: crypto.randomUUID(), caller, readOnly: false }).pipe(
      Effect.flatMap(fn),
      Effect.provideService(RequestIdentity, {
        requestId: crypto.randomUUID(),
        caller,
        readOnly: false,
      }),
      Effect.provide(host.ctx),
    );
const admission = (id: string, key: string, input: Record<string, unknown>): ActionAdmission => ({
  id,
  key,
  target: { kind: "document", key: DOC, fence },
  input,
});
const attempts = (host: Host, commandId: string) =>
  Context.get(host.ctx, AuthorityDb)
    .read((db) =>
      db
        .select({
          id: peDbSchema.opAttempt.id,
          kind: peDbSchema.opAttempt.kind,
          state: peDbSchema.opAttempt.state,
          evidence: peDbSchema.opAttempt.evidenceSha,
          dispatched: peDbSchema.opAttempt.dispatchedMs,
        })
        .from(peDbSchema.opAttempt)
        .where(eq(peDbSchema.opAttempt.commandId, commandId))
        .orderBy(peDbSchema.opAttempt.ord)
        .all(),
    )
    .pipe(Effect.orDie);
const refusal = <A>(effect: Effect.Effect<A, { readonly problem: string }>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.problem, onSuccess: () => "admitted" }));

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

        // Command A: step 1 held mid-flight in Revit, step 2 queued in the journal.
        const admittedA = yield* asWrite(
          host,
          turn,
        )((by) => journal.admit(admission("act-a", "test.pair", { n: 1 }), by));
        expect(admittedA.state).toBe("running");
        const stepA1 = admittedA.steps[0]!.id;
        const held = yield* host.controls.revit.holdOp(stepA1);
        yield* Deferred.await(held.started);
        // Command B: stamped, then waiting behind A in the session's serial slot.
        const admittedB = yield* asWrite(
          host,
          turn,
        )((by) => journal.admit(admission("act-b", "duct.size", { n: 2 }), by));
        const waitA = yield* Effect.forkChild(journal.wait("act-a"));
        const waitB = yield* Effect.forkChild(journal.wait("act-b"));
        // Let B's runner stamp its step and reach the Fleet's slot (where it waits behind A).
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        // Stop: returns only after every step of the run was signalled through `RevitFleet.cancel`.
        yield* runs.apply({ type: "stop-requested", thread: "t-1", turn: "turn-1" });
        expect(host.cancels).toContain(stepA1);
        expect(host.cancels).toContain(admittedB.steps[0]!.id);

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
        expect(host.controls.revit.executionCount(SESSION, admittedB.steps[0]!.id)).toBe(0);

        // After Stop: no new action, no Work write, no retirement from that turn.
        expect(
          yield* refusal(
            asWrite(
              host,
              turn,
            )((by) => journal.admit(admission("act-c", "duct.size", { n: 3 }), by)),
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
        expect(
          yield* refusal(
            asWrite(
              host,
              turn,
            )((by) => work.retire(familiesWork, { consumedAt: 0, paths: [], receiptId: "r" }, by)),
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

      const admitted = yield* asWrite(
        host,
        sub,
      )((by) => journal.admit(admission("sub-1", "duct.size", { n: 1 }), by));
      const held = yield* host.controls.revit.holdOp(admitted.steps[0]!.id);
      yield* Deferred.await(held.started);
      const waiting = yield* Effect.forkChild(journal.wait("sub-1"));

      // Stop arrives through the verifier's lifecycle stream, as in production.
      yield* host.controls.principal.emitRun({ type: "stop-requested", ...parent });
      for (let i = 0; i < 50 && !host.cancels.length; i++) yield* Effect.yieldNow;
      expect(host.cancels).toEqual([admitted.steps[0]!.id]);
      yield* held.release();
      expect((yield* Fiber.join(waiting)).state).toBe("cancelled");

      expect(
        yield* refusal(
          asWrite(host, sub)((by) => journal.admit(admission("sub-2", "duct.size", { n: 2 }), by)),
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
        const admitted = yield* me((by) =>
          journal.admit(
            admission("fam-1", "families.apply", { consumedAt: 1, families: ["A", "B", "C"] }),
            by,
          ),
        );
        expect(admitted.retirements).toBe("undecided");
        const held = yield* host.controls.revit.holdOp(admitted.steps[0]!.id);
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

  effectTest(
    "4. A write lost mid-flight stays open, and reconcile settles it from opState without re-sending",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        const admitted = yield* asWrite(
          host,
          human,
        )((by) => journal.admit(admission("lost-1", "sheet.create", { n: 1 }), by));
        const step = admitted.steps[0]!.id;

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
        host.forged.add("sheet.forged");
        const second = yield* asWrite(
          host,
          human,
        )((by) => journal.admit(admission("forged-1", "sheet.forged", { n: 9 }), by));
        const doubted = yield* journal.wait("forged-1");
        expect(doubted.state).toBe("unknown");
        expect((yield* attempts(host, "forged-1"))[0]).toMatchObject({
          state: "open",
          evidence: null,
        });
        yield* journal.reconcile();
        expect((yield* journal.wait("forged-1")).state).toBe("succeeded");
        expect(host.controls.revit.executionCount(SESSION, second.steps[0]!.id)).toBe(1);

        // Replaying the same id + intent returns the stored row; a different intent is refused.
        const replay = yield* asWrite(
          host,
          human,
        )((by) => journal.admit(admission("lost-1", "sheet.create", { n: 1 }), by));
        expect(replay.state).toBe("succeeded");
        expect(
          yield* refusal(
            asWrite(
              host,
              human,
            )((by) => journal.admit(admission("lost-1", "sheet.create", { n: 2 }), by)),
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
        Context.get(a.ctx, ActionJournal).admit(admission("x-1", "duct.size", { n: 1 }), by),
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
        Context.get(b.ctx, ActionJournal).admit(admission("x-2", "duct.size", { n: 2 }), by),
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
        const admitted = yield* asWrite(
          host,
          human,
        )((by) => journal.admit(admission("race-1", "duct.race", {}), by));
        const step = admitted.steps[0]!.id;
        const held = yield* host.controls.revit.holdOp(step);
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
      const admitted = yield* asWrite(
        host,
        turn,
      )((by) => journal.admit(admission("late-1", "duct.size", { n: 1 }), by));
      const held = yield* host.controls.revit.holdOp(admitted.steps[0]!.id);
      yield* Deferred.await(held.started);
      const waiting = yield* Effect.forkChild(journal.wait("late-1"));

      // A later door crossing verifies the same turn with Stop already asked.
      yield* runs.open(run, [], true);
      expect(host.cancels).toEqual([admitted.steps[0]!.id]);
      yield* held.release();
      expect((yield* Fiber.join(waiting)).state).toBe("cancelled");
      expect(
        yield* refusal(
          asWrite(
            host,
            turn,
          )((by) => journal.admit(admission("late-2", "duct.size", { n: 2 }), by)),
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
        const admitted = yield* asWrite(
          host,
          human,
        )((by) => journal.admit(admission("cli-1", "cli.pack", { n: 3 }), by));
        const step = admitted.steps[0]!.id;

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
            journal.admit(
              {
                id: "nosession-1",
                key: "duct.size",
                target: { kind: "session", session: "" },
                input: { n: 1 },
              },
              by,
            ),
          ),
        ),
      ).toBe("target.no-session");
      expect(sent).toBe(false);
      expect(yield* as(host, human)(journal.read({ id: "nosession-1" }))).toEqual([]);
    }),
  );
});
