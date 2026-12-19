/**
 * One native rehearsal outcome in (ADR 0075, J9), in one order:
 * 1. verified against the host's admitted binding (`AdmittedRehearsal`: run, alternative, revision,
 *    document, opening fence or detached saved-file identity, and admitted recipe digest) BEFORE
 *    pinning or recording anything; any contradiction discards the staged region, records an
 *    inspectable `rehearsal_incident` row (trial-spelled, zero pins), and refuses cleanly;
 * 2. spelled once (`spelledOutcome`): every created element in its trial spelling, the bare created
 *    set set aside as the run's private column. Nothing after this step sees a bare created id;
 * 3. its standing decided from the spelled outcome (what the host stands behind, not only what
 *    Revit claimed), so its reason is spelled by construction;
 * 4. the run recorded, durable before any region byte (an incident is never lost, even when its
 *    recipe is not its revision's), bound only to the admitted alternative's materialized Work;
 * 5. only then, and only for a run kept `confirmed` on the same document, its changed region
 *    published as `origin: rehearsal` evidence and attached (bytes before references). Any other
 *    run's staged region is discarded, never served.
 *
 * Portable: no Node module.
 */
import {
  openFenceSchema,
  sameOpenFence,
  type DocumentKey,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import { SpaceStagingInbox } from "../contributions.ts";
import { DesignAlternatives } from "../history/alternatives.ts";
import { workAddress } from "../journal/json.ts";
import { Refused } from "../services.ts";
import { publishStagedCapture, stagingReceiptSchema } from "../space/staging.ts";
import type { WorkInputRef } from "../selection/schema.ts";
import {
  decodeRehearsalOutcome,
  rehearsalSha256Schema,
  savedFileIdentitySchema,
  standingOf,
  type RehearsalAlternative,
  type RehearsalBindingMismatch,
  type RehearsalOutcome,
  type SavedFileIdentity,
} from "./outcome.ts";
import { RehearsalOutcomes, type RehearsedPlacement } from "./store.ts";
import { spelledOutcome } from "./trial.ts";

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** A refused or contradicted outcome still clears Revit's staging folder; its bytes never become evidence. */
const discardRegion = Effect.fn("Rehearsal.discardRegion")(function* (region: unknown) {
  const receipt = stagingReceiptSchema.safeParse(region);
  if (receipt.success) yield* (yield* SpaceStagingInbox).take(receipt.data).pipe(Effect.ignore);
});

/**
 * The materialized Work one alternative revision holds, by exact content (its Work revision is the
 * alternative revision: alternative Work has no live revision of its own), refused by name when
 * the revision is not of `document`. Unmaterialized Work (missing/corrupt blobs in `view.gaps`)
 * is never bound as materialized input.
 */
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
    .map(
      (w): WorkInputRef => ({
        key: w.key,
        sha256: w.sha256,
        sizeBytes: w.sizeBytes,
        revision: view.revision,
      }),
    );
});

/**
 * Where the host ran the rehearsal:
 * - `session`: in place on the person's open document, bound to its exact `OpenFence`;
 * - `worker`: in the supervised detached worker over an immutable `SavedFileIdentity` on disk
 *   (whose detached copy Revit may key as another document, so its region is never re-bound).
 */
export type RehearsalExecution =
  | {
      readonly kind: "session";
      readonly openingFence: OpenFence;
    }
  | {
      readonly kind: "worker";
      readonly savedFile: SavedFileIdentity;
    };

/**
 * The host's admitted binding for one rehearsal run. Required by `ingestRehearsalOutcome` so it is
 * impossible to ingest or pin any outcome without verifying it against what the host admitted.
 */
