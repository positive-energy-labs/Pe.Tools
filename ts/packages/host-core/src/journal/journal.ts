/**
 * `ActionJournal` + `RunRegistry` + `WorkRead` + `WorkWrite` over `AuthorityDb` (ADR 0050, 0038).
 *
 * Rows are the truth: `command` (receipt JSON + state), `op_attempt` (per-step state, dispatch
 * stamp, evidence), `host_fact` (publication order), `kv` (declared retirements), `subject` and
 * `work_edit` (Work). Nothing durable is mirrored in memory; the only live state is the run book
 * (runs die with the process by design) and one fiber per running command.
 *
 * One Layer builds all four, so Stop (`RunRegistry.apply`) reaches `cancelRun` and every write
 * door reads the same run book synchronously inside its own transaction, with no Layer cycle.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Clock, Context, Effect, FiberMap, Fiber, Layer, Option, PubSub, Stream } from "effect";
import type {
  ActionAdmission,
  ActionReceipt,
  Caller,
  DocumentActTarget,
  ExecutionTarget,
  FeedDep,
  WorkKey,
  WorkPath,
} from "@pe/host-contracts/agent";
// The desktop pe.db DDL is the one schema (relative: `@pe/host-internal` itself is Node-bound).
import { command, opAttempt } from "../../../host-internal/src/sqlite/schema-journal.ts";
import { hostFact } from "../../../host-internal/src/sqlite/schema-facts.ts";
import { kv } from "../../../host-internal/src/sqlite/schema-meta.ts";
import {
  AuthorityDb,
  BlobStore,
  HostContributions,
  PrincipalVerifier,
  RequestIdentity,
  type AttemptOutcome,
  type CoreDb,
  type DbError,
  type Sha256,
  type StepContribution,
  type Sync,
  type Writer,
} from "../ports.ts";
import {
  ActionJournal,
  FeedDeps,
  Refused,
  RevitFleet,
  RunRegistry,
  WorkRead,
  WorkWrite,
} from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { canonicalJson, sameJson, workAddress } from "./json.ts";
import { agentOf, makeRunBook, runKey } from "./runs.ts";
import { authorOf, putWork, readWork, removeWork, retireWork, undoWork } from "./work-rows.ts";

/* ── Command declarations a shell registers ───────────────────────────────────────────────── */

export interface JournalStep {
  readonly key: string;
  /** `native` runs on `RevitFleet`; any other kind names a `HostContributions.steps` entry. */
  readonly kind?: string;
  readonly body?: unknown;
}
/** What a command consumed from Work, frozen at admission inside the admission transaction. */
export interface RetirementDeclaration {
  readonly work: WorkKey;
  readonly consumedAt: number;
  readonly paths: ReadonlyArray<WorkPath>;
}
export interface JournalCommand {
  /** Default: one native step named by the admission key, with the input as its body. */
  readonly steps?: (input: Record<string, unknown>) => ReadonlyArray<JournalStep>;
  /**
   * Declarative retirement: `declare` names candidate cells at admission; `confirm` picks the
   * paths a verified success proves applied (e.g. Family Foundry's per-family receipts). Only a
   * fully succeeded command retires, and only cells untouched since `consumedAt`.
   */
  readonly retirement?: {
    readonly declare: (input: Record<string, unknown>) => RetirementDeclaration | null;
    readonly confirm: (
      declared: RetirementDeclaration,
      results: ReadonlyArray<unknown>,
    ) => ReadonlyArray<WorkPath>;
  };
}
export interface JournalOptions {
  readonly commands?: Readonly<Record<string, JournalCommand>>;
}

/* ── The stored receipt ───────────────────────────────────────────────────────────────────── */

type StepState = "running" | "succeeded" | "failed" | "unknown" | "cancelled";
interface Step {
  readonly id: string;
  readonly key: string;
  /** Every step is an ADR 0050 `native` attempt, so the pe.db outcome triggers guard all of them. */
  readonly kind: "native";
  /** The `HostContributions.steps` kind that runs it (the CLI); absent: Revit, via the Fleet. */
  readonly via?: string;
  readonly input: unknown;
  state: StepState;
  dispatchedAt?: string;
  result?: unknown;
  error?: string;
  status?: number;
  notDispatched?: true;
  evidence?: { readonly result: unknown };
}
interface Draft {
  readonly id: string;
  readonly key: string;
  readonly caller: Caller;
  readonly target: ExecutionTarget;
  readonly input: Record<string, unknown>;
  readonly startedAt: string;
  readonly basis: null;
  readonly effects: [];
  readonly consumes: [];
  readonly claims: [];
  readonly prepared: { readonly state: "unprepared" };
  readonly recovery: [];
  steps: Step[];
  state: StepState;
  retirements: ActionReceipt["retirements"];
  cancellationRequested?: true;
  result?: unknown;
  error?: string;
  status?: number;
  notDispatched?: true;
}
const asReceipt = (draft: Draft) => draft as unknown as ActionReceipt;

