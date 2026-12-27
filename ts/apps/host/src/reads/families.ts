import type { Resource } from "./desktop-reads.ts";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";
import { WorkRead, RevitRead } from "@pe/host-core";
import { z } from "zod";
import {
  familiesRouteState,
  canonicalRouteInput,
  actionReceiptSchema,
  familiesObservationSchema,
  bindWork,
  parameterValuesWork,
  type FamiliesObservation,
} from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { view, type familiesViewData } from "@pe/host-contracts/agent/reads/families";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import { applyOutcome, applyTally } from "./families-outcome.ts";
import { keptCellKey, matrixModel, buildPivot, splitRows } from "./families-matrix.ts";

function keptTargetsFrom(
  receipts: readonly z.output<typeof actionReceiptSchema>[],
  since: string | undefined,
) {
  const kept = new Map<string, RevitApplyParameterValues.Res.ParameterTarget>();
  if (!since) return kept;
  const applySchema = nativeResponseSchema("revit.apply.parameter-values");
  for (const r of [...receipts].sort((a, b) => b.startedAt.localeCompare(a.startedAt))) {
    if (r.startedAt < since || (r.key !== "sheet.apply" && r.key !== "sheet.put-back")) continue;
    for (const step of r.steps) {
      if (step.state !== "succeeded" || step.key !== "revit.apply.parameter-values") continue;
      for (const row of applySchema.safeParse(step.result).data?.results ?? []) {
        if (!row.ok || !row.kept) continue;
        const id = keptCellKey(row.kept.uniqueId, row.kept.parameterId);
        if (!kept.has(id)) kept.set(id, row.kept);
      }
    }
  }
  return kept;
}

export const familiesReads = (resource: Resource) => [
  defineRead(
    view,
    Effect.fn("Families.view")(function* ({ target }) {
      const scope = bindWork("families", target);
      const stored = yield* (yield* WorkRead).get(scope);
      const work = familiesRouteState.schema.parse(stored.doc ?? {});
      const { body: catalog } = yield* (yield* RevitRead).native("revit.catalog.loaded-families", {
        via: null,
        request: {
          filter: {},
          projection: { view: "Rows" },
          budget: { maxEntries: 5000, maxSamplesPerEntry: 5000 },
        },
        target: { kind: "document", key: target },
      });
      const observed = familiesObservationSchema
        .nullable()
        .parse(yield* resource({ kind: "families-reading", work: scope }));
      const observation =
        observed &&
        observed.document === target &&
        canonicalRouteInput(observed.filter) === canonicalRouteInput(work.scope.edit?.value)
          ? observed
          : null;
      const receipts = actionReceiptSchema
        .array()
        .parse(yield* resource({ kind: "receipts", target, work: scope }));
      const paramReceipts = actionReceiptSchema
        .array()
        .parse(yield* resource({ kind: "receipts", target, work: parameterValuesWork(target) }));
      return familiesValue({ work, catalog, observation, receipts, paramReceipts });
    }),
  ),
];

type ViewInputs = {
  work: z.output<typeof familiesRouteState.schema>;
  catalog: z.output<typeof familiesViewData>["catalog"];
  observation: FamiliesObservation | null;
  receipts: readonly z.output<typeof actionReceiptSchema>[];
  paramReceipts: readonly z.output<typeof actionReceiptSchema>[];
};
function familiesValue({ work, catalog, observation, receipts, paramReceipts }: ViewInputs) {
  const families = observation?.result.families ?? [];
  const kept = keptTargetsFrom(paramReceipts, observation?.capturedAt);
  const { rows, params } = matrixModel(families, catalog.families, kept);
  const pivot = buildPivot(rows, params, families);
  const unread = families.flatMap((family) => {
    const [first, ...more] = family.issues.filter(
      (issue) => issue.severity === "Error" && issue.code !== "FamilyNotEditable",
    );
    const rest = more.length ? ` Plus ${more.length} more.` : "";
    return first ? `${family.familyName} (${first.message}${rest})` : [];
  });
  const count = unread.length === 1 ? "1 family was" : `${unread.length} families were`;
  const message = `${count} not fully read: ${unread.join("; ")}`;
  return {
    familiesWork: work,
    catalog: {
      ...catalog,
      families: catalog.families.filter(
        (f) =>
          !work.scope.edit?.value.categoryNames.length ||
          work.scope.edit.value.categoryNames.includes(f.categoryName ?? ""),
      ),
    },
    observation: observation && (({ result: _result, ...rest }) => rest)(observation),
    ...splitRows(rows),
    params,
    ...pivot,
    outcomes: [
      ...(unread.length ? [{ id: "families-unread", kind: "error" as const, message }] : []),
      ...receipts
        .filter((r) => r.key === "families.apply")
        .map((r) => {
          const outcome = applyOutcome(
            actionReceiptSchema.parse(r),
            work.scope.edit?.value.familyNames ?? [],
          );
          const tally = r.state === "succeeded" ? applyTally(actionReceiptSchema.parse(r)) : null;
          return {
            id: r.id,
            kind: outcome ? ("error" as const) : ("advisory" as const),
            message: outcome?.message ?? `${tally?.converged ?? 0} families converged`,
          };
        }),
    ],
    activeReadId: (() => {
      const running = receipts
        .filter((r) => r.key === "families.read" && ["running", "waiting"].includes(r.state))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
      const input = z.object({ readId: z.uuid() }).safeParse(running?.input);
      return input.success
        ? input.data.readId
        : observation?.progress?.state === "reading"
          ? observation.progress.runId
          : null;
    })(),
    categories: [
      ...new Set(catalog.families.flatMap((f) => (f.categoryName ? [f.categoryName] : []))),
    ].sort(),
    editRefusal:
      !observation ||
      observation.capturedAt !== work.takenAt ||
      (observation.progress && observation.progress.state !== "complete")
        ? "Read these families before editing"
        : null,
  };
}
