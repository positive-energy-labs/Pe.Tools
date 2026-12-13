/**
 * Gate 3 for `ActionJournal.execute`: a typed `Command` bound, admitted, run on a journal-owned
 * fiber, recovered and retired, on real `:memory:` SQLite (the desktop pe.db DDL and triggers) and
 * the in-memory Revit wire (`journal-harness.ts`). No mocks: every command below is a real
 * `Command` whose run sends real steps through the journal's `StepRunner`.
 */
import { Context, Deferred, Effect, Fiber } from "effect";
import { describe, expect } from "vite-plus/test";
import { claimSchema, documentKeySchema, type Claim, type WorkKey } from "@pe/host-contracts/agent";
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
  type StepRunner,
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
  readonly plan: CommandRetirementPlan | null;
}
interface Options {
  readonly opening?: { sessionId: string; fence: typeof fence };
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
  /** Run catches a refused step, notes its problem here, and carries on as if nothing happened. */
  readonly swallowed?: string[];
  /** The run's own `confirmedRetirement`, from the bound plan (a buggy run may name anything). */
  readonly confirm?: (plan: CommandRetirementPlan | null) => CommandRetirementPlan | null;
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
  const opening = options.opening ?? { sessionId: SESSION, fence };
  const calls = { bind: 0, run: 0, recover: 0 };
  const confirmed = (plan: CommandRetirementPlan | null, result: unknown) =>
    options.perFamily && plan
      ? {
          confirmedRetirement: [
            { ...plan, paths: cells(...((result as { families?: string[] }).families ?? [])) },
          ],
        }
      : {};
  const command: Command<Input, Prepared> = {
    key,
    bind: (input) =>
      Effect.gen(function* () {
        calls.bind++;
        if (options.bindGate) yield* Deferred.await(options.bindGate);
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
          target: { kind: "document", key: DOC, fence: opening.fence },
          ...(options.held && {
            held: { kind: options.held, message: "This act is the person's to release." },
          }),
          ...(plan && { retire: [plan] }),
        };
      }),
    run: (prepared, step) =>
      Effect.gen(function* () {
        calls.run++;
        options.capture?.(step);
        if (options.refuseFirst) return yield* refuse("test.refused", "Refused before any step");
        let result: unknown = null;
        for (const [i, rid] of prepared.input.rids.entries()) {
          if (i === 1 && options.pause) {
            yield* Deferred.succeed(options.pause.reached, undefined);
            yield* Deferred.await(options.pause.resume);
          }
          const native = step.native({
            key: `${key}.op`,
            sessionId: opening.sessionId,
            body: { n: prepared.input.n ?? 0 },
            target: { key: DOC, fence: opening.fence },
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
          // An uncertain answer is the journal's to settle: the run reports what it knows.
          if (sent.outcome.kind === "unknown") return {};
          if (sent.outcome.kind !== "succeeded")
            return yield* refuse(`test.${sent.outcome.kind}`, "The op did not succeed");
          result = sent.outcome.result;
        }
        if (options.interruptAfter) return yield* Effect.interrupt;
        if (options.confirm) {
          const confirmed = options.confirm(prepared.plan);
          return { result, ...(confirmed && { confirmedRetirement: [confirmed] }) };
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
    "parameter claims exclude exactly one document, owner and parameter while queued",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("targets");
        const journal = Context.get(host.ctx, ActionJournal);
        const { command } = makeCommand("parameters.apply");
        const target: Claim = {
          kind: "parameter-target",
          documentKey: DOC,
          ownerUniqueId: "fan-1",
          parameterKey: { kind: "shared", guid: "e370d960-697e-4489-92ea-4f07d558167f" },
        };
        const queue = (id: string, claim: Claim) =>
          execute(host, command, { rids: [id], claims: [claim] }, { id, wait: false });
        const first = yield* host.controls.revit.holdOp("active");
        yield* queue("active", { ...target, parameterKey: { kind: "builtin", id: -1001203 } });
        yield* Deferred.await(first.started);
        yield* queue("queued", target);
        expect(host.controls.revit.executionCount(SESSION, "queued")).toBe(0);
        const alias: Claim = {
          ...target,
          parameterKey: { kind: "shared", guid: "E370D960-697E-4489-92EA-4F07D558167F" },
        };
        expect(yield* Effect.flip(queue("conflict", alias))).toMatchObject({
          problem: "action.claimed",
          status: 409,
          evidence: { kind: "claimed", by: "queued", claim: target },
        });
        yield* queue("neighbor", { ...target, ownerUniqueId: "fan-2" });
        yield* queue("another-model", { ...target, documentKey: documentKeySchema.parse("doc:b") });
        for (const parameterKey of [
          "flow",
          { kind: "shared", guid: "bad" },
          { kind: "definition", id: -1 },
        ])
          expect(claimSchema.safeParse({ ...target, parameterKey }).success).toBe(false);
        yield* first.release();
        for (const id of ["active", "queued", "neighbor", "another-model"])
          expect((yield* journal.wait(id)).state).toBe("succeeded");
        expect(host.sent).not.toContain("conflict");
      }),
  );

  effectTest(
    "exclusive claims ignore thousands of completed commands but a spent plan still conflicts",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("claim-history");
        const { command } = makeCommand("parameters.apply");
        const target: Claim = {
          kind: "parameter-target",
          documentKey: DOC,
          ownerUniqueId: "fan-1",
          parameterKey: { kind: "definition", id: 42 },
        };
        const receipt: Claim = { kind: "receipt", id: "first-plan" };
        const apply = (id: string, claims: Claim[]) =>
          execute(host, command, { rids: [id], claims }, { id });
        expect((yield* apply("first", [target, receipt])).state).toBe("succeeded");
        for (let i = 0; i < 2000; i++) {
          const id = `done-${i}`;
          const done = yield* execute(host, command, { rids: [], claims: [target] }, { id });
          expect(done.state).toBe("succeeded");
        }
        expect((yield* journalRows(host)).command).toBe(2001);
        expect((yield* apply("next", [target])).state).toBe("succeeded");
        expect(yield* Effect.flip(apply("spent", [target, receipt]))).toMatchObject({
          problem: "action.receipt-consumed",
          evidence: { kind: "claimed", by: "first", claim: receipt },
        });
        expect(host.sent).toEqual(["first", "next"]);
      }),
    30_000,
  );

