/**
 * The host's one rehearsal dispatch (ADR 0075, J9): every `rehearsal.run` the host sends goes here,
 * so every outcome it learns is bound and kept by one owner.
 *
 * The host binds the run before Revit sees it: the run id, the alternative revision's own recipe
 * digest and the offer of a detached worker. The person's open document runs it in place when the
 * native legality gate admits that; when the gate routes it to a detached worker, the same request
 * runs in the supervised worker on a detached copy of the saved model. Either outcome is ingested
 * (region published as `origin: rehearsal`, then the run row), and the public answer carries no
 * private staging receipt: the region is now stored evidence, addressed through the run.
 */
import type { ExecutionTarget } from "@pe/host-contracts/agent";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import { Refused, RevitFleet, RevitRead } from "@pe/host-core";
import { ingestRehearsalOutcome, revisionRecipe } from "@pe/host-core/rehearsal";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Effect } from "effect";
import { z } from "zod";
import { RehearsalWorker } from "./rehearsal-worker.ts";

export const REHEARSAL_KEY = "rehearsal.run";
type Outcome = OpResponseOf<typeof REHEARSAL_KEY>;

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** The gate sent it away from the person's session: nothing opened there, the worker may run it. */
const routedToWorker = (outcome: Outcome) =>
  outcome.state === "refused" && outcome.route.kind === "detached-worker";

/** The same bound request in the detached worker, over the saved model the open document came from. */
const inWorker = Effect.fn("Rehearsal.inWorker")(function* (
  request: unknown,
  target: Extract<ExecutionTarget, { kind: "document" }>,
) {
  const roster = yield* (yield* RevitFleet).roster;
  const open = roster.documents.find((d) => d.act.key === target.key);
  const session = roster.sessions.find((s) => s.sessionId === open?.sessionId);
  if (!open?.path || !session)
    return yield* refused(
      "rehearsal.worker-unavailable",
      409,
      `A detached worker opens the saved model; ${target.key} has no saved path in a connected session.`,
    );
  return yield* (yield* RehearsalWorker).run({
    source: open.path,
    year: session.year,
    key: REHEARSAL_KEY,
    body: request,
  });
});

export const dispatchRehearsal = Effect.fn("Rehearsal.dispatch")(function* (
  request: unknown,
  target: ExecutionTarget,
) {
  if (target.kind !== "document")
    return yield* refused("read.target", 409, "A rehearsal runs on one exact open document.");
  const parsed = nativeRequestSchema(REHEARSAL_KEY).safeParse(request);
  if (!parsed.success)
    return yield* refused("read.invalid", 400, `rehearsal.run: ${z.prettifyError(parsed.error)}`);
  const { alternative, recipeSha256, run } = parsed.data;
  if (!alternative)
    return yield* refused(
      "rehearsal.unbound",
      400,
      "A rehearsal rehearses one design alternative revision: name `alternative: { id, revision }`.",
    );
  if (run != null && !z.uuid().safeParse(run).success)
    return yield* refused("read.invalid", 400, "A rehearsal run id is a UUID the host can key.");
  const recipe = yield* revisionRecipe(target.key, alternative);
  if (recipeSha256 != null && recipeSha256 !== recipe.recipeSha256)
    return yield* refused(
      "rehearsal.recipe-mismatch",
      409,
      `Alternative ${alternative.id} revision ${alternative.revision}'s recipe is ${recipe.recipeSha256}, not ${recipeSha256}.`,
    );
  const bound = {
    ...parsed.data,
    run: run ?? crypto.randomUUID(),
    recipeSha256: recipe.recipeSha256,
    workerAvailable: true,
  };
  const answer = yield* (yield* RevitRead)
    .native(REHEARSAL_KEY, { via: null, request: bound, target })
    .pipe(Effect.provide(FeedDepsNoopLayer));
  const first = answer.body as Outcome;
  const outcome = routedToWorker(first) ? yield* inWorker(bound, target) : first;
  yield* ingestRehearsalOutcome(target.key, outcome);
  return { ...(outcome as Outcome), region: null } satisfies Outcome;
});
