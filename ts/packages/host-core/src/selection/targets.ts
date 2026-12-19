/**
 * Canonical targets (ADR 0075 "Edit once"): every view cell that shows a parameter value resolves
 * to the one owner a write would change — an element's own parameter, or its type's. Pure over
 * retained schedule readings, which are evidence of where a value was seen and never editable Work.
 * A cell that cannot name exactly one owner (a grouped `<varies>` row, a missing or calculated
 * parameter) is refused by name, never dropped or fanned out silently.
 */
import {
  canonicalTargetKey,
  canonicalTargetSchema,
  scheduleGridSnapshotSchema,
  targetsStageRequestSchema,
  type CanonicalTarget,
  type TargetResolution,
  type ViewCell,
} from "@pe/host-contracts/agent";
import { z } from "zod";

type ScheduleGridSnapshot = z.infer<typeof scheduleGridSnapshotSchema>;
type ScheduleCellBinding = ScheduleGridSnapshot["rows"][number]["bindings"][number];
export type TargetOccurrence = Extract<TargetResolution, { kind: "target" }>["occurrences"][number];
type TargetRefusalCode = Extract<TargetResolution, { kind: "refused" }>["code"];

/** What one staged value may be: exactly what `/pe/targets/stage` accepts. */
const parameterValueSchema = targetsStageRequestSchema.shape.value.unwrap();
export type ParameterValue = z.infer<typeof parameterValueSchema>;

/**
 * `parameter-values` Work, the one owner of staged values: an entry per canonical target, keyed by
 * `canonicalTargetKey`. `name` is what the staging view showed; display only, never identity.
 */
export const parameterValuesDocSchema = z
  .strictObject({
    targets: z.record(
      z.string(),
      z.strictObject({
        target: canonicalTargetSchema,
        name: z.string().nullable(),
        value: parameterValueSchema,
      }),
    ),
  })
  .superRefine((doc, ctx) => {
    for (const [key, entry] of Object.entries(doc.targets))
      if (key !== canonicalTargetKey(entry.target))
        ctx.addIssue({
          code: "custom",
          path: ["targets", key],
          message: "A staged value is keyed by its canonical target",
        });
  });
export type ParameterValuesDoc = z.infer<typeof parameterValuesDocSchema>;

/** One retained schedule reading, as a view: its id is the reading's content id. */
export interface ScheduleView {
  readonly reading: string;
  readonly snapshot: ScheduleGridSnapshot;
}

type Owned =
  | { readonly kind: "target"; readonly target: CanonicalTarget; readonly name: string | null }
  | { readonly kind: "refused"; readonly code: TargetRefusalCode; readonly message: string };

const blockers: Record<string, readonly [TargetRefusalCode, string]> = {
  CalculatedField: ["calculated", "A calculated field has no parameter to write"],
  CombinedParameterField: ["combined", "A combined field joins several parameters; edit each one"],
  NonStandardDisplay: ["non-standard-display", "The cell shows a formatted value, not a parameter"],
  ParameterNotFound: ["parameter-missing", "This family does not carry the parameter"],
  ReadOnlyParameter: ["read-only", "Revit reports this parameter as read-only"],
};

const refused = (code: TargetRefusalCode, message: string): Owned => ({
  kind: "refused",
  code,
  message,
});

/** The one owner a binding writes, or why it writes none. */
export function ownerOf(binding: ScheduleCellBinding): Owned {
  const blocked = blockers[binding.blocker];
  if (blocked) return refused(...blocked);
  if (binding.parameterId == null)
    return refused("parameter-missing", "The cell names no parameter");
  if (!binding.isEditable) return refused("read-only", "The cell is not editable");
  const owners = [...new Set(binding.targets.map((t) => t.uniqueId ?? null))];
  if (owners.length === 0 || owners.includes(null))
    return refused("no-target", "The reading kept no stable owner for this cell");
  const type = binding.isTypeParameter;
  if (owners.length > 1 || binding.hasMixedValues)
    return refused(
      "grouped-varies",
      type
        ? `The row spans ${owners.length} types; open the group to edit one type`
        : `The row is grouped over ${owners.length} elements; open the group to edit one element`,
    );
  return {
    kind: "target",
    target: {
      ownerKind: type ? "element-type" : "element",
      stableTargetId: owners[0]!,
      parameterId: binding.parameterId,
      scope: type ? "type" : "instance",
    },
    name: binding.parameterName ?? null,
  };
}

const cellAt = (view: ScheduleView, row: number, column: number) => {
  const found = view.snapshot.rows.find((r) => r.rowNumber === row);
  const binding = found?.bindings.find((b) => b.columnNumber === column);
  return found && binding ? { row: found, binding } : null;
};

/** Every cell, across the views, that writes exactly this target. */
export function occurrencesOf(
  target: CanonicalTarget,
  views: ReadonlyArray<ScheduleView>,
): TargetOccurrence[] {
  const key = canonicalTargetKey(target);
  return views.flatMap((view) =>
    view.snapshot.rows.flatMap((row) =>
      row.bindings.flatMap((binding) => {
        const owned = ownerOf(binding);
        return owned.kind === "target" && canonicalTargetKey(owned.target) === key
          ? [
              {
                reading: view.reading,
                scheduleName: view.snapshot.scheduleName,
                row: row.rowNumber,
                column: binding.columnNumber,
                elementIds: [...row.subjectIds].sort((a, b) => a - b),
                displayValue: binding.displayValue ?? null,
              },
            ]
          : [];
      }),
    ),
  );
}

/** The elements a target's value stands for, across its occurrences. */
export const affectedBy = (occurrences: ReadonlyArray<TargetOccurrence>): number[] =>
  [...new Set(occurrences.flatMap((o) => o.elementIds))].sort((a, b) => a - b);

/**
 * Resolves one cell of `views` (its own reading among them) to its canonical target, with every
 * other cell and element that target reaches.
 */
export function resolveCell(cell: ViewCell, views: ReadonlyArray<ScheduleView>): TargetResolution {
  const view = views.find((v) => v.reading === cell.reading);
  const refusal = (code: TargetRefusalCode, message: string): TargetResolution => ({
    kind: "refused",
    cell,
    code,
    message,
  });
  if (!view) return refusal("reading-unavailable", `Reading ${cell.reading} is not retained`);
  const found = cellAt(view, cell.row, cell.column);
  if (!found)
    return refusal("unknown-cell", `Row ${cell.row}, column ${cell.column} has no binding`);
  const owned = ownerOf(found.binding);
  if (owned.kind === "refused") return refusal(owned.code, owned.message);
  const occurrences = occurrencesOf(owned.target, views);
  return {
    kind: "target",
    cell,
    target: owned.target,
    name: owned.name,
    seen: {
      rawValue: found.binding.rawValue ?? null,
      displayValue: found.binding.displayValue ?? null,
    },
    occurrences,
    affected: affectedBy(occurrences),
  };
}

/** The value staged for whatever target this cell writes, or null when none is staged. */
export function stagedAt(
  view: ScheduleView,
  row: number,
  column: number,
  work: ParameterValuesDoc | null,
): ParameterValue | null {
  const found = cellAt(view, row, column);
  const owned = found ? ownerOf(found.binding) : null;
  if (!owned || owned.kind !== "target" || !work) return null;
  return work.targets[canonicalTargetKey(owned.target)]?.value ?? null;
}