const CANCELLED = 499;
const encoder = new TextEncoder();
const RETIRE_NS = "journal.retire";
const blocked = {
  failed: "An earlier step did not succeed, so this step was never sent.",
  restart:
    "The host restarted before this step was sent; a recovered action only settles what was sent.",
  unproven:
    "Revit's answer carried no verified evidence; the step stays open until its op state is read.",
  unrouted: "This step has no Revit session or runner on this host, so it was never sent.",
};
/** Who runs a step: a `HostContributions.steps` runner, or the Fleet on one Revit session. */
type StepRoute = { readonly runner: StepContribution } | { readonly session: string };

const storage = (error: DbError) =>
  new Refused({
    problem: "journal.storage",
    message: `pe.db ${error.label} failed (${error.code})`,
    status: 503,
  });
const notFound = (id: string) =>
  new Refused({ problem: "action.not-found", message: `No action ${id} you can see`, status: 404 });
const iso = (ms: number) => new Date(ms).toISOString();
/** The target's Revit session, or null: an empty id names no session. */
const sessionOf = (target: ExecutionTarget) =>
  ((target.kind === "session" || target.kind === "document") && target.session) || null;
const actOf = (target: ExecutionTarget): DocumentActTarget | null =>
  target.kind === "document" && "fence" in target ? { key: target.key, fence: target.fence } : null;
const visible = (caller: Caller, owner: Caller) =>
  caller.kind === "human" || authorOf(caller) === authorOf(owner);

/** The `op_attempt.state` a receipt step projects to (the CHECKs and triggers hold the rest). */
function attemptState(step: Step) {
  switch (step.state) {
    case "running":
      return step.dispatchedAt ? "dispatched" : "pending";
    case "failed":
    case "cancelled":
      // A dispatch stamp is sticky (ADR 0050): a provably unsent step that was already stamped
      // keeps its stamp and settles `unknown`, never `refused`, and never an evidence-less native
      // `cancelled` (the evidence trigger refuses that).
      if (step.notDispatched)
        return step.dispatchedAt ? "unknown" : step.state === "failed" ? "refused" : "cancelled";
      return step.state;
    case "unknown":
      return step.dispatchedAt ? "open" : "unknown";
    default:
      return step.state;
  }
}

/** The command's state from its steps; terminal fields are rewritten from scratch. */
function conclude(draft: Draft) {
  delete draft.result;
  delete draft.error;
  delete draft.status;
  delete draft.notDispatched;
  const steps = draft.steps;
  if (steps.some((step) => step.state === "running")) return void (draft.state = "running");
  const sent = steps.some((step) => step.dispatchedAt && !step.notDispatched);
  const bad =
    steps.find((step) => step.state === "unknown") ??
    steps.find((step) => step.state !== "succeeded" && !step.notDispatched) ??
    steps.find((step) => step.state !== "succeeded");
  if (!bad) {
    draft.state = "succeeded";
    draft.result =
      steps.length === 1 ? (steps[0]!.result ?? null) : steps.map((s) => s.result ?? null);
    return;
  }
  draft.state = bad.state;
  draft.error = bad.error ?? "The action did not succeed";
  draft.status = bad.status ?? 500;
  if (!sent && bad.state !== "unknown") draft.notDispatched = true;
}

/** Concludes the command; a terminal command that did not succeed retires nothing. */
function decide(draft: Draft): StepState {
  conclude(draft);
  const state: StepState = draft.state;
  if (
    state !== "running" &&
    state !== "unknown" &&
    state !== "succeeded" &&
    draft.retirements === "undecided"
  )
    draft.retirements = [];
  return state;
}

const blockPending = (draft: Draft, error: string) => {
  let count = 0;
  for (const step of draft.steps)
    if (step.state === "running" && !step.dispatchedAt) {
      Object.assign(step, { state: "cancelled", error, status: CANCELLED, notDispatched: true });
      count++;
    }
  return count;
};

/* ── Sync row access (inside one AuthorityDb transaction) ─────────────────────────────────── */

