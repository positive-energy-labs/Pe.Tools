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

const basisOf = (mark: DocumentMark): DocumentBasisRef => ({
  key: mark.key,
  source: mark.source,
  fence: mark.fence,
  revision: mark.changeRevision,
});

export const CHANGED = "The project changed during the Families read. Read again.";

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

export function readRelevance(read: {
  readonly document: DocumentKey;
  readonly filter: AppliedFilter;
  readonly fence: OpenFence;
  readonly invoke: (input: Request) => Promise<Matrix>;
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

  const check = async (since: DocumentBasisRef) => {
    const answer = (await invoke({ filter, phase: "Check", since })).relevance;
    if (!answer) throw Error("The connected Revit does not answer Families relevance checks.");
    return { ...answer, span: documentChangeSpanSchema.parse(answer.span) };
  };

  const settle = async (since: DocumentBasisRef = basisOf(startMark)) => {
    const answer = await check(since);
    if (answer.verdict !== "Unaffected") throw Error(CHANGED);
    mark.set(markAt(answer.span.after));
    return answer.span.after;
  };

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
