/**
 * One native rehearsal outcome in (ADR 0075, J9): bound to the alternative revision it rehearsed
 * (whose recipe its first kept run pinned), its changed region published as `origin: rehearsal` evidence, then the run recorded. Bytes
 * before references: the region capture is stored before the run row names it.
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
import { recipeConflict, RehearsalOutcomes } from "./store.ts";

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
  // A worker's copy keyed as another document read another document's region: its run and system
  // readings are kept for this document's alternative, but that region is never this document's
  // evidence (rebinding it would forge its basis).
  const region = sameDocument ? outcome.region : null;
  if (!sameDocument) yield* discardRegion(outcome.region);
  const store = yield* RehearsalOutcomes;
  const inputs = yield* revisionInputs(document, alternative).pipe(
    Effect.tapError(() => discardRegion(outcome.region)),
  );
  // Checked again inside `record`'s transaction; checked here so another recipe's region is never
  // stored at all.
  const mismatch = recipeConflict((yield* store.ofRevision(alternative)).recipeSha256, {
    ...outcome,
    alternative,
  });
  if (mismatch) {
    yield* discardRegion(outcome.region);
    return yield* mismatch;
  }
  const observationId =
    region == null
      ? null
      : yield* publishStagedCapture(region, {
          kind: "rehearsal",
          run: outcome.run,
          recipeSha256: outcome.recipeSha256,
          inputs,
        });
  const { state, reason } = standingOf(outcome);
  return yield* store.record({
    run: outcome.run,
    document,
    alternative,
    recipeSha256: outcome.recipeSha256,
    inputs,
    // Native ran in place inside the worker's copy; for this document the host ran a detached worker.
    method: outcome.method == null ? null : ranIn === "worker" ? "detached-worker" : outcome.method,
    state,
    claimed: outcome.state,
    reason,
    restoration: outcome.restoration,
    systems: outcome.systems,
    createdUniqueIds: outcome.createdUniqueIds,
    observationId,
  });
});
