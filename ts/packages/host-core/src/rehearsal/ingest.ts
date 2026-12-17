/**
 * One native rehearsal outcome in (ADR 0075, J9), in one order:
 * 1. bound to the alternative revision it rehearsed, of this document;
 * 2. spelled once (`spelledOutcome`): every created element in its trial spelling, the bare created
 *    set set aside as the run's private column. Nothing after this step sees a bare created id;
 * 3. its standing decided from the spelled outcome (what the host stands behind, not only what
 *    Revit claimed), so its reason is spelled by construction;
 * 4. the run recorded, durable before any region byte (an incident is never lost, even when its
 *    recipe is not its revision's);
 * 5. only then, and only for a run kept `confirmed`, its changed region published as
 *    `origin: rehearsal` evidence and attached (bytes before references). Any other run's staged
 *    region is discarded, never served.
 *
 * Portable: no Node module.
 */
import type { DocumentKey } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import { SpaceStagingInbox } from "../contributions.ts";
import { DesignAlternatives } from "../history/alternatives.ts";
import { Refused } from "../services.ts";
import { publishStagedCapture, stagingReceiptSchema } from "../space/staging.ts";
import type { WorkInputRef } from "../selection/schema.ts";
import { decodeRehearsalOutcome, standingOf } from "./outcome.ts";
import { RehearsalOutcomes } from "./store.ts";
import { spelledOutcome } from "./trial.ts";

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** A refused outcome still clears Revit's staging folder; its bytes never become evidence. */
const discardRegion = Effect.fn("Rehearsal.discardRegion")(function* (region: unknown) {
  const receipt = stagingReceiptSchema.safeParse(region);
  if (receipt.success) yield* (yield* SpaceStagingInbox).take(receipt.data).pipe(Effect.ignore);
});

/**
 * The Work one alternative revision holds, by exact content (its Work revision is the alternative
 * revision: alternative Work has no live revision of its own), refused by name when the revision is
 * not of `document`.
 */
export const revisionInputs = Effect.fn("Rehearsal.revisionInputs")(function* (
  document: DocumentKey,
  alternative: { readonly id: string; readonly revision: number },
) {
  const view = yield* (yield* DesignAlternatives).get(alternative.id, alternative.revision);
  if (view.document !== document)
    return yield* refused(
      "selection.document-mismatch",
      409,
      `Alternative ${alternative.id} is of another document.`,
    );
  return view.work.map(
    (w): WorkInputRef => ({
      key: w.key,
      sha256: w.sha256,
      sizeBytes: w.sizeBytes,
      revision: view.revision,
    }),
  );
});

/**
 * Where the host ran it: the person's open document (`session`), or the supervised detached worker
 * over the saved model (`worker`), whose copy Revit may key as another document.
 */
export type RehearsalRanIn = "session" | "worker";

export const ingestRehearsalOutcome = Effect.fn("Rehearsal.ingest")(function* (
  document: DocumentKey,
  raw: unknown,
  ranIn: RehearsalRanIn = "session",
) {
  const decoded = decodeRehearsalOutcome(raw);
  if (!decoded.success)
    return yield* refused(
      "native.rehearsal",
      502,
      `Rehearsal outcome: ${z.prettifyError(decoded.error)}`,
    );
  const outcome = decoded.data;
  const alternative = outcome.alternative;
  if (!alternative) {
    yield* discardRegion(outcome.region);
    return yield* refused(
      "rehearsal.unbound",
      409,
      `Rehearsal ${outcome.run} names no design alternative; the host keeps only alternative rehearsals.`,
    );
  }
  const sameDocument = outcome.documentKey === document;
  if (!sameDocument && ranIn === "session") {
    yield* discardRegion(outcome.region);
    return yield* refused(
      "selection.document-mismatch",
      409,
      `Rehearsal ${outcome.run} ran on another document.`,
    );
  }
  const store = yield* RehearsalOutcomes;
  const inputs = yield* revisionInputs(document, alternative).pipe(
    Effect.tapError(() => discardRegion(outcome.region)),
  );
  const { answer, created } = spelledOutcome(outcome);
  const { state, reason } = standingOf(answer);
  const { run, mismatch } = yield* store
    .record(
      {
        run: answer.run,
        document,
        alternative,
        recipeSha256: answer.recipeSha256,
        inputs,
        // Native ran in place inside the worker's copy; for this document the host ran a detached worker.
        method:
          answer.method == null ? null : ranIn === "worker" ? "detached-worker" : answer.method,
        state,
        claimed: answer.state,
        reason,
        documentKey: answer.documentKey,
        openingFence: answer.openingFence,
        route: answer.route,
        restoration: answer.restoration,
        systems: answer.systems,
        createdUniqueIds: answer.createdUniqueIds,
        createdElementIds: answer.createdElementIds,
        epoch: answer.epoch,
        ductHeal: answer.ductHeal,
        ductAssignFan: answer.ductAssignFan,
        placementReport: answer.placementReport,
      },
      created,
    )
    .pipe(Effect.tapError(() => discardRegion(outcome.region)));
  // A worker's copy keyed as another document read another document's region: its run and system
  // readings are kept for this document's alternative, but that region is never this document's
  // evidence (rebinding it would forge its basis).
  if (run.state !== "confirmed" || !sameDocument || outcome.region == null) {
    yield* discardRegion(outcome.region);
    if (mismatch === null) return run;
    return yield* refused(
      mismatch.problem,
      mismatch.status,
      `${mismatch.message} Run ${run.run} is kept as ${run.state}.`,
    );
  }
  const observationId = yield* publishStagedCapture(outcome.region, {
    kind: "rehearsal",
    run: run.run,
    recipeSha256: run.recipeSha256,
    inputs,
  });
  return observationId === null ? run : yield* store.attachRegion(run.run, observationId);
});
