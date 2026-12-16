import {
  canonicalRouteInput,
  documentChangeSpanSchema,
  sameOpenFence,
  type AppliedFilter,
  type DocumentKey,
  type DocumentMark,
  type FamiliesObservation,
  type OpenFence,
} from "@pe/host-contracts/agent";
import type { RevitMatrixLoadedFamilies } from "@pe/host-contracts/generated";
import type { z } from "zod";

type Matrix = RevitMatrixLoadedFamilies.Res.Response;
type Request = RevitMatrixLoadedFamilies.Req.Request;
type DocumentBasis = z.output<typeof documentChangeSpanSchema>["before"];
type Reuse = NonNullable<FamiliesObservation["reuse"]>;

export const CHANGED = "The project changed during the Families read. Read again.";

/** The exact SDK basis a mark names: the key `ChangesSince` matches. */
const basisOf = (mark: DocumentMark): DocumentBasis => ({
  key: mark.key,
  source: mark.source,
  fence: mark.fence,
  revision: mark.changeRevision,
});

/**
 * One read's relevance owner. Revit judges every SDK edit since a basis (`Check`); this decides what
 * the read does with the verdict: copy a prior reading, recount over its records, or refuse a read
 * that an edit overtook. The host never compares revisions itself; mutation gates keep exact marks.
 */
export function readRelevance(read: {
  readonly document: DocumentKey;
  readonly filter: AppliedFilter;
  readonly fence: OpenFence;
  /** One native request at the read's home opening. */
  readonly invoke: (input: Request) => Promise<Matrix>;
  /** The mark the reading will be saved under; settling moves it to the basis Revit reached. */
  readonly mark: { get(): DocumentMark; set(mark: DocumentMark): void };
  readonly recounting: () => Promise<void>;
}) {
  const { document, filter, fence, invoke, mark } = read;
  const startMark = mark.get();
  const markAt = (basis: DocumentBasis): DocumentMark => ({
    key: basis.key,
    source: basis.source,
    fence: basis.fence,
    changeRevision: basis.revision,
    connection: startMark.connection,
  });

  /** Revit's verdict on every SDK change since `since`, stamped with the basis it reached. */
  const check = async (since: DocumentBasis) => {
    const answer = (await invoke({ filter, phase: "Check", since })).relevance;
    if (!answer) throw Error("The connected Revit does not answer Families relevance checks.");
    return { ...answer, span: documentChangeSpanSchema.parse(answer.span) };
  };

  /**
   * The read is current only if nothing since `since` touched family data; the mark then moves to
   * the basis Revit reached. Authored, Counts and Unknown refuse.
   */
  const settle = async (since: DocumentBasis = basisOf(startMark)) => {
    const answer = await check(since);
    if (answer.verdict !== "Unaffected") throw Error(CHANGED);
    mark.set(markAt(answer.span.after));
    return answer.span.after;
  };

  /**
   * A complete prior reading of this document, filter and opening carried forward. Unaffected copies
   * its records; Counts re-collects project values over them with one Matrix. Anything else, or a
   * recount past the prior budget, leaves the full read to the caller.
   */
  const reuse = async (
    prior: FamiliesObservation | null,
  ): Promise<{ result: Matrix; reuse: Reuse } | undefined> => {
    if (
      !prior?.documentMark ||
      prior.document !== document ||
      prior.progress?.state !== "complete" ||
      prior.result.page?.isTruncated ||
      !sameOpenFence(prior.documentMark.fence, fence) ||
      canonicalRouteInput(prior.filter) !== canonicalRouteInput(filter)
    )
      return undefined;
    const since = basisOf(prior.documentMark);
    const relevance = await check(since);
    if (relevance.verdict !== "Unaffected" && relevance.verdict !== "Counts") return undefined;
    const counts = relevance.verdict === "Counts";
    if (counts) await read.recounting();
    const result: Matrix = counts
      ? await invoke({
          filter,
          budget: {
            maxEntries: Math.max(1, prior.result.families.length),
            maxSamplesPerEntry: 1000,
          },
          snapshots: prior.result.families,
          includeTempPlacement: false,
        })
      : prior.result;
    // Counts ran a native Matrix after the Check: settle anything that landed meanwhile.
    const through = counts ? await settle(relevance.span.after) : relevance.span.after;
    if (result.page?.isTruncated) {
      // New families entered the scope past the prior budget: read in full from the start.
      mark.set(startMark);
      return undefined;
    }
    mark.set(markAt(through));
    return {
      result,
      reuse: {
        from: prior.id,
        through: { before: since, after: through },
        verdict: relevance.verdict,
      },
    };
  };

  return { reuse, settle };
}
