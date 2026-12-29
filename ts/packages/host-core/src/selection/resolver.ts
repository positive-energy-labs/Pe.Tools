import {
  type DocumentBasisRef,
  type DocumentKey,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { observedLabel, type DesignSelection, type SelectionLabel } from "./schema.ts";
import type { AuthorityDb, BlobStore } from "../ports.ts";
import { RehearsalOutcomes } from "../rehearsal/store.ts";
import { makeProposalReader, type Proposals } from "./proposals.ts";
import { Context, Effect, Layer, Option } from "effect";
import {
  CheckpointHistory,
  Refused,
  type CapturedWork,
  type WorkReading,
  WorkRoutes,
  type PointView,
  type Publication,
} from "../services.ts";
import {
  newestRead,
  SpaceObservations,
  type SpaceObservationRecord,
} from "../space/observations.ts";

export interface EvidenceAsk {
  readonly document: DocumentKey | null;
  readonly selection: Omit<DesignSelection, "document">;
  readonly observationId?: string | undefined;
  readonly observationIds?: readonly string[] | undefined;
  readonly basis?: DocumentBasisRef | undefined;
}
export interface EvidenceGap {
  readonly kind: string;
  readonly reason: string;
  readonly [detail: string]: unknown;
}
export type EvidenceSet = readonly [SpaceObservationRecord, ...SpaceObservationRecord[]];
export type ResolvedEvidence =
  | {
      readonly kind: "resolved";
      readonly basisId: string;
      readonly records: EvidenceSet;
      readonly proposals: Proposals | null;
      readonly label: SelectionLabel;
    }
  | {
      readonly kind: "gap";
      readonly record: SpaceObservationRecord | null;
      readonly label: SelectionLabel;
      readonly gap: EvidenceGap;
    };

export class DesignSelectionResolver extends Context.Service<
  DesignSelectionResolver,
  {
    readonly proposals: Effect.Success<typeof makeProposalReader>;
    readonly point: (selection: DesignSelection) => Effect.Effect<PointView, Refused>;
    readonly savedAnswer: (
      selection: Omit<DesignSelection, "document"> & { readonly document: DocumentKey | null },
      read: string,
      argsKeys: ReadonlyArray<string>,
    ) => Effect.Effect<Publication, Refused>;
    readonly savedWork: (
      selection: DesignSelection,
      route: string,
    ) => Effect.Effect<CapturedWork & WorkReading, Refused>;
    readonly evidence: (ask: EvidenceAsk) => Effect.Effect<ResolvedEvidence, Refused>;
  }
>()("pe/DesignSelectionResolver") {}

const refused = (problem: RefusalCode, status: number, message: string) =>
  new Refused({ problem, status, message });
const documentMismatch = (message: string) => refused("selection.document-mismatch", 409, message);
const trialNotReality = (id: string) =>
  refused(
    "selection.trial-not-reality",
    409,
    `Observation ${id} is rehearsal evidence; it never answers for observed reality.`,
  );

export const basisConflicts = (asked: DocumentBasisRef, own: DocumentBasisRef) =>
  [
    asked.key !== own.key && "key",
    asked.source !== own.source && "source",
    (asked.fence.incarnationId !== own.fence.incarnationId ||
      asked.fence.openId !== own.fence.openId ||
      asked.fence.keyEpoch !== own.fence.keyEpoch) &&
      "fence",
    asked.revision !== own.revision && "revision",
  ].filter((field): field is string => field !== false);

const sealedBy = (view: PointView, record: SpaceObservationRecord) =>
  record.origin.kind === "observed" &&
  record.document === view.point.document &&
  record.commitSeq <= view.observedThrough;

export const makeDesignSelectionResolver = Effect.gen(function* () {
  const history = yield* CheckpointHistory;
  const observations = yield* SpaceObservations;
  const rehearsals = yield* RehearsalOutcomes;
  const proposals = yield* makeProposalReader;
  const workRoutes = yield* WorkRoutes;

  const rehearsed = Effect.fn("Selection.rehearsed")(function* (
    target: Extract<DesignSelection["target"], { kind: "alternative" }> & { rehearsal: string },
    ask: EvidenceAsk,
  ): Effect.fn.Return<ResolvedEvidence, Refused> {
    const found = yield* rehearsals.get(target.rehearsal);
    if (Option.isNone(found))
      return yield* refused(
        "rehearsal.unknown",
        409,
        `No rehearsal ${target.rehearsal} is kept; rehearse the alternative first.`,
      );
    const run = found.value;
    if (ask.document !== null && run.document !== ask.document)
      return yield* documentMismatch(`Rehearsal ${run.run} is of another document.`);
    if (run.alternative.id !== target.id || run.alternative.revision !== target.revision)
      return yield* refused(
        "rehearsal.other-alternative",
        409,
        `Rehearsal ${run.run} rehearsed alternative ${run.alternative.id} revision ${run.alternative.revision}, not ${target.id} revision ${target.revision}.`,
      );
    if (run.state !== "confirmed")
      return yield* refused(
        "rehearsal.not-confirmed",
        409,
        `Rehearsal ${run.run} is ${run.state}${run.reason ? ` (${run.reason})` : ""}; only a confirmed rehearsal answers.`,
      );
    if (ask.basis || (ask.observationId !== undefined && ask.observationId !== run.observationId))
      return yield* refused(
        "read.invalid",
        400,
        "A rehearsal already names its evidence: its own region capture.",
      );
    const label: SelectionLabel = {
      origin: "rehearsed",
      alternative: {
        id: run.alternative.id,
        revision: run.alternative.revision,
        run: run.run,
        recipeSha256: run.recipeSha256,
      },
      intent: "analysis",
      point: null,
      laterEvidence: [],
    };
    const record =
      run.observationId === null ? Option.none() : yield* observations.getById(run.observationId);
    if (Option.isNone(record))
      return {
        kind: "gap",
        record: null,
        label,
        gap: {
          kind: "missing-observation",
          reason: `Rehearsal ${run.run} kept no region capture to answer from.`,
        },
      };
    return {
      kind: "resolved",
      basisId: record.value.basisId,
      records: [record.value],
      proposals: null,
      label,
    };
  });

  const open = Effect.fn("Selection.open")(function* (
    target: DesignSelection["target"],
    document: DocumentKey | null,
  ) {
    if (target.kind !== "point")
      return yield* refused(
        "selection.invalid",
        400,
        "Only a History point has saved answers and Work.",
      );
    const view = yield* history.at(target.id);
    if (Option.isNone(view))
      return yield* refused(
        "history.unavailable",
        409,
        `History point '${target.id}' is unavailable.`,
      );
    if (document !== null && view.value.point.document !== document)
      return yield* documentMismatch(`History point '${target.id}' is of another document.`);
    return view.value;
  });
  const point = (selection: DesignSelection) => open(selection.target, selection.document);

  const savedAnswer = Effect.fn("Selection.savedAnswer")(function* (
    selection: Omit<DesignSelection, "document"> & { readonly document: DocumentKey | null },
    read: string,
    argsKeys: ReadonlyArray<string>,
  ) {
    const view = yield* open(selection.target, selection.document);
    const matched = view.publications.find(
      (pub) => pub.read === read && argsKeys.includes(pub.argsKey),
    );
    if (matched) return matched;
    const lost = view.gaps.some((gap) => gap.role === "publication" && gap.subject === read);
    return yield* refused(
      "history.unavailable",
      409,
      lost
        ? `History point '${view.point.id}' has a storage gap for '${read}'.`
        : `History point '${view.point.id}' has no saved answer for '${read}'.`,
    );
  });

  const savedWork = Effect.fn("Selection.savedWork")(function* (
    selection: DesignSelection,
    route: string,
  ) {
    const view = yield* point(selection);
    const saved = view.work.find(
      (entry) =>
        entry.key.binding === "document" &&
        entry.key.route === route &&
        entry.key.target === view.point.document,
    );
    if (saved) return { ...saved, ...workRoutes.read(route, saved.doc) };
    return yield* refused(
      "history.unavailable",
      409,
      `History point '${view.point.id}' holds no readable Work for ${route}.`,
    );
  });

  const evidence = Effect.fn("Selection.evidence")(function* (
    ask: EvidenceAsk,
  ): Effect.fn.Return<ResolvedEvidence, Refused> {
    const { selection } = ask;
    const { target } = selection;
    if (target.kind === "alternative" && target.rehearsal !== undefined)
      return yield* rehearsed({ ...target, rehearsal: target.rehearsal }, ask);
    if (target.kind === "alternative" && ask.basis)
      return yield* refused(
        "read.invalid",
        400,
        "An alternative already names its evidence basis.",
      );
    const design = target.kind === "alternative" ? yield* proposals(target, ask.document) : null;
    const view = design
      ? yield* open({ kind: "point", id: design.point }, design.document)
      : target.kind === "live"
        ? null
        : yield* open(target, ask.document);
    const document = view?.point.document ?? ask.document;
    const label: SelectionLabel = design
      ? {
          intent: "analysis",
          origin: "proposed",
          point: design.point,
          alternative: design.alternative,
          laterEvidence: [],
        }
      : observedLabel(selection.intent, view?.point.id ?? null);
    const gap = (record: SpaceObservationRecord | null, found: EvidenceGap): ResolvedEvidence => ({
      kind: "gap",
      record,
      label,
      gap: found,
    });
    const missing = (reason: string) => gap(null, { kind: "missing-observation", reason });
    const offBasis = (record: SpaceObservationRecord) => {
      const conflicts = ask.basis ? basisConflicts(ask.basis, record.host) : [];
      return conflicts.length === 0
        ? null
        : gap(record, {
            kind: conflicts[0] === "key" ? "other-document" : "other-basis",
            reason: `Observation ${record.observationId} was taken at another basis (${conflicts.join(", ")}).`,
            fields: conflicts,
          });
    };
    const resolved = (
      records: ReadonlyArray<SpaceObservationRecord>,
      later: ReadonlyArray<string> = [],
    ): ResolvedEvidence => {
      const [first, ...rest] = records;
      if (!first) return missing("No dated observation matches this selection.");
      const mismatch = records.map(offBasis).find((found) => found !== null);
      if (mismatch) return mismatch;
      return {
        kind: "resolved",
        basisId: first.basisId,
        proposals: design?.proposals ?? null,
        records: [first, ...rest],
        label: { ...label, laterEvidence: later },
      };
    };

    const resolveActive = (
      records: readonly SpaceObservationRecord[],
      named: readonly SpaceObservationRecord[] = [],
      later: readonly string[] = [],
    ) => {
      const replaced = new Set(records.flatMap((r) => r.supersedes));
      const selected = [
        ...named.filter((r) => later.includes(r.observationId)),
        ...records.filter((r) => !replaced.has(r.observationId)),
      ];
      for (const record of named) {
        const { observationId } = record;
        if (selected.some((r) => r.observationId === observationId)) continue;
        const supersededBy = records.find((r) =>
          r.supersedes.includes(observationId),
        )?.observationId;
        if (!supersededBy)
          return missing(`Observation ${observationId} is missing from this selection.`);
        return gap(record, {
          kind: "superseded-observation",
          observationId,
          supersededBy,
          reason: `Observation ${observationId} was superseded at this model state by ${supersededBy}.`,
        });
      }
      return resolved(selected, later);
    };
    const sealed = (point: PointView, basisId: string) =>
      Effect.map(observations.getByBasisId(basisId), (records) =>
        records.filter((r) => sealedBy(point, r)),
      );

    if (
      ask.observationIds !== undefined &&
      (ask.observationId !== undefined ||
        design ||
        !ask.observationIds.length ||
        new Set(ask.observationIds).size !== ask.observationIds.length)
    )
      return yield* refused(
        "read.invalid",
        400,
        "Name distinct observationIds alone, without observationId or alternative.",
      );
    const ids =
      ask.observationIds ?? (ask.observationId === undefined ? undefined : [ask.observationId]);
    if (ids === undefined) {
      if (view) {
        if (view.point.basisId === null)
          return gap(
            null,
            view.point.openingGap ?? {
              kind: "point-without-basis",
              reason: `History point '${view.point.id}' was sealed with no attested model state; name an observation.`,
            },
          );
        return resolveActive(yield* sealed(view, view.point.basisId));
      }
      if (ask.basis === undefined)
        return yield* refused(
          "read.invalid",
          400,
          "space.query needs observationId or basis inside its input; a document alone selects nothing",
        );
      const atBasis = yield* observations.getByBasis(ask.basis);
      const newest = newestRead(atBasis)?.basisId;
      return resolveActive(atBasis.filter((r) => r.basisId === newest));
    }

    const exact: SpaceObservationRecord[] = [];
    const later: string[] = [];
    for (const id of ids) {
      const found = yield* observations.getById(id);
      if (Option.isNone(found))
        return missing(`No observation ${id} is stored; none other is substituted.`);
      const record = found.value;

      const origin = selection.origin;
      if (
        record.origin.kind === "rehearsal" &&
        (origin.kind !== "rehearsal" ||
          origin.run !== record.origin.run ||
          origin.recipeSha256 !== record.origin.recipeSha256)
      )
        return yield* trialNotReality(record.observationId);
      const mismatch = offBasis(record);
      if (mismatch) return mismatch;
      if (document !== null && document !== record.document)
        return gap(record, {
          kind: "other-document",
          reason: `Observation ${record.observationId} is of another document.`,
        });
      if (design && view && record.basisId !== view.point.basisId)
        return gap(record, {
          kind: "incompatible-evidence",
          reason: "The observation does not match the alternative’s base model state.",
        });
      if (exact.length && record.basisId !== exact[0]!.basisId)
        return gap(record, {
          kind: "incompatible-evidence",
          reason: "The named captures describe different model states.",
        });
      exact.push(record);
      if (!view || sealedBy(view, record)) continue;
      if (selection.intent !== "analysis")
        return gap(record, {
          kind: "outside-point",
          reason: `Observation ${record.observationId} is not evidence of point ${view.point.id}; ask an analysis to use later evidence.`,
        });
      if (view.point.basisId === null || record.basisId !== view.point.basisId)
        return gap(record, {
          kind: "incompatible-evidence",
          reason: `Observation ${record.observationId} read another model state (host or linked source revision, transform, availability or worksets) than point ${view.point.id}.`,
        });
      later.push(id);
    }
    if (design && view) return resolveActive(yield* sealed(view, exact[0]!.basisId), exact, later);
    exact.sort(
      (a, b) =>
        b.observedAt.localeCompare(a.observedAt) || b.observationId.localeCompare(a.observationId),
    );
    return resolved(exact, later);
  });

  return DesignSelectionResolver.of({ proposals, point, savedAnswer, savedWork, evidence });
});

export const designSelectionResolverLayer: Layer.Layer<
  DesignSelectionResolver,
  never,
  CheckpointHistory | SpaceObservations | RehearsalOutcomes | AuthorityDb | BlobStore | WorkRoutes
> = Layer.effect(DesignSelectionResolver, makeDesignSelectionResolver);
