/**
 * One native rehearsal outcome in (ADR 0075, J9): bound to the alternative revision whose recipe it
 * ran, its changed region published as `origin: rehearsal` evidence, then the run recorded. Bytes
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
import { publishStagedCapture, stagingReceiptSchema } from "../space/replay.ts";
import { decodeRehearsalOutcome, rehearsalRecipeOf, standingOf } from "./outcome.ts";
import { RehearsalOutcomes } from "./store.ts";

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** A refused outcome still clears Revit's staging folder; its bytes never become evidence. */
const discardRegion = Effect.fn("Rehearsal.discardRegion")(function* (region: unknown) {
  const receipt = stagingReceiptSchema.safeParse(region);
  if (receipt.success) yield* (yield* SpaceStagingInbox).take(receipt.data).pipe(Effect.ignore);
});

/**
 * The recipe one alternative revision names, refused by name when the revision is not of
 * `document`. The rehearsal dispatch sends exactly this recipe; ingest checks the echo.
 */
export const revisionRecipe = Effect.fn("Rehearsal.revisionRecipe")(function* (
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
  return rehearsalRecipeOf({ document, revision: view.revision, work: view.work });
});

export const ingestRehearsalOutcome = Effect.fn("Rehearsal.ingest")(function* (
  document: DocumentKey,
  raw: unknown,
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
  if (outcome.documentKey !== document) {
    yield* discardRegion(outcome.region);
    return yield* refused(
      "selection.document-mismatch",
      409,
      `Rehearsal ${outcome.run} ran on another document.`,
    );
  }
  const recipe = yield* revisionRecipe(document, alternative).pipe(
    Effect.tapError(() => discardRegion(outcome.region)),
  );
  if (outcome.recipeSha256 !== recipe.recipeSha256) {
    yield* discardRegion(outcome.region);
    return yield* refused(
      "rehearsal.recipe-mismatch",
      409,
      `Rehearsal ${outcome.run} ran recipe ${outcome.recipeSha256}, not alternative ${alternative.id} revision ${alternative.revision}'s ${recipe.recipeSha256}.`,
    );
  }
  const observationId =
    outcome.region == null
      ? null
      : yield* publishStagedCapture(outcome.region, {
          kind: "rehearsal",
          run: outcome.run,
          recipeSha256: outcome.recipeSha256,
          inputs: recipe.inputs,
        });
  const { state, reason } = standingOf(outcome);
  return yield* (yield* RehearsalOutcomes).record({
    run: outcome.run,
    document,
    alternative,
    recipeSha256: outcome.recipeSha256,
    inputs: recipe.inputs,
    method: outcome.method ?? null,
    state,
    claimed: outcome.state,
    reason,
    restoration: outcome.restoration,
    systems: outcome.systems,
    createdUniqueIds: outcome.createdUniqueIds,
    observationId,
  });
});
