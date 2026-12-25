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
  type FamiliesObservation,
} from "@pe/host-contracts/agent";
import { view, type familiesViewData } from "@pe/host-contracts/agent/reads/families";
import { applyOutcome, applyTally } from "./families-outcome.ts";
import { matrixModel, buildPivot, splitRows } from "./families-matrix.ts";

export const familiesReads = (resource: Resource) => [
  defineRead(
    view,
    Effect.fn("Families.view")(function* ({ target }) {
      const scope = bindWork("families", target);
      const stored = yield* (yield* WorkRead).get(scope);
      const work = familiesRouteState.schema.parse(stored.doc ?? {});
      const { body: catalog } = yield* (yield* RevitRead).native("revit.catalog.loaded-families", {
        via: null,
        request: { filter: {}, budget: { maxEntries: 5000 } },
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
        .parse(yield* resource({ kind: "receipts", work: scope }));
      return familiesValue({ work, catalog, observation, receipts });
    }),
  ),
];

type ViewInputs = {
  work: z.output<typeof familiesRouteState.schema>;
  catalog: z.output<typeof familiesViewData>["catalog"];
  observation: FamiliesObservation | null;
  receipts: readonly z.output<typeof actionReceiptSchema>[];
};
function familiesValue({ work, catalog, observation, receipts }: ViewInputs) {
  const families = observation?.result.families ?? [];
  const { rows, params } = matrixModel(families);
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
