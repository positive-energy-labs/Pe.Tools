/**
 * `DesignSelectionResolver` (ADR 0075, J2): the one owner of what a request side reads. Saved
 * answers, a point's Work and Space evidence all resolve here, against `CheckpointHistory` and
 * `SpaceObservations` in authority. Every refusal happens here, before any replay, runner spawn or
 * write: a wrong document, a rehearsal offered as reality, evidence of another model, basis or point.
 */
import {
  canonicalRouteInput,
  type DocumentBasisRef,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { type DesignSelection, type SelectionLabel } from "./schema.ts";
import { Context, Effect, Layer, Option } from "effect";
import {
  CheckpointHistory,
  Refused,
  type CapturedWork,
  type PointView,
  type Publication,
} from "../services.ts";
import {
  SpaceObservations,
  type SpaceObservationManifest,
  type SpaceObservationRecord,
} from "../space/observations.ts";

/** A Space question's evidence: a side's selection plus the exact selector inside the input. */
export interface EvidenceAsk {
  /** Null only for a live exact-ID ask that names no document: the ID alone is the selector. */
  readonly document: DocumentKey | null;
  readonly selection: Omit<DesignSelection, "document">;
  readonly observationId?: string | undefined;
  readonly basis?: DocumentBasisRef | undefined;
}
export interface EvidenceGap {
  readonly kind: string;
  readonly reason: string;
  readonly [detail: string]: unknown;
}
export type ResolvedEvidence =
  | {
      readonly kind: "resolved";
      readonly record: SpaceObservationRecord;
      readonly label: SelectionLabel;
      /**
       * The selector's other captures, in order (an exact ID has none). Each is evidence only once
       * asked for by ID: a capture that lacks the reach or rules a question needs leaves the next.
       */
      readonly alternates: ReadonlyArray<string>;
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
    /** A point side's retained view, once its document is the selection's own. */
    readonly point: (selection: DesignSelection) => Effect.Effect<PointView, Refused>;
    /** The saved answer for `(read, args)` inside this selection's point, never another. */
    readonly savedAnswer: (
      selection: DesignSelection,
      read: string,
      argsKeys: ReadonlyArray<string>,
    ) => Effect.Effect<Publication, Refused>;
    /** The Work this selection's point captured for one route of its document. */
    readonly savedWork: (
      selection: DesignSelection,
      route: string,
    ) => Effect.Effect<CapturedWork, Refused>;
    /** One observation for a Space question, refused or gapped before anything replays. */
    readonly evidence: (ask: EvidenceAsk) => Effect.Effect<ResolvedEvidence, Refused>;
  }
>()("pe/DesignSelectionResolver") {}

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });
const documentMismatch = (message: string) => refused("selection.document-mismatch", 409, message);
const trialNotReality = (id: string) =>
  refused(
    "selection.trial-not-reality",
    409,
    `Observation ${id} is rehearsal evidence; it never answers for observed reality.`,
  );

/** The fields of a requested basis that differ from an observation's own; key first. */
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

/** A point holds exactly its document's observed captures committed before its seal. */
const memberOf = (view: PointView, record: SpaceObservationRecord) =>
  record.origin.kind === "observed" &&
  record.document === view.point.document &&
  record.commitSeq <= view.observedThrough;

/** What makes later evidence usable for an earlier point: each shared source read the same way. */
const sourceReading = (s: SpaceObservationManifest["sources"][number]) =>
  canonicalRouteInput([s.basis, s.availability]);
const sourceFrame = (s: SpaceObservationManifest["sources"][number]) =>
  canonicalRouteInput([s.toHost, s.openWorksets]);

/**
 * Later evidence is compatible with retained evidence when the hosts were read at one basis and
 * every source placement the later one searched sat at the same revision and transform. Returns the
 * differing aspects, empty when compatible.
 */
const incompatibility = (later: SpaceObservationManifest, retained: SpaceObservationManifest) => {
  if (canonicalRouteInput(later.host) !== canonicalRouteInput(retained.host)) return ["host-basis"];
  const own = new Map(retained.sources.map((s) => [canonicalRouteInput(s.placement), s]));
  const fields = new Set<string>();
  for (const source of later.sources) {
    const match = own.get(canonicalRouteInput(source.placement));
    if (!match) fields.add("source");
    else {
      if (sourceReading(source) !== sourceReading(match)) fields.add("revision");
      if (sourceFrame(source) !== sourceFrame(match)) fields.add("transform");
    }
  }
  return [...fields];
};

