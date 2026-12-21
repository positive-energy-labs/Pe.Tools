import { sameOpenFence, type DocumentKey, type OpenFence } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import { SpaceStagingInbox } from "../contributions.ts";
import { DesignAlternatives } from "../history/alternatives.ts";
import { workAddress } from "../journal/json.ts";
import { Refused } from "../services.ts";
import { publishStagedCapture, stagingReceiptSchema } from "../space/staging.ts";
import type { WorkInputRef } from "../selection/schema.ts";
import {
  nativeOutcome,
  rehearsalSha256Schema,
  standingOf,
  type RehearsalAlternative,
  type RehearsedPlacement,
} from "./outcome.ts";
import { RehearsalOutcomes } from "./store.ts";

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** A refused or contradicted outcome still clears Revit's staging folder; its bytes never become evidence. */
const discardRegion = Effect.fn("Rehearsal.discardRegion")(function* (region: unknown) {
  const receipt = stagingReceiptSchema.safeParse(region);
  if (receipt.success) yield* (yield* SpaceStagingInbox).take(receipt.data).pipe(Effect.ignore);
});

// A gap is never a materialized input. Bind only verified Work at the requested revision.
export const revisionInputs = Effect.fn("Rehearsal.revisionInputs")(function* (
  document: DocumentKey,
  alternative: RehearsalAlternative,
) {
  const view = yield* (yield* DesignAlternatives).get(alternative.id, alternative.revision);
  if (view.document !== document)
    return yield* refused(
      "selection.document-mismatch",
      409,
      `Alternative ${alternative.id} is of another document.`,
    );
  const materialized = new Set(view.docs.map((d) => workAddress(d.key)));
  return view.work
    .filter((w) => materialized.has(workAddress(w.key)))
    .map((w) => ({ ...w, revision: view.revision }));
});

export interface AdmittedRehearsal {
  readonly run: string;
  readonly document: DocumentKey;
  readonly openingFence: OpenFence;
  readonly alternative: RehearsalAlternative;
  readonly recipeSha256: string | null;
  readonly placement?: RehearsedPlacement | null;
  readonly inputs?: readonly WorkInputRef[];
}

export const ingestRehearsalOutcome = Effect.fn("Rehearsal.ingest")(function* (
  admitted: AdmittedRehearsal,
  raw: unknown,
) {
  const decoded = nativeOutcome.safeParse(raw);
  if (!decoded.success)
    return yield* refused("native.rehearsal", 502, z.prettifyError(decoded.error));
  const outcome = decoded.data;
  const { run, document, alternative, openingFence, recipeSha256 } = admitted;
  const mismatch = [
    outcome.run !== run && "run",
    outcome.alternative?.id !== alternative.id && "alternative",
    outcome.alternative?.revision !== alternative.revision && "revision",
    outcome.documentKey !== document && "document",
    !sameOpenFence(outcome.openingFence, openingFence) && "opening",
    (!rehearsalSha256Schema.safeParse(outcome.recipeSha256).success ||
      (recipeSha256 !== null && outcome.recipeSha256 !== recipeSha256)) &&
      "recipe",
  ].filter(Boolean);
  const store = yield* RehearsalOutcomes;
  const { region } = outcome;
  const row = yield* Effect.gen(function* () {
    if (mismatch.length)
      return yield* refused(
        "rehearsal.binding-mismatch",
        409,
        `Rehearsal ${run} returned a different ${mismatch.join(", ")}.`,
      );
    const inputs = admitted.inputs ?? (yield* revisionInputs(document, alternative));
    return yield* store.record({
      ...outcome,
      ...standingOf(outcome),
      claimed: outcome.state,
      document,
      alternative,
      inputs: [...inputs],
      placement: admitted.placement ?? null,
      region: null,
    });
  }).pipe(Effect.tapError(() => discardRegion(region)));

  // Persist the outcome even if reading the staged bytes fails. A crash here leaves
  // a confirmed run with a visible missing-observation gap, never a dangling link.
  if (!region || row.state !== "confirmed") {
    yield* discardRegion(region);
    return row;
  }
  const id = yield* publishStagedCapture(region, {
    kind: "rehearsal",
    run,
    recipeSha256: row.recipeSha256,
    inputs: row.inputs,
  });
  return id === null ? row : yield* store.attachRegion(run, id);
});
