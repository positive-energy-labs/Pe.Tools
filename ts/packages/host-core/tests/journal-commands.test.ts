/**
 * Gate 3 for `ActionJournal.execute`: a typed `Command` bound, admitted, run on a journal-owned
 * fiber, recovered and retired, on real `:memory:` SQLite (the desktop pe.db DDL and triggers) and
 * the in-memory Revit wire (`journal-harness.ts`). No mocks: every command below is a real
 * `Command` whose run sends real steps through the journal's `StepRunner`.
 */
import { Context, Deferred, Effect, Fiber } from "effect";
import { describe, expect } from "vite-plus/test";
import type { Claim, WorkKey } from "@pe/host-contracts/agent";
import type { Writer } from "../src/index.ts";
import {
  ActionJournal,
  Refused,
  RunRegistry,
  WorkRead,
  WorkWrite,
  type Command,
  type CommandRetirementPlan,
  type HeldActionKind,
} from "../src/services.ts";
import { effectTest } from "./effect-test.ts";
import {
  as,
  asWrite,
  attempts,
  bootHost,
  DOC,
  fence,
  human,
  journalRows,
  pea,
  refusal,
  SESSION,
  type Host,
} from "./journal-harness.ts";

/* ── Commands ──────────────────────────────────────────────────────────────────────────────── */

const familiesWork: WorkKey = { binding: "document", route: "families", target: DOC };
const cells = (...names: string[]) => names.map((name) => ["cells", name]);

/** `rids`: the request ids its native steps use, so a test can hold or fault one on the wire. */
interface Input {
  readonly rids: ReadonlyArray<string>;
  readonly claims?: ReadonlyArray<Claim>;
  readonly n?: number;
}
interface Prepared {
  readonly input: Input;
  readonly plan: CommandRetirementPlan | null;
}
interface Options {
  readonly held?: HeldActionKind;
  /** Bind declares a retirement plan over every family cell in Work, consumed at its revision. */
  readonly retire?: boolean;
  /** Per-family override: retire only the families the op's result names. */
  readonly perFamily?: boolean;
  readonly recover?: boolean;
  /** Run refuses before sending any step. */
  readonly refuseFirst?: boolean;
  /** Run sends every step whatever the last one answered: only the journal can stop it. */
  readonly pressOn?: boolean;
}
const refuse = (problem: string, message: string) => new Refused({ problem, message, status: 422 });

/** A real typed command: one native step per request id, in order, on the test session. */
const makeCommand = (key: string, options: Options = {}) => {
  const calls = { bind: 0, run: 0, recover: 0 };
  const confirmed = (plan: CommandRetirementPlan | null, result: unknown) =>
    options.perFamily && plan
      ? {
          confirmedRetirement: {
            ...plan,
            paths: cells(...((result as { families?: string[] }).families ?? [])),
          },
        }
      : {};
  const command: Command<Input, Prepared> = {
    key,
    bind: (input) =>
      Effect.gen(function* () {
        calls.bind++;
        const plan = options.retire
          ? {
              key: familiesWork,
              consumedAt: (yield* (yield* WorkRead).get(familiesWork)).revision,
              paths: cells("a", "b", "c"),
            }
          : null;
        return {
          prepared: { input, plan },
          claims: input.claims ?? [],
          consumes: [],
          footprint: [],
          target: { kind: "document", key: DOC, fence },
          ...(options.held && {
            held: { kind: options.held, message: "This act is the person's to release." },
          }),
          retire: plan,
        };
      }),
    run: (prepared, step) =>
      Effect.gen(function* () {
        calls.run++;
        if (options.refuseFirst) return yield* refuse("test.refused", "Refused before any step");
        let result: unknown = null;
        for (const rid of prepared.input.rids) {
          const sent = yield* step.native({
            key: `${key}.op`,
            sessionId: SESSION,
            body: { n: prepared.input.n ?? 0 },
            target: { key: DOC, fence },
            requestId: rid,
          });
          if (options.pressOn) continue;
          // An uncertain answer is the journal's to settle: the run reports what it knows.
          if (sent.outcome.kind === "unknown") return {};
          if (sent.outcome.kind !== "succeeded")
            return yield* refuse(`test.${sent.outcome.kind}`, "The op did not succeed");
          result = sent.outcome.result;
        }
        return { result, ...confirmed(prepared.plan, result) };
      }),
    ...(options.recover && {
      recover: (prepared, recovery) =>
        Effect.gen(function* () {
          calls.recover++;
          const read = yield* recovery.opState(SESSION, prepared.input.rids[0]!);
          if (read.outcome.kind !== "succeeded")
            return yield* refuse("test.unrecovered", "Recovery could not confirm the op");
          return { result: read.outcome.result, ...confirmed(prepared.plan, read.outcome.result) };
        }),
    }),
  };
  return { command, calls };
};