export const makeDesignSelectionResolver = Effect.gen(function* () {
  const history = yield* CheckpointHistory;
  const observations = yield* SpaceObservations;

  /** A retained side, refused unless it is a stored point of `document` (when one is named). */
  const open = Effect.fn("Selection.open")(function* (
    target: DesignSelection["target"],
    document: DocumentKey | null,
  ) {
    if (target.kind === "alternative")
      return yield* refused(
        "selection.unavailable",
        409,
        "Design alternatives are not stored on this host.",
      );
    if (target.kind !== "point")
      return yield* refused("selection.invalid", 400, "A live side has no retained point.");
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
    selection: DesignSelection,
    read: string,
    argsKeys: ReadonlyArray<string>,
  ) {
    const view = yield* point(selection);
    const matched = view.publications.find(
      (pub) => pub.read === read && argsKeys.includes(pub.argsKey),
    );
    if (matched) return matched;
    const lost = view.gaps.some((gap) => gap.role === "publication" && gap.subject === read);
    return yield* refused(
      "history.unavailable",
      409,
      lost
        ? `History point '${view.point.id}' kept '${read}', but its saved answer cannot be read.`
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
    if (saved) return saved;
    return yield* refused(
      "history.unavailable",
      409,
      `History point '${view.point.id}' holds no readable Work for ${route}.`,
    );
  });

  const manifestOf = (id: string) =>
    Effect.map(observations.readVerifiedObservation(id), (found) =>
      Option.isSome(found) && found.value.kind === "verified"
        ? Option.some(found.value.manifest)
        : Option.none(),
    );

  const evidence = Effect.fn("Selection.evidence")(function* (
    ask: EvidenceAsk,
  ): Effect.fn.Return<ResolvedEvidence, Refused> {
    const { selection } = ask;
    // A point names its own document; one the input names must be that one.
    const view =
      selection.target.kind === "live" ? null : yield* open(selection.target, ask.document);
    const document = view?.point.document ?? ask.document;
    const label: SelectionLabel = {
      intent: selection.intent,
      point: view?.point.id ?? null,
      laterEvidence: [],
    };
    const gap = (record: SpaceObservationRecord | null, found: EvidenceGap): ResolvedEvidence => ({
      kind: "gap",
      record,
      label,
      gap: found,
    });

    const candidates: ReadonlyArray<SpaceObservationRecord> =
      ask.observationId !== undefined
        ? // Exact: a miss is a gap, never another capture.
          Option.toArray(yield* observations.getById(ask.observationId))
        : ask.basis !== undefined
          ? // Every capture of one exact opening and revision, newest first (rehearsals are never
            // indexed here). Under a point its own captures come first; a later one only as analysis.
            yield* Effect.map(observations.getByBasis(ask.basis), (atBasis) =>
              view
                ? [
                    ...atBasis.filter((record) => memberOf(view, record)),
                    ...atBasis.filter((record) => !memberOf(view, record)),
                  ]
                : atBasis,
            )
          : view
            ? // A point names its own evidence: its observed captures of the document, newest first.
              yield* Effect.map(observations.listForDocument(view.point.document), (records) =>
                records
                  .filter((record) => memberOf(view, record))
                  .toSorted((a, b) => b.commitSeq - a.commitSeq),
              )
            : yield* refused(
                "read.invalid",
                400,
                "space.query needs observationId or basis inside its input; a document alone selects nothing",
              );
    const found = Option.fromUndefinedOr(candidates[0]);
    const alternates = candidates.slice(1).map((record) => record.observationId);
    if (Option.isNone(found))
      return gap(null, {
        kind: "missing-observation",
        reason:
          ask.observationId !== undefined
            ? `No observation ${ask.observationId} is stored; none other is substituted.`
            : "No dated observation matches this exact basis.",
      });
    const record = found.value;

    // Excluded at resolution as well as at indexing: only an exact rehearsal side reads its own trial.
    const origin = selection.origin;
    if (
      record.origin.kind === "rehearsal" &&
      (origin.kind !== "rehearsal" ||
        origin.run !== record.origin.run ||
        origin.recipeSha256 !== record.origin.recipeSha256)
    )
      return yield* trialNotReality(record.observationId);

    // An exact ID never overrides a basis: every one of its four fields is the observation's own.
    const conflicts = ask.basis ? basisConflicts(ask.basis, record.host) : [];
    if (conflicts.length > 0)
      return gap(record, {
        kind: conflicts[0] === "key" ? "other-document" : "other-basis",
        reason: `Observation ${record.observationId} was taken at another basis (${conflicts.join(", ")}).`,
        fields: conflicts,
      });
    if (document !== null && document !== record.document)
      return gap(record, {
        kind: "other-document",
        reason: `Observation ${record.observationId} is of another document.`,
      });
    if (!view || memberOf(view, record)) return { kind: "resolved", record, label, alternates };

    // Outside the point. Saved evidence stays exactly the point's own; only analysis may look later.
    if (selection.intent !== "analysis")
      return gap(record, {
        kind: "outside-point",
        reason: `Observation ${record.observationId} is not evidence of point ${view.point.id}; ask an analysis to use later evidence.`,
      });
    const later = yield* manifestOf(record.observationId);
    if (Option.isNone(later))
      return gap(record, { kind: "corrupt-observation", reason: "Later evidence is unreadable." });
    const members = (yield* observations.listForDocument(view.point.document)).filter((member) =>
      memberOf(view, member),
    );
    const differences: string[][] = [];
    for (const member of members) {
      const retained = yield* manifestOf(member.observationId);
      if (Option.isNone(retained)) continue;
      const fields = incompatibility(later.value, retained.value);
      if (fields.length === 0)
        return {
          kind: "resolved",
          record,
          label: { ...label, laterEvidence: [record.observationId] },
          alternates,
        };
      differences.push(fields);
    }
    return gap(record, {
      kind: "incompatible-evidence",
      reason: `Observation ${record.observationId} was read at another source revision or transform than point ${view.point.id}'s evidence.`,
      fields: [...new Set(differences.flat())].sort(),
    });
  });

  return DesignSelectionResolver.of({ point, savedAnswer, savedWork, evidence });
});

/** The resolver over the host's `CheckpointHistory` and `SpaceObservations`. */
export const designSelectionResolverLayer: Layer.Layer<
  DesignSelectionResolver,
  never,
  CheckpointHistory | SpaceObservations
> = Layer.effect(DesignSelectionResolver, makeDesignSelectionResolver);