const load = (db: CoreDb, id: string) => {
  const row = db
    .select({
      json: command.receiptJson,
      revision: command.revision,
      runRef: command.runRef,
      intentSha: command.intentSha,
    })
    .from(command)
    .where(eq(command.id, id))
    .get();
  return row && { ...row, draft: JSON.parse(row.json) as Draft };
};
type Loaded = NonNullable<ReturnType<typeof load>>;

function save(
  db: CoreDb,
  row: Loaded,
  at: number,
  evidence?: { readonly step: string; readonly sha: Sha256 },
) {
  const { draft } = row;
  const stamps = draft.steps.flatMap((step) =>
    step.dispatchedAt ? [Date.parse(step.dispatchedAt)] : [],
  );
  const dispatchedMs = stamps.length ? Math.min(...stamps) : null;
  const refused =
    (draft.state === "failed" || draft.state === "cancelled") &&
    draft.notDispatched &&
    dispatchedMs === null;
  const json = JSON.stringify(draft);
  db.update(command)
    .set({
      revision: row.revision + 1,
      state: refused ? "refused" : draft.state,
      dispatchedMs: sql`coalesce(${command.dispatchedMs}, ${dispatchedMs})`,
      receiptJson: json,
      updatedMs: at,
    })
    .where(eq(command.id, draft.id))
    .returning({ id: command.id })
    .all();
  for (const step of draft.steps)
    db.update(opAttempt)
      .set({
        state: attemptState(step),
        dispatchedMs: sql`coalesce(${opAttempt.dispatchedMs}, ${step.dispatchedAt ? Date.parse(step.dispatchedAt) : null})`,
        evidenceSha: sql`coalesce(${opAttempt.evidenceSha}, ${evidence?.step === step.id ? evidence.sha : null})`,
      })
      .where(and(eq(opAttempt.commandId, draft.id), eq(opAttempt.id, step.id)))
      .returning({ id: opAttempt.id })
      .all();
  if (draft.state !== "running")
    fact(
      db,
      "receipt",
      row.runRef,
      { id: draft.id, deps: [`receipts:${draft.id}`], receipt: draft },
      at,
    );
  row.revision += 1;
}

function fact(db: CoreDb, kind: string, runRef: string | null, payload: unknown, at: number) {
  return db
    .insert(hostFact)
    .values({ kind, runRef, payloadJson: JSON.stringify(payload), createdMs: at })
    .returning({ seq: hostFact.seq })
    .get()!.seq;
}

/** Flags the command, blocks its queued steps, and names the dispatched steps to signal. */
function requestCancel(db: CoreDb, row: Loaded, at: number, reason: string) {
  row.draft.cancellationRequested = true;
  const queued = blockPending(row.draft, reason);
  decide(row.draft);
  save(db, row, at);
  const inFlight = row.draft.steps.filter((step) => step.state === "running" && step.dispatchedAt);
  return { receipt: row.draft, inFlight, queued };
}

/* ── The service ──────────────────────────────────────────────────────────────────────────── */

