import {
  canonicalRouteInput,
  documentChangeSpanSchema,
  sameOpenFence,
  type AppliedFilter,
  type DocumentBasisRef,
  type DocumentKey,
  type DocumentMark,
  type FamiliesObservation,
  type OpenFence,
} from "@pe/host-contracts/agent";
import type { RevitMatrixLoadedFamilies } from "@pe/host-contracts/generated";

type Matrix = RevitMatrixLoadedFamilies.Res.Response;
type Request = RevitMatrixLoadedFamilies.Req.Request;
type Reuse = NonNullable<FamiliesObservation["reuse"]>;

/** The exact SDK basis a mark names: the key `ChangesSince` matches. */
const basisOf = (mark: DocumentMark): DocumentBasisRef => ({
  key: mark.key,
  source: mark.source,
  fence: mark.fence,
  revision: mark.changeRevision,
});

export const CHANGED = "The project changed during the Families read. Read again.";

/**
 * Every way `LoadedFamiliesMatrixCollector` says a reading holds less than the project: a truncated
 * page, truncated child collections, an error issue, or a family it could only read in part. Such a
 * reading is shown, never copied forward: a retry must read again.
 */
const completeReading = (result: Matrix): boolean =>
  !result.page?.isTruncated &&
  !result.issues.some(
    (issue) =>
      issue.severity === "Error" ||
      issue.code === "LoadedFamiliesMatrixTruncated" ||
      issue.code === "LoadedFamiliesMatrixSamplesTruncated",
  ) &&
  result.families.every(
    (family) => !family.isPartial && !family.issues.some((issue) => issue.severity === "Error"),
  );

/**
 * One read's relevance owner. Revit judges every SDK edit since a basis (`Check`); this decides what
 * the read does with the verdict: copy a prior reading, or refuse a read that an edit overtook. The
 * host never compares revisions itself; mutation gates keep exact marks.
 */
export function readRelevance(read: {
  readonly document: DocumentKey;
  readonly filter: AppliedFilter;
  readonly fence: OpenFence;
  /** One native request at the read's home opening. */
  readonly invoke: (input: Request) => Promise<Matrix>;
  /** The mark the reading will be saved under; settling moves it to the basis Revit reached. */
  readonly mark: { get(): DocumentMark; set(mark: DocumentMark): void };
}) {
  const { document, filter, fence, invoke, mark } = read;
  const startMark = mark.get();
  const markAt = (basis: DocumentBasisRef): DocumentMark => ({
    key: basis.key,
    source: basis.source,
    fence: basis.fence,
    changeRevision: basis.revision,
    connection: startMark.connection,
  });

  /** Revit's verdict on every SDK change since `since`, stamped with the basis it reached. */
  const check = async (since: DocumentBasisRef) => {
    const answer = (await invoke({ filter, phase: "Check", since })).relevance;
    if (!answer) throw Error("The connected Revit does not answer Families relevance checks.");
    return { ...answer, span: documentChangeSpanSchema.parse(answer.span) };
  };

  /**
   * The read is current only if nothing since `since` touched family data; the mark then moves to
   * the basis Revit reached. Authored, Counts and Unknown refuse.
   */
  const settle = async (since: DocumentBasisRef = basisOf(startMark)) => {
    const answer = await check(since);
    if (answer.verdict !== "Unaffected") throw Error(CHANGED);
    mark.set(markAt(answer.span.after));
    return answer.span.after;
  };

  /**
   * A complete prior reading of this document, filter and opening, copied when Revit judges every edit
   * since it Unaffected. Any other verdict leaves the full read to the caller. Counts is not recounted
   * here: a reading's records are Matrix output (`FamilySnapshotRecord`: project-side parameters,
   * instance parameters only of placed instances, the read's issues), a distinct type from the
   * authored snapshots (`AuthoredFamilySnapshot`) a Matrix takes as `snapshots`. The full read's
   * Prepare serves the authored snapshots Revit's in-session shadow kept (a Counts edit evicts none),
   * so only shadow misses are extracted again.
   */
  const reuse = async (
    prior: FamiliesObservation | null,
  ): Promise<{ result: Matrix; reuse: Reuse } | undefined> => {
    if (
      !prior?.documentMark ||
      prior.document !== document ||
      prior.progress?.state !== "complete" ||
      !completeReading(prior.result) ||
      !sameOpenFence(prior.documentMark.fence, fence) ||
      canonicalRouteInput(prior.filter) !== canonicalRouteInput(filter)
    )
      return undefined;
    const since = basisOf(prior.documentMark);
    const relevance = await check(since);
    if (relevance.verdict !== "Unaffected") return undefined;
    mark.set(markAt(relevance.span.after));
    return {
      result: prior.result,
      reuse: {
        from: prior.id,
        through: { before: since, after: relevance.span.after },
        verdict: "Unaffected",
      },
    };
  };

  return { reuse, settle };
}