/* ── Helpers ───────────────────────────────────────────────────────────────────────────────── */

const execute = (
  host: Host,
  command: Command<Input, Prepared>,
  input: Input,
  options?: { readonly id?: string; readonly wait?: boolean; readonly intentSha?: never },
  caller = human,
) =>
  asWrite(
    host,
    caller,
  )((by: Writer) => Context.get(host.ctx, ActionJournal).execute(command, input, by, options));
const refused = (effect: Effect.Effect<unknown, Refused>) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ problem, status, message }) => ({ problem, status, message })),
  );
const seedWork = (host: Host) =>
  asWrite(
    host,
    human,
  )((by) =>
    Context.get(host.ctx, WorkWrite).put(
      familiesWork,
      { doc: { cells: { a: 1, b: 2, c: 3 } }, expectedRevision: 0 },
      by,
    ),
  );
const workDoc = (host: Host) =>
  as(
    host,
    human,
  )(Context.get(host.ctx, WorkRead).get(familiesWork)).pipe(Effect.map(({ doc }) => doc));
const settleWire = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
});

/* ── Tests ─────────────────────────────────────────────────────────────────────────────────── */

describe("ActionJournal.execute on in-process hosts", () => {
  effectTest(
    "1. Held synchronize and discard acts are refused 409 before any row, run, or Revit call",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const before = yield* journalRows(host);
        for (const kind of ["synchronize", "discard"] as const) {
          const { command, calls } = makeCommand(`held.${kind}`, { held: kind });
          const answer = yield* refused(
            execute(host, command, { rids: [`held-${kind}`] }, { id: `held-${kind}` }),
          );
          expect(answer).toMatchObject({ problem: "action.held", status: 409 });
          expect(answer.message).toContain(kind);
          expect(answer.message).toContain("the person's to release");
          expect(calls).toEqual({ bind: 1, run: 0, recover: 0 });
          expect(host.controls.revit.executionCount(SESSION, `held-${kind}`)).toBe(0);
        }
        expect(yield* journalRows(host)).toEqual(before);
        expect(host.sent).toEqual([]);
        expect(host.reads).toEqual([]);
      }),
  );

  effectTest(
    "2. Admission guards: a stopped run and a discarded journal are refused with no row",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const runs = Context.get(host.ctx, RunRegistry);
        const { command, calls } = makeCommand("guarded");
        const run = { thread: "t-1", turn: "turn-1" };
        yield* runs.open(run, [], false);
        const turn = pea(run.thread, run.turn);
        const before = yield* journalRows(host);

        // A Pea turn stopped after its Writer was minted: run admission reads the run book in the
        // admission transaction itself.
        const stopped = yield* asWrite(
          host,
          turn,
        )((by) =>
          runs.apply({ type: "stop-requested", ...run }).pipe(
            Effect.andThen(
              Context.get(host.ctx, ActionJournal).execute(command, { rids: ["g-1"] }, by, {
                id: "g-1",
              }),
            ),
            Effect.flip,
          ),
        );
        expect(stopped.problem).toBe("run.stopped");

        yield* host.controls.authority.setFence({ open: false, reason: "pe.db was discarded" });
        expect(
          yield* refused(execute(host, command, { rids: ["g-2"] }, { id: "g-2" })),
        ).toMatchObject({ problem: "journal.discarded", status: 409 });

        expect(calls.run).toBe(0);
        expect(yield* journalRows(host)).toEqual(before);
        expect(host.sent).toEqual([]);
      }),
  );

  effectTest(
    "3. A session-slot claim excludes while its holder runs and frees once it terminates",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const { command } = makeCommand("slot");
        const slot: Claim = { kind: "session-slot", selector: { year: 2026 } };
        const held = yield* host.controls.revit.holdOp("slot-a");
        const a = yield* execute(
          host,
          command,
          { rids: ["slot-a"], claims: [slot] },
          { id: "slot-a", wait: false },
        );
        expect(a.state).toBe("running");
        expect(a.claims).toEqual([slot]);
        yield* Deferred.await(held.started);

        const rows = yield* journalRows(host);
        const conflict = yield* refused(
          execute(host, command, { rids: ["slot-b"], claims: [slot] }, { id: "slot-b" }),
        );
        expect(conflict).toMatchObject({ problem: "action.claimed", status: 409 });
        expect(conflict.message).toContain("slot-a");
        expect(yield* journalRows(host)).toEqual(rows);
        expect(host.sent).not.toContain("slot-b");
        // Another selector is another slot (admitted; its op queues behind A in the session's serial slot).
        const other = yield* execute(
          host,
          command,
          { rids: ["slot-c"], claims: [{ kind: "session-slot", selector: { year: 2025 } }] },
          { id: "slot-c", wait: false },
        );
        expect(other.state).toBe("running");

        yield* held.release();
        expect((yield* journal.wait("slot-a")).state).toBe("succeeded");
        expect((yield* journal.wait("slot-c")).state).toBe("succeeded");
        const after = yield* execute(
          host,
          command,
          { rids: ["slot-d"], claims: [slot] },
          { id: "slot-d" },
        );
        expect(after.state).toBe("succeeded");
      }),
  );

  effectTest(
    "4. A receipt claim burns once dispatched: refused after success or a dispatched failure, freed by an unsent refusal",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const { command } = makeCommand("plan.apply");
        const plan = (id: string): Claim => ({ kind: "receipt", id });

        // While its holder runs, the plan is claimed.
        const held = yield* host.controls.revit.holdOp("p1-a");
        yield* execute(
          host,
          command,
          { rids: ["p1-a"], claims: [plan("plan-1")] },
          { id: "p1-a", wait: false },
        );
        yield* Deferred.await(held.started);
        expect(
          yield* refused(
            execute(host, command, { rids: ["p1-b"], claims: [plan("plan-1")] }, { id: "p1-b" }),
          ),
        ).toMatchObject({ problem: "action.claimed", status: 409 });
        yield* held.release();
        expect((yield* journal.wait("p1-a")).state).toBe("succeeded");

        // After its holder succeeded, the plan stays spent: single use.
        const rows = yield* journalRows(host);
        const spent = yield* refused(
          execute(host, command, { rids: ["p1-c"], claims: [plan("plan-1")] }, { id: "p1-c" }),
        );
        expect(spent).toMatchObject({ problem: "action.receipt-consumed", status: 409 });
        expect(spent.message).toContain("p1-a");
        expect(yield* journalRows(host)).toEqual(rows);
        expect(host.controls.revit.executionCount(SESSION, "p1-c")).toBe(0);

        // A failure that reached Revit spends the plan too.
        const failing = yield* host.controls.revit.holdOp("p2-a");
        yield* execute(
          host,
          command,
          { rids: ["p2-a"], claims: [plan("plan-2")] },
          { id: "p2-a", wait: false },
        );
        yield* Deferred.await(failing.started);
        yield* failing.release({ verdict: "failed" });
        expect((yield* journal.wait("p2-a")).state).toBe("failed");
        expect(
          yield* refused(
            execute(host, command, { rids: ["p2-b"], claims: [plan("plan-2")] }, { id: "p2-b" }),
          ),
        ).toMatchObject({ problem: "action.receipt-consumed" });

        // A run refused before sending anything gives the token back.
        const unsent = makeCommand("plan.apply", { refuseFirst: true }).command;
        const refusedRun = yield* execute(
          host,
          unsent,
          { rids: [], claims: [plan("plan-3")] },
          { id: "p3-a" },
        );
        expect(refusedRun).toMatchObject({ state: "failed", notDispatched: true, status: 422 });
        const reused = yield* execute(
          host,
          command,
          { rids: ["p3-b"], claims: [plan("plan-3")] },
          { id: "p3-b" },
        );
        expect(reused.state).toBe("succeeded");
      }),
  );

  effectTest(
    "5. Intent dedupe: the same id and intent replays the stored row; another intent is refused",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const { command, calls } = makeCommand("dedupe");
        const first = yield* execute(host, command, { rids: ["dup-1"], n: 1 }, { id: "dup-1" });
        expect(first.state).toBe("succeeded");
        const rows = yield* journalRows(host);

        const replay = yield* execute(host, command, { rids: ["dup-1"], n: 1 }, { id: "dup-1" });
        expect(replay).toEqual(first);
        expect(calls).toEqual({ bind: 1, run: 1, recover: 0 });
        expect(yield* journalRows(host)).toEqual(rows);
        expect(host.sent.filter((rid) => rid === "dup-1")).toHaveLength(1);
        expect(host.controls.revit.executionCount(SESSION, "dup-1")).toBe(1);

        expect(
          yield* refused(execute(host, command, { rids: ["dup-1"], n: 2 }, { id: "dup-1" })),
        ).toMatchObject({ problem: "action.id-reused", status: 409 });
        expect(calls.bind).toBe(1);
        expect(yield* journalRows(host)).toEqual(rows);
      }),
  );

  effectTest(
    "6. A reply lost after Revit admitted the op is recovered by opState, never re-sent",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        yield* seedWork(host);
        const { command, calls } = makeCommand("lost", { recover: true, retire: true });
        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        const done = yield* execute(host, command, { rids: ["lost-1"] }, { id: "lost-1" });

        expect(done).toMatchObject({
          state: "succeeded",
          result: { echoedKey: "lost.op", recovered: true },
        });
        expect(calls).toEqual({ bind: 1, run: 1, recover: 1 });
        expect(host.sent).toEqual(["lost-1"]);
        expect(host.reads).toEqual(["lost-1"]);
        expect(host.controls.revit.executionCount(SESSION, "lost-1")).toBe(1);
        const [row] = yield* attempts(host, "lost-1");
        expect(row).toMatchObject({ kind: "native", state: "succeeded" });
        expect(row!.evidence).toMatch(/^[0-9a-f]{64}$/);
        expect(yield* workDoc(host)).toEqual({ cells: {} });
      }),
  );

  effectTest(
    "7. Without recover, an uncertain step parks the action unknown until reconcile reads opState",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        yield* seedWork(host);
        const { command, calls } = makeCommand("parked", { retire: true });
        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        const parked = yield* execute(host, command, { rids: ["park-1"] }, { id: "park-1" });

        // Unknown retires nothing and stays undecided.
        expect(parked).toMatchObject({ state: "unknown", retirements: "undecided" });
        expect((yield* attempts(host, "park-1"))[0]).toMatchObject({
          state: "open",
          evidence: null,
        });
        expect(yield* workDoc(host)).toEqual({ cells: { a: 1, b: 2, c: 3 } });
        expect(host.reads).toEqual([]);

        yield* journal.reconcile();
        const settled = yield* journal.wait("park-1");
        expect(settled.state).toBe("succeeded");
        expect(settled.retirements).toEqual([
          { work: familiesWork, route: "families", paths: cells("a", "b", "c") },
        ]);
        expect(yield* workDoc(host)).toEqual({ cells: {} });
        expect(host.reads).toEqual(["park-1"]);
        expect(host.sent).toEqual(["park-1"]);
        expect(host.controls.revit.executionCount(SESSION, "park-1")).toBe(1);
        expect(calls).toEqual({ bind: 1, run: 1, recover: 0 });

        // Settled: a second reconcile reads nothing more.
        yield* journal.reconcile();
        expect(host.reads).toEqual(["park-1"]);
      }),
  );

  effectTest(
    "8. Retirement: only a confirmed success retires, only unmoved cells, per family when the run says",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const work = Context.get(host.ctx, WorkWrite);
        const seed = { cells: { a: 1, b: 2, c: 3 } };
        const reseed = asWrite(
          host,
          human,
        )((by) =>
          Effect.gen(function* () {
            const { revision } = yield* as(
              host,
              human,
            )(Context.get(host.ctx, WorkRead).get(familiesWork));
            yield* work.put(familiesWork, { doc: seed, expectedRevision: revision }, by);
          }),
        );
        yield* seedWork(host);

        // Declarative: an edit to `b` after bind survives; `a` and `c` retire.
        const declarative = makeCommand("families.apply", { retire: true }).command;
        const held = yield* host.controls.revit.holdOp("ret-1");
        yield* execute(host, declarative, { rids: ["ret-1"] }, { id: "ret-1", wait: false });
        yield* Deferred.await(held.started);
        const { revision } = yield* as(
          host,
          human,
        )(Context.get(host.ctx, WorkRead).get(familiesWork));
        yield* asWrite(
          host,
          human,
        )((by) =>
          work.put(
            familiesWork,
            { doc: { cells: { a: 1, b: 20, c: 3 } }, expectedRevision: revision },
            by,
          ),
        );
        yield* held.release();
        const applied = yield* journal.wait("ret-1");
        expect(applied.state).toBe("succeeded");
        expect(yield* workDoc(host)).toEqual({ cells: { b: 20 } });

        // Per family: the run's `confirmedRetirement` overrides the bound plan.
        yield* reseed;
        const perFamily = makeCommand("families.apply", { retire: true, perFamily: true }).command;
        const familyHold = yield* host.controls.revit.holdOp("ret-2");
        yield* execute(host, perFamily, { rids: ["ret-2"] }, { id: "ret-2", wait: false });
        yield* Deferred.await(familyHold.started);
        yield* familyHold.release({ result: { families: ["a"] } });
        const confirmed = yield* journal.wait("ret-2");
        expect(confirmed.retirements).toEqual([
          { work: familiesWork, route: "families", paths: cells("a") },
        ]);
        expect(yield* workDoc(host)).toEqual({ cells: { b: 2, c: 3 } });

        // A failed op retires nothing.
        yield* reseed;
        const failHold = yield* host.controls.revit.holdOp("ret-3");
        yield* execute(host, declarative, { rids: ["ret-3"] }, { id: "ret-3", wait: false });
        yield* Deferred.await(failHold.started);
        yield* failHold.release({ verdict: "failed" });
        expect(yield* journal.wait("ret-3")).toMatchObject({ state: "failed", retirements: [] });
        expect(yield* workDoc(host)).toEqual(seed);

        // A cancelled op retires nothing.
        const cancelHold = yield* host.controls.revit.holdOp("ret-4");
        yield* execute(host, declarative, { rids: ["ret-4"] }, { id: "ret-4", wait: false });
        yield* Deferred.await(cancelHold.started);
        yield* asWrite(host, human)((by) => journal.cancel("ret-4", by));
        yield* cancelHold.release();
        expect(yield* journal.wait("ret-4")).toMatchObject({ state: "cancelled", retirements: [] });
        expect(yield* workDoc(host)).toEqual(seed);

        // An op whose fate is unknown retires nothing.
        host.controls.revit.failNextExchange(SESSION, "uncertain");
        const unknown = yield* execute(host, declarative, { rids: ["ret-5"] }, { id: "ret-5" });
        expect(unknown).toMatchObject({ state: "unknown", retirements: "undecided" });
        expect(yield* workDoc(host)).toEqual(seed);

        // A succeeded command with no plan records none.
        const plain = yield* execute(
          host,
          makeCommand("plain").command,
          { rids: ["ret-6"] },
          {
            id: "ret-6",
          },
        );
        expect(plain).toMatchObject({ state: "succeeded", retirements: "none" });
      }),
  );

  effectTest(
    "9. Cancel signals the in-flight step and blocks the next one; the action survives its caller",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const { command } = makeCommand("pair");

        // A caller interrupted mid-flight does not abort the action: the journal owns the run.
        const firstHold = yield* host.controls.revit.holdOp("own-1");
        const caller = yield* Effect.forkChild(
          execute(host, command, { rids: ["own-1", "own-2"] }, { id: "own" }),
        );
        yield* Deferred.await(firstHold.started);
        yield* Fiber.interrupt(caller);
        yield* firstHold.release();
        const owned = yield* journal.wait("own");
        expect(owned.state).toBe("succeeded");
        expect(owned.steps.map((step) => step.id)).toEqual(["own-1", "own-2"]);
        expect(host.controls.revit.executionCount(SESSION, "own-2")).toBe(1);

        // Cancel: the in-flight step is signalled through `RevitFleet.cancel`; the journal refuses
        // the next step although the run presses on.
        const stubborn = makeCommand("pair", { pressOn: true }).command;
        const held = yield* host.controls.revit.holdOp("cx-1");
        const waiting = yield* Effect.forkChild(
          execute(host, stubborn, { rids: ["cx-1", "cx-2"] }, { id: "cx" }),
        );
        yield* Deferred.await(held.started);
        const cancelled = yield* asWrite(host, human)((by) => journal.cancel("cx", by));
        expect(cancelled.signalled).toBe(true);
        expect(cancelled.receipt.state).toBe("running");
        expect(host.cancels).toContain("cx-1");
        yield* held.release();
        const done = yield* Fiber.join(waiting);
        expect(done).toMatchObject({ state: "cancelled", cancellationRequested: true });
        expect(done.steps.map((step) => [step.id, step.state])).toEqual([["cx-1", "cancelled"]]);
        expect(host.sent).not.toContain("cx-2");
        expect(host.controls.revit.executionCount(SESSION, "cx-2")).toBe(0);
        const [row] = yield* attempts(host, "cx");
        expect(row).toMatchObject({ state: "cancelled" });
        expect(row!.evidence).toMatch(/^[0-9a-f]{64}$/);
      }),
  );

  effectTest(
    "10. Stop reaches an executing run: its step is cancelled in Revit and its next step refused",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const runs = Context.get(host.ctx, RunRegistry);
        const run = { thread: "t-1", turn: "turn-1" };
        yield* runs.open(run, [], false);
        const { command } = makeCommand("pair", { pressOn: true });
        const held = yield* host.controls.revit.holdOp("stop-1");
        const admitted = yield* execute(
          host,
          command,
          { rids: ["stop-1", "stop-2"] },
          { id: "stop", wait: false },
          pea(run.thread, run.turn),
        );
        expect(admitted.state).toBe("running");
        yield* Deferred.await(held.started);
        yield* runs.apply({ type: "stop-requested", ...run });
        expect(host.cancels).toEqual(["stop-1"]);
        yield* held.release();
        expect((yield* journal.wait("stop")).state).toBe("cancelled");
        expect(host.sent).toEqual(["stop-1"]);
        expect(
          yield* refusal(
            execute(
              host,
              command,
              { rids: ["stop-3"] },
              { id: "stop-3" },
              pea(run.thread, run.turn),
            ),
          ),
        ).toBe("run.stopped");
      }),
  );

  effectTest(
    "11. wait:false returns the admitted running row; wait resolves the terminal one",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const { command } = makeCommand("later");
        const held = yield* host.controls.revit.holdOp("later-1");
        const admitted = yield* execute(
          host,
          command,
          { rids: ["later-1"] },
          { id: "later", wait: false },
        );
        expect(admitted).toMatchObject({ id: "later", key: "later", state: "running", steps: [] });
        yield* Deferred.await(held.started);
        yield* settleWire;
        const [running] = yield* as(host, human)(journal.read({ id: "later" }));
        expect(running!.steps).toMatchObject([{ id: "later-1", state: "running" }]);
        expect((yield* attempts(host, "later"))[0]).toMatchObject({ state: "dispatched" });
        yield* held.release();
        const done = yield* journal.wait("later");
        expect(done).toMatchObject({ state: "succeeded", result: { echoedKey: "later.op" } });
      }),
  );

  effectTest(
    "12. A contributed step with no registered runner is refused 422 and writes no attempt row",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const command: Command<Input, null> = {
          key: "absent.run",
          bind: () => Effect.succeed({ prepared: null, claims: [], consumes: [], footprint: [] }),
          run: (_prepared, step) =>
            step
              .contributed({ kind: "<absent>", key: "absent.op", input: {}, requestId: "abs-1" })
              .pipe(Effect.as({})),
        };
        const done = yield* asWrite(
          host,
          human,
        )((by) =>
          Context.get(host.ctx, ActionJournal).execute(command, { rids: [] }, by, { id: "abs" }),
        );
        expect(done).toMatchObject({
          state: "failed",
          status: 422,
          notDispatched: true,
          steps: [],
          error: expect.stringContaining("<absent>"),
        });
        expect(yield* attempts(host, "abs")).toEqual([]);
        expect((yield* journalRows(host)).opAttempt).toBe(0);
      }),
  );
});