  effectTest(
    "uncertain writes keep exclusive claims through restart until opState settles them",
    () =>
      Effect.gen(function* () {
        const first = yield* bootHost("uncertain");
        const { command } = makeCommand("parameters.apply");
        const claims: Claim[] = [
          { kind: "session-slot", selector: { session: SESSION } },
          {
            kind: "parameter-target",
            documentKey: DOC,
            ownerUniqueId: "fan-1",
            parameterKey: { kind: "definition", id: 1234 },
          },
          { kind: "receipt", id: "single-use" },
        ];
        first.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        const lost = yield* execute(first, command, { rids: ["lost"], claims }, { id: "holder" });
        expect(lost.state).toBe("unknown");
        const retry = (host: Host, claim: Claim) =>
          execute(host, command, { rids: [claim.kind], claims: [claim] }, { id: claim.kind });
        yield* first.controls.revit.setRoster({ sessions: [], complete: false });
        const booted = yield* restart(first);
        const journal = Context.get(booted.ctx, ActionJournal);
        yield* journal.reconcile();
        expect(yield* attempts(booted, "holder")).toMatchObject([{ state: "open" }]);
        for (const claim of claims.slice(0, 2))
          expect(yield* Effect.flip(retry(booted, claim))).toMatchObject({
            problem: "action.claimed",
            status: 409,
            evidence: { kind: "claimed", by: "holder", claim },
          });
        yield* booted.controls.revit.setRoster({ sessions: [session(SESSION)], complete: true });
        yield* journal.reconcile();
        expect((yield* journal.wait("holder")).state).toBe("succeeded");
        for (const claim of claims.slice(0, 2))
          expect((yield* retry(booted, claim)).state).toBe("succeeded");
        expect(yield* Effect.flip(retry(booted, claims[2]!))).toMatchObject({
          problem: "action.receipt-consumed",
        });
        expect(booted.controls.revit.executionCount(SESSION, "lost")).toBe(1);
      }),
  );

