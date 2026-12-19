/**
 * The host's one rehearsal dispatch (ADR 0075, J9): every `rehearsal.run` the host sends goes here,
 * so every outcome it learns is bound, verified against its admitted binding, and kept by one owner.
 *
 * The host binds the run before Revit sees it: the run id, the checked alternative revision and its
 * materialized Work inputs, the open document key and opening fence, and any caller-supplied recipe
 * digest. It never asserts a recipe digest when the caller omitted one: Revit computes it from the
 * recipe it runs (and refuses a caller's that differs); ingest holds the revision to the recipe its
 * first kept run pinned, and verifies every admitted binding field BEFORE pinning or storing.
 *
 * The person's open document runs it in place when the native legality gate admits that. When the
 * gate's refusal is one a detached copy can lift (`WORKER_CAN_LIFT`) — and the refusal itself matches
 * the admitted session binding — the host computes the immutable saved-file identity (path + year +
 * size + mtime + sha256) on disk and runs the same request in the supervised worker, recycling the
 * worker whenever the saved file changes. Either outcome is ingested with its typed `AdmittedRehearsal`
 * binding, and the public answer is the run row ingest kept: spelled once on the way in (every
 * created element as `trial:<run>:...`, never a bare Revit id), its standing, the method it ran,
 * and no private staging receipt.
 *
 * A rehearsal keeps durable evidence and may start a background Revit: read-only and non-local
 * callers (Pages included) are refused before Revit sees anything.
 */
import type { ExecutionTarget } from "@pe/host-contracts/agent";
import type { RehearsalNativeRun } from "@pe/host-contracts/generated";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import { Refused, RequestIdentity, RevitFleet, RevitRead, resolveRoster } from "@pe/host-core";
import {
  bindingMismatches,
  decodeRehearsalOutcome,
  ingestRehearsalOutcome,
  keptAnswer,
  rehearsalSha256Schema,
  rehearsedPlacementSchema,
  revisionInputs,
  type AdmittedRehearsal,
} from "@pe/host-core/rehearsal";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Effect } from "effect";
import { z } from "zod";
import { RehearsalWorker, readSavedFileIdentity } from "./rehearsal-worker.ts";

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

/** The same bound request in the detached worker, over the verified saved file on disk. */
const inWorker = Effect.fn("Rehearsal.inWorker")(function* (
  request: unknown,
  openPath: string | null | undefined,
  year: number,
  targetKey: string,
  session: Outcome,
) {
  if (!openPath)
    return yield* refused(
      "rehearsal.worker-unavailable",
      409,
      `Revit refused it in place (${session.route.reason}), and a detached worker opens the saved model: ${targetKey} has no saved path in a connected session.`,
    );
  const savedFile = yield* readSavedFileIdentity(openPath, year);
  const raw = yield* (yield* RehearsalWorker).run({
    basis: savedFile,
    key: NATIVE_KEY,
    body: request,
  });
  return { raw, savedFile };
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
  const { alternative, run, recipeSha256, placement } = parsed.data;
  // Resolve the C# PlacementRehearsalRecipe defaults once, before either execution path.
  const design = rehearsedPlacementSchema.nullable().safeParse(
    parsed.data.kind === "placement-commit"
      ? {
          level: placement?.level,
          intentJson: placement?.intentJson ?? null,
          convertDraft: placement?.convertDraft ?? true,
        }
      : null,
  );
  if (!design.success)
    return yield* refused("read.invalid", 400, `rehearsal.run: ${z.prettifyError(design.error)}`);
  if (!alternative)
    return yield* refused(
      "rehearsal.unbound",
      400,
      "A rehearsal rehearses one design alternative revision: name `alternative: { id, revision }`.",
    );
  if (run != null && !z.uuid().safeParse(run).success)
    return yield* refused("read.invalid", 400, "A rehearsal run id is a UUID the host can key.");
  const normalizedRecipe = recipeSha256 == null ? null : recipeSha256.trim().toLowerCase();
  if (normalizedRecipe !== null && !rehearsalSha256Schema.safeParse(normalizedRecipe).success)
    return yield* refused(
      "read.invalid",
      400,
      "A rehearsal recipeSha256 must be a 64-character hexadecimal SHA-256 digest.",
    );
  const inputs = yield* revisionInputs(target.key, alternative);
  const roster = yield* (yield* RevitFleet).roster;
  const resolved = resolveRoster(
    roster,
    {
      documentKey: target.key,
      bridgeSessionId: target.session,
      documentFence: "fence" in target ? target.fence : undefined,
    },
    "native",
  );
  if (resolved instanceof Refused) return yield* resolved;
  const open = resolved.document;
  if (!open)
    return yield* refused(
      "document-closed",
      409,
      "No connected Revit session holds the requested document",
    );

  const bound = {
    ...parsed.data,
    run: run ?? crypto.randomUUID(),
    ...(design.data && { placement: design.data }),
  };
  const sessionAdmitted: AdmittedRehearsal = {
    run: bound.run,
    document: open.act.key,
    alternative,
    recipeSha256: normalizedRecipe,
    placement: design.data,
    execution: { kind: "session", openingFence: open.act.fence },
    inputs,
  };
  const fencedTarget: ExecutionTarget = {
    kind: "document",
    key: open.act.key,
    fence: open.act.fence,
    session: resolved.sessionId,
  };
  const answer = yield* (yield* RevitRead)
    .owned(NATIVE_KEY, { via: "rehearsal.run", request: bound, target: fencedTarget })
    .pipe(Effect.provide(FeedDepsNoopLayer));
  const first = yield* decoded(answer.body);

  // Only a session refusal that matches the admitted session binding may route to the detached worker.
  const canLift = bindingMismatches(sessionAdmitted, first).length === 0 && forWorker(first);
  if (canLift) {
    const { raw, savedFile } = yield* inWorker(
      bound,
      open.path,
      resolved.session.year,
      open.act.key,
      first,
    );
    const workerOutcome = yield* decoded(raw);
    const workerRecipe =
      normalizedRecipe ??
      (rehearsalSha256Schema.safeParse(first.recipeSha256).success
        ? first.recipeSha256.toLowerCase()
        : null);
    const workerAdmitted: AdmittedRehearsal = {
      ...sessionAdmitted,
      recipeSha256: workerRecipe,
      execution: { kind: "worker", savedFile },
    };
    const kept = yield* ingestRehearsalOutcome(workerAdmitted, workerOutcome);
    return keptAnswer(kept);
  }

  const kept = yield* ingestRehearsalOutcome(sessionAdmitted, first);
  // The kept row, as ingest spelled and stood behind it: a demoted claim answers `incident`, a
  // worker run answers `detached-worker`, and the region is stored evidence, never a receipt.
  return keptAnswer(kept);
});