export interface AdmittedRehearsal {
  readonly run: string;
  readonly document: DocumentKey;
  readonly alternative: RehearsalAlternative;
  /**
   * Expected recipe SHA-256 when known before dispatch (caller-supplied `recipeSha256`, or the
   * session legality gate's computed digest before detached worker fallback). Null when native
   * computes the canonical digest from the recipe payload on a fresh run.
   */
  readonly recipeSha256: string | null;
  /** Only a placement-commit request can supply the input for a later build. */
  readonly placement?: RehearsedPlacement | null;
  readonly execution: RehearsalExecution;
  /**
   * Materialized Work inputs of `alternative` resolved at admission time. When omitted by a direct
   * host-core caller, ingest reads them from `admitted.alternative` (never from the reply).
   */
  readonly inputs?: ReadonlyArray<WorkInputRef>;
}

/**
 * Verifies every admitted identity field on `outcome` before anything is pinned or stored.
 * Returns every contradicting field in deterministic order (empty when the reply matches).
 */
export const bindingMismatches = (
  admitted: AdmittedRehearsal,
  outcome: RehearsalOutcome,
): ReadonlyArray<RehearsalBindingMismatch> => {
  const seen = new Set<RehearsalBindingMismatch["field"]>();
  const mismatches: RehearsalBindingMismatch[] = [];
  const add = (mismatch: RehearsalBindingMismatch) => {
    if (seen.has(mismatch.field)) return;
    seen.add(mismatch.field);
    mismatches.push(mismatch);
  };

  if (outcome.run !== admitted.run) {
    add({ field: "run", expected: admitted.run, actual: outcome.run });
  }
  if (!outcome.alternative) {
    add({ field: "alternative", expected: admitted.alternative.id, actual: null });
    add({ field: "revision", expected: admitted.alternative.revision, actual: null });
  } else {
    if (outcome.alternative.id !== admitted.alternative.id) {
      add({
        field: "alternative",
        expected: admitted.alternative.id,
        actual: outcome.alternative.id,
      });
    }
    if (outcome.alternative.revision !== admitted.alternative.revision) {
      add({
        field: "revision",
        expected: admitted.alternative.revision,
        actual: outcome.alternative.revision,
      });
    }
  }
  if (admitted.execution.kind === "session") {
    if (outcome.documentKey !== admitted.document) {
      add({ field: "document", expected: admitted.document, actual: outcome.documentKey });
    }
    if (!sameOpenFence(outcome.openingFence, admitted.execution.openingFence)) {
      add({
        field: "opening",
        expected: admitted.execution.openingFence,
        actual: outcome.openingFence,
      });
    }
  }
  const normalizedExpectedRecipe = admitted.recipeSha256?.toLowerCase() ?? null;
  const replyRecipeValid = rehearsalSha256Schema.safeParse(outcome.recipeSha256).success;
  if (
    !replyRecipeValid ||
    (normalizedExpectedRecipe !== null &&
      outcome.recipeSha256.toLowerCase() !== normalizedExpectedRecipe)
  ) {
    add({
      field: "recipe",
      expected: normalizedExpectedRecipe ?? "<64-hex sha256>",
      actual: outcome.recipeSha256,
    });
  }
  if (outcome.epoch != null) {
    if (outcome.epoch.run !== admitted.run) {
      add({ field: "run", expected: admitted.run, actual: outcome.epoch.run });
    }
    if (admitted.execution.kind === "session") {
      if (outcome.epoch.documentKey !== admitted.document) {
        add({ field: "document", expected: admitted.document, actual: outcome.epoch.documentKey });
      }
      if (!sameOpenFence(outcome.epoch.openingFence, admitted.execution.openingFence)) {
        add({
          field: "opening",
          expected: admitted.execution.openingFence,
          actual: outcome.epoch.openingFence,
        });
      }
    }
  }
  return mismatches;
};