  effectTest(
    "only a complete replacement roster releases an unknown write's targets, never its receipt",
    () =>
      Effect.gen(function* () {
        const host = yield* bootHost("crash");
        const journal = Context.get(host.ctx, ActionJournal);
        const targets: Claim[] = [
          { kind: "session-slot", selector: { year: 2026 } },
          {
            kind: "parameter-target",
            documentKey: DOC,
            ownerUniqueId: "fan-1",
            parameterKey: { kind: "definition", id: 1234 },
          },
        ];
        const receipt: Claim = { kind: "receipt", id: "old-plan" };
        const first = makeCommand("parameters.apply").command;
        host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true });
        const lost = yield* execute(
          host,
          first,
          { rids: ["lost"], claims: [...targets, receipt] },
          { id: "holder" },
        );
        expect(lost.state).toBe("unknown");
        const next = makeCommand("parameters.apply", {
          opening: {
            sessionId: "replacement",
            fence: { ...fence, incarnationId: "inc-2", openId: "open-2" },
          },
        }).command;
        const retry = (id: string, claims: Claim[]) =>
          execute(host, next, { rids: [id], claims }, { id });
        const replacement = session("replacement");
        for (const roster of [
          { sessions: [session(SESSION), replacement], complete: true },
          { sessions: [replacement], complete: false },
        ]) {
          yield* host.controls.revit.setRoster(roster);
          for (const claim of targets)
            expect(yield* Effect.flip(retry("blocked", [claim]))).toMatchObject({
              problem: "action.claimed",
              evidence: { kind: "claimed", claim, by: "holder" },
            });
        }
        yield* host.controls.revit.setRoster({ sessions: [replacement], complete: true });
        yield* journal.reconcile();
        expect((yield* retry("fresh", targets)).state).toBe("succeeded");
        expect(host.controls.revit.executionCount("replacement", "fresh")).toBe(1);
        expect(yield* Effect.flip(retry("spent", [receipt]))).toMatchObject({
          problem: "action.receipt-consumed",
        });
        expect(yield* journal.wait("holder")).toMatchObject({ state: "unknown" });
        expect(yield* attempts(host, "holder")).toMatchObject([{ state: "open" }]);
        yield* host.controls.revit.setRoster({ sessions: [replacement], complete: false });
        expect((yield* retry("still-free", targets)).state).toBe("succeeded");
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
    "14. P-051: confirmedRetirement only narrows the bound plan: never another Work, a newer revision, or outside paths",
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
        const attempt = (
          id: string,
          retire: boolean,
          confirm: (plan: CommandRetirementPlan | null) => CommandRetirementPlan | null,
        ) =>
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
        const foreign = yield* attempt("nar-1", true, (plan) => ({ ...plan!, key: otherWork }));
        expect(foreign).toMatchObject({ state: "succeeded", retirements: [] });
        expect(yield* workDoc(host)).toEqual(seed);
        expect(
          (yield* as(host, human)(Context.get(host.ctx, WorkRead).get(otherWork))).doc,
        ).toEqual({ cells: { a: 9 } });

        // A newer consumedAt (which would retire edits made after bind): nothing retires.
        yield* attempt("nar-2", true, (plan) => ({ ...plan!, consumedAt: plan!.consumedAt + 5 }));
        expect(yield* workDoc(host)).toEqual(seed);

        // Paths outside the bound plan are dropped; the in-plan one retires.
        const outside = yield* attempt("nar-3", true, (plan) => ({
          ...plan!,
          paths: [["cells", "a"], ["cells", "z"], ["notes"]],
        }));
        expect(outside.retirements).toEqual([
          { work: familiesWork, route: "families", paths: [["cells", "a"]] },
        ]);
        expect(yield* workDoc(host)).toEqual({ cells: { b: 2, c: 3 }, notes: "keep" });

        // A strict subset with the same Work and consumedAt retires exactly that subset.
        yield* attempt("nar-4", true, (plan) => ({ ...plan!, paths: cells("b", "c") }));
        expect(yield* workDoc(host)).toEqual({ cells: { a: 1 }, notes: "keep" });

        // No bound plan: a run's confirmedRetirement retires nothing at all.
        const unbound = yield* attempt("nar-5", false, () => ({
          key: familiesWork,
          consumedAt: 0,
          paths: cells("a", "b", "c"),
        }));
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