export const makeJournal = (options: JournalOptions = {}) =>
  Effect.gen(function* () {
    const db = yield* AuthorityDb;
    const fleet = yield* RevitFleet;
    const blobs = yield* BlobStore;
    const contributions = yield* HostContributions;
    const verifier = yield* PrincipalVerifier;
    const book = makeRunBook();
    const changes = yield* PubSub.unbounded<string>();
    const live = yield* FiberMap.make<string>();
    const commands = options.commands ?? {};

    const runners = new Map<string, StepContribution>(
      contributions.steps.map((step) => [step.kind, step]),
    );
    const announce = (ids: ReadonlyArray<string>) =>
      Effect.forEach(ids, (id) => PubSub.publish(changes, id), { discard: true });

    /** A 64-hex evidence ref the BlobStore actually holds, or null: never trust a bare hash. */
    const proven = (evidence: { readonly sha256: Sha256 } | null) =>
      !evidence || !/^[0-9a-f]{64}$/.test(evidence.sha256)
        ? Effect.succeed(null)
        : blobs.stat(evidence.sha256).pipe(
            Effect.map((found) => (Option.isSome(found) ? evidence.sha256 : null)),
            Effect.orElseSucceed(() => null),
          );

    /**
     * A contributed runner has no wire reply to keep, so its settled outcome itself becomes the
     * evidence blob: the same `BlobStore` proof the evidence triggers demand of a Revit step.
     */
    const witness = (requestId: string, outcome: AttemptOutcome) =>
      outcome.kind === "succeeded" || outcome.kind === "failed" || outcome.kind === "cancelled"
        ? blobs
            .put(encoder.encode(canonicalJson({ requestId, outcome })), true)
            .pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(null);

    const signal = (step: Pick<Step, "id" | "via">) =>
      step.via ? (runners.get(step.via)?.cancel(step.id) ?? Effect.void) : fleet.cancel(step.id);

    /** Settles one step from an outcome; returns whether the command has more steps to run. */
    function settle(
      tx: CoreDb,
      id: string,
      stepId: string,
      outcome: AttemptOutcome,
      sha: Sha256 | null,
      at: number,
      via: "live" | "recovery",
    ) {
      const row = load(tx, id);
      const step = row?.draft.steps.find((s) => s.id === stepId);
      if (!row || !step || (step.state !== "running" && step.state !== "unknown")) return false;
      const trusted = sha !== null;
      const unproven = { state: "unknown" as const, error: blocked.unproven, status: 503 };
      const next: Partial<Step> =
        outcome.kind === "succeeded"
          ? trusted
            ? { state: "succeeded", result: outcome.result ?? null }
            : unproven
          : outcome.kind === "failed"
            ? trusted
              ? {
                  state: "failed",
                  error: outcome.message,
                  status: outcome.status,
                  ...(outcome.payload !== undefined && { evidence: { result: outcome.payload } }),
                }
              : unproven
            : outcome.kind === "cancelled"
              ? trusted
                ? { state: "cancelled", error: "Cancelled in Revit", status: CANCELLED }
                : unproven
              : outcome.kind === "refused" || !outcome.dispatched
                ? row.draft.cancellationRequested
                  ? {
                      state: "cancelled",
                      error: "Cancelled before it was sent.",
                      status: CANCELLED,
                      notDispatched: true,
                    }
                  : { state: "failed", error: outcome.message, status: 409, notDispatched: true }
                : { ...unproven, error: outcome.message };
      // A recovery read that still cannot say leaves the step open for the next read.
      if (via === "recovery" && next.state === "unknown") return false;
      Object.assign(step, next);
      if (next.state !== "succeeded") blockPending(row.draft, blocked.failed);
      if (via === "recovery") blockPending(row.draft, blocked.restart);
      const state = decide(row.draft);
      if (state === "succeeded") retire(tx, row.draft, at);
      save(tx, row, at, sha && trusted ? { step: stepId, sha } : undefined);
      return state === "running";
    }

    /**
     * Applies the declared retirement of a succeeded command in its settling transaction. It
     * passes no run gate on purpose: it only records a Revit write that already landed (a
     * stopped turn's confirmed apply still retires its cells). Cell safety holds in `retireWork`.
     */
    function retire(tx: CoreDb, draft: Draft, at: number) {
      const stored = tx
        .select({ value: kv.value })
        .from(kv)
        .where(and(eq(kv.ns, RETIRE_NS), eq(kv.key, draft.id)))
        .get();
      const spec = commands[draft.key]?.retirement;
      if (!stored || !spec) return;
      const declared = JSON.parse(stored.value) as RetirementDeclaration;
      let paths: ReadonlyArray<WorkPath>;
      try {
        paths = spec.confirm(
          declared,
          draft.steps.map((step) => step.result),
        );
      } catch {
        draft.retirements = "unrecorded";
        return;
      }
      const { fulfilled } = retireWork(
        tx,
        declared.work,
        { consumedAt: declared.consumedAt, paths, receiptId: draft.id },
        at,
      );
      fact(
        tx,
        "work",
        null,
        { deps: [`work:${workAddress(declared.work)}`], receipt: draft.id },
        at,
      );
      draft.retirements = [
        {
          work: declared.work,
          route: declared.work.route,
          paths: fulfilled.map((path) => [...path]),
        },
      ];
    }

    /** Stamps the next queued step in one transaction, or blocks the rest; null when done. */
    const begin = (id: string, at: number) =>
      db.tx("journal.step-begin", (tx) => {
        const row = load(tx, id);
        if (!row || row.draft.state !== "running") return null;
        const step = row.draft.steps.find((s) => s.state === "running" && !s.dispatchedAt);
        if (!step) return null;
        const session = sessionOf(row.draft.target);
        const runner = step.via ? runners.get(step.via) : undefined;
        // A Revit step with no session is refused here, never sent to the Fleet with an empty id.
        const route: StepRoute | null = runner
          ? { runner }
          : !step.via && session
            ? { session }
            : null;
        const refusal = row.draft.cancellationRequested
          ? "Cancelled before this step was sent."
          : route
            ? book.refusal(row.draft.caller, "continue")?.message
            : blocked.unrouted;
        if (refusal || !route) {
          blockPending(row.draft, refusal ?? blocked.unrouted);
          decide(row.draft);
          save(tx, row, at);
          return null;
        }
        // ADR 0050: the dispatch stamp commits strictly before the first wire send.
        step.dispatchedAt = iso(at);
        save(tx, row, at);
        return {
          step: { ...step },
          intentSha: row.intentSha as Sha256,
          target: row.draft.target,
          route,
        };
      });

    const send = (id: string, begun: NonNullable<Effect.Success<ReturnType<typeof begin>>>) =>
      Effect.gen(function* () {
        const { step, route } = begun;
        const dispatch =
          "runner" in route
            ? route.runner
                .dispatch({ requestId: step.id, key: step.key, input: step.input })
                .pipe(
                  Effect.flatMap((outcome) =>
                    witness(step.id, outcome).pipe(
                      Effect.map((evidence) => ({ outcome, evidence })),
                    ),
                  ),
                )
            : fleet.dispatch({
                requestId: step.id,
                intentSha: begun.intentSha,
                sessionId: route.session,
                key: step.key,
                body: step.input,
                target: actOf(begun.target),
              });
        const fiber = yield* Effect.forkChild(dispatch);
        // Let the send register before re-reading the flag: a cancel that committed between the
        // stamp and the send is re-signalled here, so it can never fall into the gap.
        yield* Effect.yieldNow;
        const flagged = yield* db.read((tx) => load(tx, id)?.draft.cancellationRequested === true);
        if (flagged) yield* signal(step);
        return yield* Fiber.join(fiber);
      });

    const runner = (id: string) =>
      Effect.gen(function* () {
        for (;;) {
          const begun = yield* begin(id, yield* Clock.currentTimeMillis);
          yield* announce([id]);
          if (!begun) return;
          const answer = yield* send(id, begun);
          const sha = yield* proven(answer.evidence);
          const at = yield* Clock.currentTimeMillis;
          const more = yield* db.tx("journal.step-settle", (tx) =>
            settle(tx, id, begun.step.id, answer.outcome, sha, at, "live"),
          );
          yield* announce([id]);
          if (!more) return;
        }
      }).pipe(
        // Rows stay as they were: the next boot's `reconcile` settles whatever is open.
        Effect.catchCause((cause) =>
          Effect.logError(`journal: command ${id} runner stopped`, cause),
        ),
      );

    const resolveTarget = (target: ExecutionTarget) =>
      Effect.gen(function* () {
        if (sessionOf(target)) return target;
        if (target.kind !== "document")
          return yield* new Refused({
            problem: "target.no-session",
            message: "A Revit step needs a session or document target",
            status: 422,
          });
        const { documents } = yield* fleet.roster;
        const matches = documents.filter(
          (doc) =>
            doc.act.key === target.key &&
            (!("fence" in target) || sameJson(doc.act.fence, target.fence)),
        );
        if (matches.length !== 1)
          return yield* new Refused({
            problem: matches.length ? "target.ambiguous" : "target.document-closed",
            message: matches.length
              ? `${target.key} is open in several Revit sessions; name one`
              : `${target.key} is not open in this exact lifetime`,
            status: 409,
          });
        return { ...target, session: matches[0]!.sessionId };
      });

    const cancelRun = (run: { readonly thread: string; readonly turn: string }) =>
      Effect.gen(function* () {
        const family = book.family(run);
        const at = yield* Clock.currentTimeMillis;
        const hits = yield* db.tx("journal.cancel-run", (tx) =>
          tx
            .select({ id: command.id })
            .from(command)
            .where(eq(command.state, "running"))
            .all()
            .flatMap(({ id }) => {
              const row = load(tx, id)!;
              const agent = agentOf(row.draft.caller);
              const lineage = [agent?.run, agent?.root].flatMap((ref) =>
                ref ? [runKey(ref)] : [],
              );
              return lineage.some((key) => family.has(key))
                ? [requestCancel(tx, row, at, "Stopped: the turn or an ancestor turn was stopped.")]
                : [];
            }),
        );
        yield* Effect.forEach(
          hits.flatMap((hit) => hit.inFlight),
          signal,
          { concurrency: "unbounded", discard: true },
        );
        yield* announce(hits.map((hit) => hit.receipt.id));
        return hits.length;
      }).pipe(Effect.orDie);

    const reconcile = (sessionId?: string) =>
      Effect.gen(function* () {
        const open = yield* db.read((tx) =>
          tx
            .select({ commandId: opAttempt.commandId, id: opAttempt.id, state: opAttempt.state })
            .from(opAttempt)
            .innerJoin(command, eq(command.id, opAttempt.commandId))
            .where(
              and(
                inArray(command.state, ["running", "unknown"]),
                inArray(opAttempt.state, ["pending", "dispatched", "open"]),
              ),
            )
            .orderBy(opAttempt.commandId, opAttempt.ord)
            .all(),
        );
        for (const attempt of open) {
          // A live runner owns its pending and dispatched steps; an `open` step it already left.
          if (attempt.state !== "open" && FiberMap.hasUnsafe(live, attempt.commandId)) continue;
          const at = yield* Clock.currentTimeMillis;
          if (attempt.state === "pending") {
            yield* db.tx("journal.recover-unsent", (tx) => {
              const row = load(tx, attempt.commandId);
              if (!row || row.draft.state !== "running") return;
              blockPending(row.draft, blocked.restart);
              decide(row.draft);
              save(tx, row, at);
            });
            continue;
          }
          const row = yield* db.read((tx) => load(tx, attempt.commandId));
          const step = row?.draft.steps.find((s) => s.id === attempt.id);
          if (!row || !step) continue;
          const session = sessionOf(row.draft.target);
          const runner = step.via ? runners.get(step.via) : undefined;
          let answer: { readonly outcome: AttemptOutcome; readonly sha: Sha256 | null };
          if (step.via) {
            if (!runner) continue;
            // The contributed runner's one recovery read; the step is never re-dispatched.
            const outcome = yield* runner.opState(step.id);
            answer = { outcome, sha: yield* proven(yield* witness(step.id, outcome)) };
          } else {
            if (!session || (sessionId !== undefined && session !== sessionId)) continue;
            // The one recovery read: ask Revit about the id; the body is never re-sent.
            const state = yield* fleet.opState(session, step.id);
            answer = { outcome: state.outcome, sha: yield* proven(state.evidence) };
          }
          const settledAt = yield* Clock.currentTimeMillis;
          yield* db.tx("journal.recover-settle", (tx) =>
            settle(
              tx,
              attempt.commandId,
              attempt.id,
              answer.outcome,
              answer.sha,
              settledAt,
              "recovery",
            ),
          );
          yield* announce([attempt.commandId]);
        }
      }).pipe(Effect.orDie);

    const journal = ActionJournal.of({
      admit: (admission: ActionAdmission, by: Writer) =>
        Effect.gen(function* () {
          const { caller } = by;
          const fence = yield* db.fence.pipe(Effect.mapError(storage));
          if (!fence.open)
            return yield* new Refused({
              problem: "journal.discarded",
              message: fence.reason,
              status: 409,
            });
          const spec = commands[admission.key];
          const planned = spec?.steps?.(admission.input) ?? [
            { key: admission.key, body: admission.input },
          ];
          const native = planned.some((step) => (step.kind ?? "native") === "native");
          const unrun = planned.find(
            (step) => step.kind && step.kind !== "native" && !runners.has(step.kind),
          );
          if (unrun)
            return yield* new Refused({
              problem: "step.unavailable",
              message: `This host has no runner for ${unrun.kind} steps`,
              status: 422,
            });
          const target = native ? yield* resolveTarget(admission.target) : admission.target;
          const declared = spec?.retirement
            ? yield* Effect.try({
                try: () => spec.retirement!.declare(admission.input),
                catch: (error) =>
                  new Refused({
                    problem: "retirement.undeclarable",
                    message: String(error),
                    status: 422,
                  }),
              })
            : null;
          const intentSha = sha256Hex(
            canonicalJson({ key: admission.key, target: admission.target, input: admission.input }),
          );
          const at = yield* Clock.currentTimeMillis;
          const agent = agentOf(caller);
          const runRef = agent?.run ? runKey(agent.run) : null;
          const draft: Draft = {
            id: admission.id,
            key: admission.key,
            caller,
            target,
            input: admission.input,
            startedAt: iso(at),
            basis: null,
            effects: [],
            consumes: [],
            claims: [],
            prepared: { state: "unprepared" },
            recovery: [],
            retirements: declared ? "undecided" : "none",
            state: "running",
            steps: planned.map((step) => ({
              id: crypto.randomUUID(),
              key: step.key,
              kind: "native" as const,
              ...(step.kind && step.kind !== "native" && { via: step.kind }),
              input: step.body ?? null,
              state: "running",
            })),
          };
          const result = yield* db
            .tx("journal.admit", (tx) => {
              const stored = tx
                .select({ intentSha: command.intentSha, json: command.receiptJson })
                .from(command)
                .where(eq(command.id, admission.id))
                .get();
              if (stored)
                return stored.intentSha === intentSha
                  ? { kind: "replay" as const, draft: JSON.parse(stored.json) as Draft }
                  : {
                      kind: "refused" as const,
                      refused: new Refused({
                        problem: "action.id-reused",
                        message: `Action id ${admission.id} already names a different command`,
                        status: 409,
                      }),
                    };
              // Run admission reads the run book inside this transaction: no await between them.
              const refusal = book.refusal(caller, "admit");
              if (refusal) return { kind: "refused" as const, refused: refusal };
              const seq = fact(
                tx,
                "receipt",
                runRef,
                { id: draft.id, deps: [`receipts:${draft.id}`], receipt: draft },
                at,
              );
              tx.insert(command)
                .values({
                  id: draft.id,
                  receiptId: draft.id,
                  revision: 1,
                  key: draft.key,
                  intentSha,
                  runRef,
                  state: "running",
                  dispatchedMs: null,
                  receiptJson: JSON.stringify(draft),
                  firstSeq: seq,
                  createdMs: at,
                  updatedMs: at,
                })
                .returning({ id: command.id })
                .all();
              const act = actOf(target);
              tx.insert(opAttempt)
                .values(
                  draft.steps.map((step, ord) => ({
                    commandId: draft.id,
                    id: step.id,
                    ord,
                    kind: step.kind,
                    opKey: step.key,
                    incarnation: db.incarnation,
                    openFence: !step.via && act ? JSON.stringify(act.fence) : null,
                    state: "pending" as const,
                    dispatchedMs: null,
                    evidenceSha: null,
                  })),
                )
                .returning({ id: opAttempt.id })
                .all();
              if (declared)
                tx.insert(kv)
                  .values({ ns: RETIRE_NS, key: draft.id, value: JSON.stringify(declared) })
                  .returning({ key: kv.key })
                  .all();
              return { kind: "admitted" as const };
            })
            .pipe(Effect.mapError(storage));
          if (result.kind === "refused") return yield* result.refused;
          if (result.kind === "replay") return asReceipt(result.draft);
          yield* FiberMap.run(live, draft.id, runner(draft.id));
          return asReceipt(draft);
        }),

      execute: (_command, _input, _by, _options) =>
        Effect.fail(
          new Refused({
            problem: "command.unimplemented",
            status: 501,
            message: "ActionJournal.execute is implemented in w4-s1a-journal-commands.",
          }),
        ),

      wait: (id) =>
        Effect.scoped(
          Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(changes);
            for (;;) {
              const row = yield* db.read((tx) => load(tx, id)).pipe(Effect.mapError(storage));
              if (!row) return yield* notFound(id);
              if (row.draft.state !== "running") return asReceipt(row.draft);
              while ((yield* PubSub.take(subscription)) !== id);
            }
          }),
        ),

      read: (query) =>
        Effect.gen(function* () {
          const { caller } = yield* RequestIdentity;
          const rows = yield* db
            .read((tx) =>
              tx
                .select({ json: command.receiptJson })
                .from(command)
                .where(
                  and(
                    query.id === undefined ? undefined : eq(command.id, query.id),
                    query.document === undefined
                      ? undefined
                      : sql`json_extract(${command.receiptJson}, '$.target.key') = ${query.document}`,
                  ),
                )
                .orderBy(desc(command.firstSeq))
                .limit(500)
                .all(),
            )
            .pipe(Effect.orDie);
          return rows
            .map(({ json }) => JSON.parse(json) as Draft)
            .filter((draft) => visible(caller, draft.caller))
            .map(asReceipt);
        }),

      cancel: (id, by) =>
        Effect.gen(function* () {
          const { caller } = by;
          const at = yield* Clock.currentTimeMillis;
          const hit = yield* db
            .tx("journal.cancel", (tx) => {
              const row = load(tx, id);
              if (!row || !visible(caller, row.draft.caller)) return null;
              if (row.draft.state !== "running")
                return { receipt: row.draft, inFlight: [], queued: 0 };
              return requestCancel(tx, row, at, "Cancelled before this step was sent.");
            })
            .pipe(Effect.mapError(storage));
          if (!hit) return yield* notFound(id);
          // Straight to Revit: `RevitFleet.cancel` bypasses the session's serial slot.
          yield* Effect.forEach(hit.inFlight, signal, { concurrency: "unbounded", discard: true });
          yield* announce([id]);
          return {
            receipt: asReceipt(hit.receipt),
            signalled: hit.inFlight.length + hit.queued > 0,
          };
        }),

      cancelRun,
      reconcile,
    });

    const registry = RunRegistry.of({
      open: (run, ancestors, stopRequested) =>
        Effect.suspend(() => {
          book.open(run, ancestors, stopRequested);
          return stopRequested ? Effect.asVoid(cancelRun(run)) : Effect.void;
        }),
      apply: (event) =>
        Effect.suspend(() => {
          // The book flips first and synchronously: any admission after this line is refused.
          if (event.type === "stop-requested") book.stop(event);
          else book.end(event, event.reason);
          const ends = event.type === "stop-requested" || event.reason !== "completed";
          return ends ? Effect.asVoid(cancelRun(event)) : Effect.void;
        }),
      assertRunAdmission: (caller) =>
        Effect.suspend(() => {
          const refusal = book.refusal(caller, "admit");
          return refusal ? Effect.fail(refusal) : Effect.void;
        }),
    });

    const workRead = WorkRead.of({
      get: (key) =>
        Effect.gen(function* () {
          // The dep is recorded before the read, so a write racing it moves the reader's seq.
          yield* (yield* FeedDeps).record(`work:${workAddress(key)}` as FeedDep);
          const { doc, revision } = yield* db
            .read((tx) => readWork(tx, key))
            .pipe(Effect.mapError(storage));
          return { doc, revision };
        }),
    });

    /** Every Work write checks its caller's run inside its own transaction (ADR 0038). */
    const guarded = <A>(
      label: string,
      by: Writer,
      write: (tx: CoreDb, caller: Caller, at: number) => A | Refused,
    ) =>
      Effect.gen(function* () {
        const { caller } = by;
        const at = yield* Clock.currentTimeMillis;
        const result = yield* db
          .tx(
            label,
            (tx) => (book.refusal(caller, "admit") ?? write(tx, caller, at)) as Sync<A | Refused>,
          )
          .pipe(Effect.mapError(storage));
        return yield* result instanceof Refused ? Effect.fail(result) : Effect.succeed(result as A);
      });
    const published = (tx: CoreDb, key: WorkKey, at: number) =>
      fact(tx, "work", null, { deps: [`work:${workAddress(key)}`] }, at);

    const workWrite = WorkWrite.of({
      put: (key, update, by) =>
        guarded("work.put", by, (tx, caller, at) => {
          const stored = putWork(tx, key, update, caller, at);
          if (stored instanceof Refused) return stored;
          published(tx, key, at);
          return { doc: stored.doc, revision: stored.revision };
        }),
      remove: (key, by, expectedRevision) =>
        guarded("work.remove", by, (tx, _caller, at) => {
          const refusal = removeWork(tx, key, expectedRevision);
          if (!refusal) published(tx, key, at);
          return refusal ?? undefined;
        }),
      undo: (key, by, options) =>
        guarded("work.undo", by, (tx, caller, at) => {
          const stored = undoWork(tx, key, options ?? {}, caller, at);
          if (stored instanceof Refused) return stored;
          published(tx, key, at);
          return { doc: stored.doc, revision: stored.revision };
        }),
      retire: (key, retirement, by) =>
        guarded("work.retire", by, (tx, _caller, at) => {
          const result = retireWork(tx, key, retirement, at);
          if (result.retired.length) published(tx, key, at);
          return result;
        }),
    });

    // Stop reaches the journal from the verifier's lifecycle stream as well as from the doors.
    yield* Stream.runForEach(verifier.runs, registry.apply).pipe(Effect.forkScoped);
    // Boot recovery: settle what a previous incarnation left open (one `opState` read each).
    yield* reconcile().pipe(Effect.forkScoped);

    return Context.make(ActionJournal, journal).pipe(
      Context.add(RunRegistry, registry),
      Context.add(WorkRead, workRead),
      Context.add(WorkWrite, workWrite),
    );
  });

/** The journal slice: `ActionJournal`, `RunRegistry`, `WorkRead` and `WorkWrite` from one build. */
export const journalLayer = (options?: JournalOptions) => Layer.effectContext(makeJournal(options));