const validateAdmitted = (admitted: AdmittedRehearsal): Refused | null => {
  if (!z.uuid().safeParse(admitted.run).success)
    return refused(
      "rehearsal.invalid",
      400,
      `Admitted rehearsal run '${admitted.run}' is not a UUID.`,
    );
  if (
    admitted.recipeSha256 !== null &&
    !rehearsalSha256Schema.safeParse(admitted.recipeSha256.toLowerCase()).success
  )
    return refused(
      "rehearsal.invalid",
      400,
      `Admitted rehearsal recipeSha256 '${admitted.recipeSha256}' is not a valid SHA-256 digest.`,
    );
  if (admitted.execution.kind === "session") {
    const parsedFence = openFenceSchema.safeParse(admitted.execution.openingFence);
    if (!parsedFence.success)
      return refused(
        "rehearsal.invalid",
        400,
        `Admitted openingFence: ${parsedFence.error.message}`,
      );
  } else {
    const parsedFile = savedFileIdentitySchema.safeParse(admitted.execution.savedFile);
    if (!parsedFile.success)
      return refused("rehearsal.invalid", 400, `Admitted savedFile: ${parsedFile.error.message}`);
  }
  return null;
};

export const ingestRehearsalOutcome = Effect.fn("Rehearsal.ingest")(function* (
  admitted: AdmittedRehearsal,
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
  const badAdmitted = validateAdmitted(admitted);
  if (badAdmitted !== null) {
    yield* discardRegion(outcome.region);
    return yield* badAdmitted;
  }

  const store = yield* RehearsalOutcomes;
  const inputs =
    admitted.inputs ??
    (yield* revisionInputs(admitted.document, admitted.alternative).pipe(
      Effect.tapError(() => discardRegion(outcome.region)),
    ));

  const mismatches = bindingMismatches(admitted, outcome);
  if (mismatches.length > 0) {
    yield* discardRegion(outcome.region);
    // Spell once so even the quarantined incident record never keeps a bare created Revit id.
    const { answer } = spelledOutcome(outcome);
    const fields = mismatches.map((m) => m.field).join(", ");
    const reason = `Rehearsal reply contradicted admitted binding (${fields}) for run ${admitted.run}; quarantined as incident without recording or pinning.`;
    yield* store.recordIncident({
      run: admitted.run,
      document: admitted.document,
      alternative: admitted.alternative,
      ranIn: admitted.execution.kind,
      openingFence: admitted.execution.kind === "session" ? admitted.execution.openingFence : null,
      savedFile: admitted.execution.kind === "worker" ? admitted.execution.savedFile : null,
      expectedRecipeSha256: admitted.recipeSha256?.toLowerCase() ?? null,
      inputs: [...inputs],
      reported: {
        run: answer.run,
        alternative: answer.alternative ?? null,
        documentKey: answer.documentKey,
        openingFence: answer.openingFence,
        recipeSha256: answer.recipeSha256,
        state: answer.state,
        method: answer.method ?? null,
        restorationConfirmed: answer.restoration.confirmed,
        reason: answer.reason ?? null,
      },
      mismatches: [...mismatches],
      reason,
    });
    return yield* refused("rehearsal.binding-mismatch", 409, reason);
  }

  const { answer, created } = spelledOutcome(outcome);
  const { state, reason } = standingOf(answer);
  const ranIn = admitted.execution.kind;
  const savedFile = admitted.execution.kind === "worker" ? admitted.execution.savedFile : null;
  const { run, mismatch } = yield* store
    .record(
      {
        run: admitted.run,
        document: admitted.document,
        alternative: admitted.alternative,
        recipeSha256: answer.recipeSha256,
        inputs: [...inputs],
        // Native ran in place inside the worker's copy; for this document the host ran a detached worker.
        method:
          answer.method == null ? null : ranIn === "worker" ? "detached-worker" : answer.method,
        savedFile,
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
        placementDraft: answer.placementDraft,
      },
      created,
      admitted.placement,
    )
    .pipe(Effect.tapError(() => discardRegion(outcome.region)));
  // A worker's copy keyed as another document read another document's region: its run and system
  // readings are kept for this document's alternative with its durable saved-file basis, but that
  // region is never this document's evidence (rebinding it would forge its basis).
  const sameDocument = outcome.documentKey === admitted.document;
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
    inputs: [...inputs],
  });
  return observationId === null ? run : yield* store.attachRegion(run.run, observationId);
});
