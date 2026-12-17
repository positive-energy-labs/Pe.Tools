/**
 * The host's one rehearsal dispatch (ADR 0075, J9): every `rehearsal.run` the host sends goes here,
 * so every outcome it learns is bound and kept by one owner.
 *
 * The host binds the run before Revit sees it: the run id and a checked alternative revision of
 * this document. It never asserts the recipe digest: Revit computes it from the recipe it runs (and
 * refuses a caller's that differs); ingest holds the revision to the recipe its first kept run
 * pinned. The person's open document runs it in place when the native legality gate admits that.
 * The public op is host-local `rehearsal.run` (its row in `builtinLocalSchemas`, answering
 * `RehearsalAnswer`); its native implementation, `rehearsal.native-run`, is host-owned
 * (`host-answers.ts`): no public path names it, and this module is its one caller.
 * Native has no worker of its own, so it refuses anything it may not run in place; when the refusal
 * is one a detached copy can lift (`WORKER_CAN_LIFT`), the host runs the same request in the
 * supervised worker on a detached copy of the saved model. Either outcome is ingested (the run
 * row, then a confirmed run's region as `origin: rehearsal`), and the public answer is what the
 * host keeps: its standing, the method it ran, no private staging receipt, and every element the
 * run created in its trial spelling (`trial:<run>:...`), never a bare Revit id.
 *
 * A rehearsal keeps durable evidence and may start a background Revit: read-only and non-local
 * callers (Pages included) are refused before Revit sees anything.
 */
import type { ExecutionTarget } from "@pe/host-contracts/agent";
import type { RehearsalNativeRun } from "@pe/host-contracts/generated";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import { Refused, RequestIdentity, RevitFleet, RevitRead } from "@pe/host-core";
import {
  decodeRehearsalOutcome,
  ingestRehearsalOutcome,
  rehearsalAnswer,
  revisionInputs,
} from "@pe/host-core/rehearsal";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Effect } from "effect";
import { z } from "zod";
import { RehearsalWorker } from "./rehearsal-worker.ts";

const NATIVE_KEY = "rehearsal.native-run";
/** Revit's outcome on the native wire; callers get the host's `RehearsalAnswer`. */
type Outcome = RehearsalNativeRun.Res.Response;

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/**
 * Which of the gate's refusals a detached copy can lift: worksharing and read-only state belong to
 * the person's open document, not to a detached copy. Every reason is listed, so a new one breaks
 * this table until someone decides it. Scripts and multi-option runs are listed as liftable, though
 * today native refuses them in the worker too (it cannot tell it runs detached): the worker's
 * refusal is kept honestly, by name.
 */
const WORKER_CAN_LIFT = {
  none: false,
  "invalid-option-count": false,
  "document-modifiable": false,
  "read-only-document": true,
  "workshared-file-central": true,
  "cloud-worksharing-unproven": true,
  "multi-option-exploration": true,
  "arbitrary-script-isolation": true,
} as const satisfies Record<Outcome["route"]["reason"], boolean>;

/** Revit's reply read through the catalog's outcome schema, never cast. */
const decoded = (raw: unknown) => {
  const outcome = decodeRehearsalOutcome(raw);
  return outcome.success
    ? Effect.succeed(outcome.data)
    : Effect.fail(
        refused("native.rehearsal", 502, `Rehearsal outcome: ${z.prettifyError(outcome.error)}`),
      );
};

/** The gate refused it in the person's session (nothing opened there); the worker may run it. */
const forWorker = (outcome: Outcome) =>
  outcome.state === "refused" &&
  outcome.route.kind === "refused" &&
  WORKER_CAN_LIFT[outcome.route.reason];

/** The same bound request in the detached worker, over the saved model the open document came from. */
const inWorker = Effect.fn("Rehearsal.inWorker")(function* (
  request: unknown,
  target: Extract<ExecutionTarget, { kind: "document" }>,
  session: Outcome,
) {
  const roster = yield* (yield* RevitFleet).roster;
  const open = roster.documents.find((d) => d.act.key === target.key);
  const revit = roster.sessions.find((s) => s.sessionId === open?.sessionId);
  if (!open?.path || !revit)
    return yield* refused(
      "rehearsal.worker-unavailable",
      409,
      `Revit refused it in place (${session.route.reason}), and a detached worker opens the saved model: ${target.key} has no saved path in a connected session.`,
    );
  return yield* (yield* RehearsalWorker).run({
    source: open.path,
    year: revit.year,
    key: NATIVE_KEY,
    body: request,
  });
});

export const dispatchRehearsal = Effect.fn("Rehearsal.dispatch")(function* (
  request: unknown,
  target: ExecutionTarget,
) {
  // Who may rehearse is who may keep local History (`localHistory`): Pea, or a person here.
  const { caller, readOnly } = yield* RequestIdentity;
  const local =
    caller.kind === "pea" || (caller.kind === "human" && ["local", "cli"].includes(caller.via));
  if (readOnly || !local)
    return yield* refused(
      "rehearsal.read-only",
      403,
      "A rehearsal keeps durable evidence and may start a background Revit; only Pea or a person at this host runs one.",
    );
  if (target.kind !== "document")
    return yield* refused("read.target", 409, "A rehearsal runs on one exact open document.");
  const parsed = nativeRequestSchema(NATIVE_KEY).safeParse(request);
  if (!parsed.success)
    return yield* refused("read.invalid", 400, `rehearsal.run: ${z.prettifyError(parsed.error)}`);
  const { alternative, run } = parsed.data;
  if (!alternative)
    return yield* refused(
      "rehearsal.unbound",
      400,
      "A rehearsal rehearses one design alternative revision: name `alternative: { id, revision }`.",
    );
  if (run != null && !z.uuid().safeParse(run).success)
    return yield* refused("read.invalid", 400, "A rehearsal run id is a UUID the host can key.");
  yield* revisionInputs(target.key, alternative);
  const bound = { ...parsed.data, run: run ?? crypto.randomUUID() };
  const answer = yield* (yield* RevitRead)
    .owned(NATIVE_KEY, { via: "rehearsal.run", request: bound, target })
    .pipe(Effect.provide(FeedDepsNoopLayer));
  const first = yield* decoded(answer.body);
  const worker = forWorker(first);
  const outcome = worker ? yield* decoded(yield* inWorker(bound, target, first)) : first;
  const kept = yield* ingestRehearsalOutcome(target.key, outcome, worker ? "worker" : "session");
  // What the host stands behind, not only what Revit claimed: a demoted claim answers `incident`,
  // a worker run answers `detached-worker`, the region is stored evidence, never a receipt, and
  // every created element answers in its trial spelling (`RehearsalAnswer`, the catalog's type).
  return rehearsalAnswer(kept.run, {
    ...outcome,
    state: kept.state,
    method: kept.method,
    reason: kept.reason,
  });
});
