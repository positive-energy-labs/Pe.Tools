/**
 * Gate 3 for `ActionJournal.execute`: a typed `Command` bound, admitted, run on a journal-owned
 * fiber, recovered and retired, on real `:memory:` SQLite (the desktop pe.db DDL and triggers) and
 * the in-memory Revit wire (`journal-harness.ts`). No mocks: every command below is a real
 * `Command` whose run sends real steps through the journal's `StepRunner`.
 */
import { eq, sql } from "drizzle-orm";
import { Context, Deferred, Effect, Fiber } from "effect";
import { describe, expect } from "vite-plus/test";
import type { Claim, WorkKey } from "@pe/host-contracts/agent";
import { AuthorityDb, defineWorkWrite, valueHashOf, type Writer } from "../src/index.ts";
import { valueAt } from "../src/journal/json.ts";
import {
  ActionJournal,
  Refused,
  RunRegistry,
  WorkRead,
  WorkWrite,
  type Command,
  type ConfirmationToken,
  type HeldActionKind,
  type StepRunner,
} from "../src/services.ts";
import { effectTest } from "./effect-test.ts";
import { peDbSchema } from "./in-memory-layer.ts";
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
  restart,
  session,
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
  readonly tokens: ReadonlyArray<ConfirmationToken>;
}
interface Options {
  readonly held?: HeldActionKind;
  /** Bind mints tokens for the staged family cells at the read revision. */
  readonly retire?: boolean;
  /** Retire only the families the op's result names. */
  readonly perFamily?: boolean;
  readonly recover?: boolean;
  /** Run refuses before sending any step. */
  readonly refuseFirst?: boolean;
  /** Run sends every step whatever the last one answered: only the journal can stop it. */
  readonly pressOn?: boolean;
  /** Run catches a refused step, notes its problem here, and carries on as if nothing happened. */
  readonly swallowed?: string[];
  /** Select or tamper with the supplied tokens before the journal verifies them. */
  readonly confirm?: (tokens: ReadonlyArray<ConfirmationToken>) => ReadonlyArray<ConfirmationToken>;
  /** After the first step the run says so, then waits for `resume` (never: a run still going). */
  readonly pause?: {
    readonly reached: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  /** Bind waits on this gate, so two executes can both pass the replay pre-check first. */
  readonly bindGate?: Deferred.Deferred<void>;
  /** Hands the run's `StepRunner` out, so a test can call it after the action settled. */
  readonly capture?: (step: StepRunner) => void;
  /** After its steps the run interrupts itself instead of returning. */
  readonly interruptAfter?: boolean;
}
const refuse = (problem: string, message: string) => new Refused({ problem, message, status: 422 });

/** A real typed command: one native step per request id, in order, on the test session. */
const makeCommand = (key: string, options: Options = {}) => {
  const calls = { bind: 0, run: 0, recover: 0 };
  const confirmations = (
    tokens: ReadonlyArray<ConfirmationToken>,
    stepId: string,
    result: unknown,
  ) => {
    const families = (result as { families?: string[] } | null)?.families ?? [];
    const selected = options.confirm
      ? options.confirm(tokens)
      : options.perFamily
        ? tokens.filter((token) => families.includes(String(token.path[1])))
        : tokens;
    return selected.map((token) => ({ token, evidence: { kind: "op-attempt" as const, stepId } }));
  };
  const command = defineWorkWrite<Input, Prepared>(
    { key },
    {
      bind: (input, { mintConfirmation }) =>
        Effect.gen(function* () {
          calls.bind++;
          if (options.bindGate) yield* Deferred.await(options.bindGate);
          const tokens = [];
          if (options.retire) {
            const { doc, revision } = yield* (yield* WorkRead).get(familiesWork);
            for (const path of cells("a", "b", "c")) {
              tokens.push(
                mintConfirmation({
                  work: familiesWork,
                  consumedAt: revision,
                  path,
                  valueHash: valueHashOf(valueAt(doc, path)),
                }),
              );
            }
          }
          return {
            prepared: { input, tokens },
            claims: input.claims ?? [],
            consumes: [],
            footprint: [],
            target: { kind: "document", key: DOC, fence },
            ...(options.held && {
              held: { kind: options.held, message: "This act is the person's to release." },
            }),
          };
        }),
      run: (prepared, step) =>
        Effect.gen(function* () {
          calls.run++;
          options.capture?.(step);
          if (options.refuseFirst) return yield* refuse("test.refused", "Refused before any step");
          let result: unknown = null;
          let stepId: string | undefined;
          for (const [i, rid] of prepared.input.rids.entries()) {
            if (i === 1 && options.pause) {
              yield* Deferred.succeed(options.pause.reached, undefined);
              yield* Deferred.await(options.pause.resume);
            }
            const native = step.native({
              key: `${key}.op`,
              sessionId: SESSION,
              body: { n: prepared.input.n ?? 0 },
              target: { key: DOC, fence },
              requestId: rid,
            });
            const swallowed = options.swallowed;
            const sent = swallowed
              ? yield* native.pipe(
                  Effect.catch((refusal) =>
                    Effect.sync(() => void swallowed.push(refusal.problem)).pipe(Effect.as(null)),
                  ),
                )
              : yield* native;
            // A one-step run pauses after its step, whatever the step answered.
            if (options.pause && prepared.input.rids.length === 1) {
              yield* Deferred.succeed(options.pause.reached, undefined);
              yield* Deferred.await(options.pause.resume);
            }
            if (!sent || options.pressOn) continue;
            // This all-or-nothing fixture can name its attempt while the outcome is unknown.
            // The journal only accepts the confirmations after that exact attempt succeeds.
            if (sent.outcome.kind === "unknown")
              return { confirmedTokens: confirmations(prepared.tokens, sent.stepId, null) };
            if (sent.outcome.kind !== "succeeded")
              return yield* refuse(`test.${sent.outcome.kind}`, "The op did not succeed");
            result = sent.outcome.result;
            stepId = sent.stepId;
          }
          if (options.interruptAfter) return yield* Effect.interrupt;
          return {
            result,
            confirmedTokens:
              stepId && !options.swallowed ? confirmations(prepared.tokens, stepId, result) : [],
          };
        }),
      ...(options.recover && {
        recover: (prepared, recovery) =>
          Effect.gen(function* () {
            calls.recover++;
            const read = yield* recovery.opState(SESSION, prepared.input.rids[0]!);
            if (read.outcome.kind !== "succeeded")
              return yield* refuse("test.unrecovered", "Recovery could not confirm the op");
            return {
              result: read.outcome.result,
              confirmedTokens: confirmations(
                prepared.tokens,
                prepared.input.rids[0]!,
                read.outcome.result,
              ),
            };
          }),
      }),
    },
  );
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

  effectTest("Historical plan metadata grants no retirement authority after reconcile", () =>
    Effect.gen(function* () {
      const host = yield* bootHost("host-a");
      const journal = Context.get(host.ctx, ActionJournal);
      const db = Context.get(host.ctx, AuthorityDb);
      const { command: commandRow } = peDbSchema;
      yield* seedWork(host);
      const { command } = makeCommand("parked", { retire: true });
      const id = "historical-retirement";
      host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
      expect(yield* execute(host, command, { rids: [id] }, { id })).toMatchObject({
        state: "unknown",
        retirements: "undecided",
      });

      // Use the retirement metadata written by the old admission code in the real SQLite row.
      yield* db.tx("test.historical-retirement", (tx) =>
        tx
          .update(commandRow)
          .set({
            receiptJson: sql`json_set(${commandRow.receiptJson}, '$.boundRetirement',
            json_object('mode', 'legacy-plan', 'admittedHomeWriteSeq', 0,
              'cells', json_array(), 'confirmed', json_array()))`,
          })
          .where(eq(commandRow.id, id))
          .run(),
      );
      yield* journal.reconcile();
      expect(yield* journal.wait(id)).toMatchObject({ state: "succeeded", retirements: "none" });
      expect((yield* attempts(host, id))[0]).toMatchObject({ state: "succeeded" });
      expect(yield* workDoc(host)).toEqual({ cells: { a: 1, b: 2, c: 3 } });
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

        // An edit to `b` after bind survives; confirmed `a` and `c` retire.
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

        // Per family: the run confirms only the token for a successful family.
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

        // A succeeded command with no bound cells records none.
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
        // The refused step stays on the receipt, never sent: blocked, not erased.
        expect(done.steps.map((step) => [step.id, step.state])).toEqual([
          ["cx-1", "cancelled"],
          ["cx-2", "cancelled"],
        ]);
        expect(done.steps[1]).toMatchObject({ notDispatched: true, status: 499 });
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
    "12. A contributed step with no registered runner is refused 422 and recorded as never sent",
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
          error: expect.stringContaining("<absent>"),
          steps: [{ id: "abs-1", via: "<absent>", state: "failed", notDispatched: true }],
        });
        expect(yield* attempts(host, "abs")).toEqual([
          { id: "abs-1", kind: "native", state: "refused", evidence: null, dispatched: null },
        ]);
      }),
  );

  effectTest(
    "13. P-050: a recovery read that cannot reach Revit leaves the step and action open, never unsent",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        yield* seedWork(host);
        const { command } = makeCommand("gone", { retire: true });
        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        expect((yield* execute(host, command, { rids: ["gone-1"] }, { id: "gone-1" })).state).toBe(
          "unknown",
        );

        // The session is gone: the `GET /op/:id` never leaves the host.
        yield* host.controls.revit.setRoster({ sessions: [], complete: true });
        yield* journal.reconcile();
        const still = (yield* as(host, human)(journal.read({ id: "gone-1" })))[0]!;
        expect(still).toMatchObject({ state: "unknown" });
        expect(still.steps[0]).toMatchObject({ state: "unknown" });
        expect(still.steps[0]).not.toHaveProperty("notDispatched");
        expect((yield* attempts(host, "gone-1"))[0]).toMatchObject({ state: "open" });
        expect(yield* workDoc(host)).toEqual({ cells: { a: 1, b: 2, c: 3 } });

        // Still in the open set: a reconnect settles it from the one recovery read.
        yield* host.controls.revit.addSession(session(SESSION));
        yield* journal.reconcile();
        expect(yield* journal.wait("gone-1")).toMatchObject({ state: "succeeded" });
        expect(host.reads).toEqual(["gone-1", "gone-1"]);
        expect(host.controls.revit.executionCount(SESSION, "gone-1")).toBe(1);
      }),
  );

  effectTest(
    "14. P-051: only bound, confirmed tokens retire cells of the exact Work and revision",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const work = Context.get(host.ctx, WorkWrite);
        const otherWork: WorkKey = { binding: "document", route: "rooms", target: DOC };
        const seed = { cells: { a: 1, b: 2, c: 3 }, notes: "keep" };
        const reseed = Effect.gen(function* () {
          const { revision } = yield* as(
            host,
            human,
          )(Context.get(host.ctx, WorkRead).get(familiesWork));
          yield* asWrite(
            host,
            human,
          )((by) => work.put(familiesWork, { doc: seed, expectedRevision: revision }, by));
        });
        yield* reseed;
        yield* asWrite(
          host,
          human,
        )((by) => work.put(otherWork, { doc: { cells: { a: 9 } }, expectedRevision: 0 }, by));
        const attempt = (id: string, retire: boolean, confirm: NonNullable<Options["confirm"]>) =>
          reseed.pipe(
            Effect.andThen(
              execute(
                host,
                makeCommand("families.apply", { retire, confirm }).command,
                { rids: [id] },
                { id },
              ),
            ),
          );

        // Another Work key: nothing retires, in either Work.
        const foreign = yield* attempt("nar-1", true, (tokens) => [
          { ...tokens[0]!, work: otherWork, valueHash: valueHashOf(9) },
        ]);
        expect(foreign).toMatchObject({ state: "succeeded", retirements: [] });
        expect(yield* workDoc(host)).toEqual(seed);
        expect(
          (yield* as(host, human)(Context.get(host.ctx, WorkRead).get(otherWork))).doc,
        ).toEqual({ cells: { a: 9 } });

        // A newer consumedAt (which would retire edits made after bind): nothing retires.
        const newer = yield* attempt("nar-2", true, (tokens) =>
          tokens.map((token) => ({ ...token, consumedAt: token.consumedAt + 5 })),
        );
        expect(newer).toMatchObject({ state: "succeeded", retirements: [] });
        expect(yield* workDoc(host)).toEqual(seed);

        // Only the genuine token retires its cell; out-of-scope paths and unconfirmed cells stay.
        const outside = yield* attempt("nar-3", true, ([a]) => [
          a!,
          { ...a!, path: ["cells", "z"] },
          { ...a!, path: ["notes"], valueHash: valueHashOf("keep") },
        ]);
        expect(outside.retirements).toEqual([
          { work: familiesWork, route: "families", paths: [["cells", "a"]] },
        ]);
        expect(yield* workDoc(host)).toEqual({ cells: { b: 2, c: 3 }, notes: "keep" });

        // A strict subset retires exactly those cells. Keep the unconfirmed token for the next run.
        let priorToken: ConfirmationToken | undefined;
        yield* attempt("nar-4", true, ([a, ...rest]) => {
          priorToken = a;
          return rest;
        });
        expect(yield* workDoc(host)).toEqual({ cells: { a: 1 }, notes: "keep" });

        // With no bound cells, even a genuine token from another admission retires nothing.
        expect(priorToken).toBeDefined();
        const unbound = yield* attempt("nar-5", false, () => [priorToken!]);
        expect(unbound).toMatchObject({ state: "succeeded", retirements: "none" });
        expect(yield* workDoc(host)).toEqual(seed);
      }),
  );

  effectTest(
    "15. P-052 + G8: Stop between steps; the run swallows the refusal; the action is incomplete and retires nothing",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const journal = Context.get(host.ctx, ActionJournal);
        const runs = Context.get(host.ctx, RunRegistry);
        yield* seedWork(host);
        const run = { thread: "t-1", turn: "turn-1" };
        yield* runs.open(run, [], false);
        const pause = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const swallowed: string[] = [];
        const { command } = makeCommand("families.apply", { retire: true, pause, swallowed });
        yield* execute(
          host,
          command,
          { rids: ["sw-1", "sw-2"] },
          { id: "sw", wait: false },
          pea(run.thread, run.turn),
        );
        yield* Deferred.await(pause.reached);
        // Step 1 landed. A run-level Stop arrives before step 2.
        yield* runs.apply({ type: "stop-requested", ...run });
        yield* Deferred.succeed(pause.resume, undefined);
        const done = yield* journal.wait("sw");

        // The run book named the Stop itself, and the run swallowed it and returned success.
        expect(swallowed).toEqual(["run.stopped"]);
        expect(done).toMatchObject({ state: "incomplete", retirements: [], result: null });
        expect(done.steps.map((step) => [step.id, step.state])).toEqual([
          ["sw-1", "succeeded"],
          ["sw-2", "cancelled"],
        ]);
        expect(done.steps[1]).toMatchObject({ notDispatched: true, status: 499 });
        expect(host.sent).toEqual(["sw-1"]);
        expect(host.controls.revit.executionCount(SESSION, "sw-2")).toBe(0);
        expect((yield* attempts(host, "sw"))[1]).toMatchObject({
          state: "cancelled",
          dispatched: null,
        });
        expect(yield* workDoc(host)).toEqual({ cells: { a: 1, b: 2, c: 3 } });
      }),
  );

  effectTest(
    "16. G3: two executes of one id racing past the replay pre-check run once; the second replays",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        const bindGate = yield* Deferred.make<void>();
        const { command, calls } = makeCommand("race", { bindGate });
        const a = yield* Effect.forkChild(
          execute(host, command, { rids: ["race-1"] }, { id: "race" }),
        );
        const b = yield* Effect.forkChild(
          execute(host, command, { rids: ["race-1"] }, { id: "race" }),
        );
        for (let i = 0; i < 50 && calls.bind < 2; i++) yield* Effect.yieldNow;
        expect(calls.bind).toBe(2);
        yield* Deferred.succeed(bindGate, undefined);
        const first = yield* Fiber.join(a);
        const second = yield* Fiber.join(b);
        expect(first).toMatchObject({ id: "race", state: "succeeded" });
        expect(second).toEqual(first);
        expect(calls.run).toBe(1);
        expect(host.sent).toEqual(["race-1"]);
        expect(host.controls.revit.executionCount(SESSION, "race-1")).toBe(1);
      }),
  );

  effectTest("17. G6: a step asked of a settled action is refused and never sent", () =>
    Effect.gen(function* () {
      const host = yield* bootHost("host-a");
      let captured: StepRunner | undefined;
      const { command } = makeCommand("late", { capture: (step) => void (captured = step) });
      expect((yield* execute(host, command, { rids: ["late-1"] }, { id: "late" })).state).toBe(
        "succeeded",
      );
      const rows = yield* journalRows(host);
      const late = yield* refused(
        captured!.native({
          key: "late.op",
          sessionId: SESSION,
          body: {},
          target: { key: DOC, fence },
          requestId: "late-2",
        }),
      );
      expect(late).toMatchObject({ problem: "action.settled", status: 409 });
      expect(host.sent).toEqual(["late-1"]);
      expect(yield* journalRows(host)).toEqual(rows);
    }),
  );

  effectTest(
    "18. F6: a run that interrupts itself after a step landed settles incomplete, never stuck running",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("host-a");
        yield* seedWork(host);
        const { command } = makeCommand("cut", { retire: true, interruptAfter: true });
        const done = yield* execute(host, command, { rids: ["cut-1"] }, { id: "cut" });
        expect(done).toMatchObject({
          state: "incomplete",
          status: 503,
          retirements: [],
          error: expect.stringContaining("interrupted"),
        });
        expect(yield* workDoc(host)).toEqual({ cells: { a: 1, b: 2, c: 3 } });
      }),
  );

  effectTest(
    "19. G13: after a restart, a run that never returned cannot conclude success from its settled steps",
    () =>
      Effect.gen(function* () {
        const booted = yield* bootHost("host-a");
        yield* seedWork(booted);
        const pause = {
          reached: yield* Deferred.make<void>(),
          resume: yield* Deferred.make<void>(),
        };
        const { command } = makeCommand("long", { retire: true, pause });
        // Revit runs the op but its reply is lost; the run then keeps going (it never returns).
        booted.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        yield* execute(booted, command, { rids: ["long-1"] }, { id: "long", wait: false });
        yield* Deferred.await(pause.reached);

        const host = yield* restart(booted);
        const journal = Context.get(host.ctx, ActionJournal);
        yield* journal.reconcile();
        const after = (yield* as(host, human)(journal.read({ id: "long" })))[0]!;
        expect(after.steps[0]).toMatchObject({ state: "succeeded" });
        expect(after).toMatchObject({
          state: "unknown",
          retirements: "unrecorded",
          error: expect.stringContaining("stopped before this command finished"),
        });
        expect((yield* attempts(host, "long"))[0]).toMatchObject({ state: "succeeded" });
        expect(yield* workDoc(host)).toEqual({ cells: { a: 1, b: 2, c: 3 } });
        expect(host.controls.revit.executionCount(SESSION, "long-1")).toBe(1);
      }),
  );
});
