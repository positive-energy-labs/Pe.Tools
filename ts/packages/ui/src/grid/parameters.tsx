import type {
  ActionReceipt,
  CellTarget,
  CellWrite,
  ParameterValuesDoc,
  scheduleGridSnapshotSchema,
} from "@pe/host-contracts/agent";
import { canonicalTargetKey } from "@pe/host-contracts/agent/canonical-target";
import { authorLabel } from "@pe/host-contracts/agent/author";
import { suggestionsLeftWaitingText } from "@pe/host-contracts/agent/draft";
import type { RevitDetailParameterValues } from "@pe/host-contracts/generated";
import type { Outcome } from "../write/command.ts";
import type { GridCellData, GridCellEdit, GridColumn } from "./grid.tsx";
import { formatParameterValue, parameterWords, type NameOf } from "./cell-words.ts";
import { ReviewList } from "./review-list.tsx";
import { useGridStaging, type EditWork, type WorkOutcome } from "./staging.ts";
export * from "./cell-words.ts";
export * from "./review-list.tsx";
export * from "./staging.ts";
export * from "./put-back.tsx";

type Observed = RevitDetailParameterValues.Res.ParameterTarget;
type ScheduleRow = ReturnType<typeof scheduleGridSnapshotSchema.parse>["rows"][number];
interface ParameterCell extends GridCellData {
  observed?: Observed;
  target?: Extract<CellTarget, { at: "setting" }>;
  label?: string;
}
export function scheduleCell(
  row: ScheduleRow,
  column: { key: string },
  index: number,
): ParameterCell {
  const b = row.bindings?.find((x) => String(x.columnNumber) === column.key);
  const primary = b?.targets?.length === 1 ? b.targets[0] : undefined;
  const lockReason = !b
    ? "No binding"
    : !b.isEditable || b.blocker !== "None"
      ? b.blockerReason ||
        primary?.readOnlyReason ||
        (b.blocker !== "None" && b.blocker) ||
        "Read-only"
      : !primary
        ? b.hasMixedValues
          ? "Mixed values"
          : "No single owner"
        : undefined;
  return {
    value: b?.displayValue ?? row.values[index] ?? b?.rawValue ?? "",
    lockReason,
    observed: primary && {
      ...primary,
      displayUnit: b?.displayUnit ?? primary.displayUnit,
      displayValue: b?.displayValue ?? primary.displayValue,
    },
  };
}

function resolve(cell: ParameterCell, readOnly?: string | null) {
  const t = cell.observed;
  let target: CellTarget | undefined = cell.target;
  if (
    t?.uniqueId &&
    Number.isInteger(t.parameterId) &&
    (t.scope === "type" || t.scope === "instance")
  ) {
    const { uniqueId: stableTargetId, parameterId, scope } = t;
    const ownerKind = scope === "type" ? "element-type" : "element";
    target = { at: "parameter", canonical: { ownerKind, stableTargetId, parameterId, scope } };
  }
  const lockReason =
    readOnly ??
    cell.lockReason ??
    t?.readOnlyReason ??
    t?.displayUnit?.refusal ??
    (t?.isReadOnly
      ? "Parameter is read-only in Revit"
      : cell.editable === false
        ? "Read-only"
        : !target
          ? "No parameter owner or scope"
          : undefined);
  return { target, lockReason };
}
export interface ParameterPlan {
  readonly writes?: readonly {
    uniqueId?: string;
    parameter: string;
    value: unknown;
    unit?: string;
    clear?: boolean;
  }[];
  readonly before?: readonly Observed[];
  readonly types?: readonly RevitDetailParameterValues.Res.ParameterTypeReach[] | null;
}
const parameterWrite = (target: CellTarget, edit: GridCellEdit, observed?: Observed): CellWrite => {
  const obs = target.at === "parameter" && observed ? { observed } : {};
  if (edit.intent === "drop-draft") return { target, drop: true };
  return edit.intent === "clear"
    ? { target, clear: true, ...obs }
    : { target, text: edit.value, ...obs };
};

export function targetOutcome(
  targets?: ActionReceipt["targets"],
  error?: string,
  suggestionsWaiting?: number,
): Outcome {
  const rows = targets ?? [];
  const detail = rows
    .map(({ path, state }) => [path.filter((p) => p !== "edit").join(" / "), state].join(" · "))
    .join("\n");
  const summary = [...new Set(rows.map((r) => r.state))]
    .map((state) => `${rows.filter((r) => r.state === state).length} ${state}`)
    .join(" · ");
  const waiting = suggestionsWaiting ? suggestionsLeftWaitingText(suggestionsWaiting) : "";

  return {
    kind: error ? "error" : rows.some((r) => r.state !== "committed") ? "refused" : "ok",
    text:
      [error, summary || (!error && waiting ? "Completed" : ""), waiting]
        .filter(Boolean)
        .join(" · ") || "Completed",
    detail,
  };
}

export interface ParameterGrid<R> {
  rows: readonly R[];
  columns: readonly GridColumn<R>[];
  getRowId: (row: R) => string;
  bind: (row: R, column: GridColumn<R>, index: number) => ParameterCell;
  nameOf?: NameOf;
}
export function useParameterTable<R>(
  work: EditWork & { doc: ParameterValuesDoc | undefined },
  { bind, nameOf, ...grid }: ParameterGrid<R>,
  onOutcome: (result: WorkOutcome) => void,
  readOnly?: string | null,
) {
  const { rows, columns, getRowId } = grid;
  const staging = useGridStaging(onOutcome);
  const held = work.doc?.targets ?? {};
  const visible: ParameterValuesDoc["targets"] = {};
  const active = Object.values(held).filter((e) => e.edit || e.suggestion);
  if (active.length)
    for (const row of rows) {
      columns.forEach((column, index) => {
        const { target } = resolve(bind(row, column, index));
        if (target?.at !== "parameter") return;
        const key = canonicalTargetKey(target.canonical);
        if (held[key]?.edit || held[key]?.suggestion) visible[key] = held[key]!;
      });
    }
  const scope = { targets: visible };
  const targets = Object.keys(visible).filter((k) => visible[k]?.edit);
  const excluded = active.length - Object.keys(visible).length;
  const getCell = (row: R, column: GridColumn<R>, { col }: { col: number }): GridCellData => {
    const cell = bind(row, column, col);
    const { target, lockReason } = resolve(cell, readOnly);
    const heldEntry =
      target?.at === "parameter" ? held[canonicalTargetKey(target.canonical)] : undefined;
    const edit = heldEntry?.edit;
    const suggestion = heldEntry?.suggestion;
    const prior = cell.value;
    const stagedText = edit
      ? edit.delete
        ? ""
        : formatParameterValue(edit.value, cell.observed?.displayUnit)
      : undefined;
    const proposedText = suggestion
      ? suggestion.delete
        ? ""
        : formatParameterValue(suggestion.value, cell.observed?.displayUnit)
      : undefined;
    const hasDraft = Boolean(edit || suggestion);
    const hintParts: string[] = [];
    if (hasDraft) {
      if (lockReason) hintParts.push(lockReason);
      if (edit) hintParts.push(`${edit.delete ? "Cleared" : "Staged"} by ${authorLabel[edit.by]}`);
      if (suggestion)
        hintParts.push(`Pea proposes ${proposedText || "blank"} (was ${prior || "blank"})`);
      else if (edit) hintParts.push(`was ${prior || "blank"}`);
      if (cell.hint && cell.hint !== lockReason) hintParts.push(cell.hint);
    }
    return {
      ...cell,
      editable: !lockReason,
      lockReason,
      value: stagedText ?? proposedText ?? prior,
      priorValue: stagedText !== undefined || proposedText !== undefined ? prior : undefined,
      proposal: proposedText,
      stagedBy: edit?.by ?? cell.stagedBy,
      hint: hasDraft
        ? hintParts.join(" · ")
        : cell.editable === false
          ? cell.hint
          : (lockReason ?? cell.hint),
    };
  };
  const onCommit = async (edits: readonly GridCellEdit[]) => {
    const sent = [];
    const refuse = ({ rowId, columnKey, value: text }: GridCellEdit, reason: string) =>
      staging.refuse([{ rowId, columnKey, text, reason }]);
    for (const edit of edits) {
      const { rowId, columnKey, coord } = edit;
      const row = rows[coord.row];
      const column = columns[coord.col];
      if (row === undefined || !column || getRowId(row) !== rowId || column.key !== columnKey)
        return refuse(edit, "Table changed. Edit the cell again.");
      const cell = bind(row, column, coord.col);
      const { target, lockReason } = resolve(cell, readOnly);
      if (!target || lockReason) return refuse(edit, lockReason ?? "No parameter owner");
      sent.push({ edit, write: parameterWrite(target, edit, cell.observed), label: cell.label });
    }
    await staging.stage(
      work,
      sent,
      (sent.length === 1 && sent[0]?.label) || `Edit ${sent.length} cells`,
    );
  };
  const words = parameterWords(nameOf);
  const review = (
    <ReviewList
      work={work}
      words={words}
      scope={scope}
      readOnly={readOnly}
      onOutcome={onOutcome}
      current={([, id]) => {
        const o = id && visible[id]?.observed;
        return o ? (o.displayValue ?? o.rawValue) : undefined;
      }}
    />
  );
  const present = (raw: unknown) => {
    const { writes = [], before = [], types } = raw as ParameterPlan;
    const reach = types ?? [];
    const n =
      reach.every((t) => t.affectedCount != null) &&
      reach.reduce((sum, t) => sum + t.affectedCount!, 0);
    const summary = `${writes.length} ${writes.length === 1 ? "write" : "writes"}${n ? ` affecting ${n} placed elements` : ""}`;
    const sentence = [summary, excluded > 0 && `${excluded} unrelated excluded`]
      .filter(Boolean)
      .join(" · ");
    return {
      sentence,
      rows: [
        ...writes.map((w, i) => {
          const cur = before[i];
          const who = (w.uniqueId && nameOf?.(w.uniqueId)) ?? cur?.elementLabel ?? w.uniqueId;
          const to = w.clear
            ? "blank"
            : w.unit
              ? formatParameterValue({ value: String(w.value), unit: w.unit }, cur?.displayUnit)
              : String(w.value ?? "").trim() || "blank";
          return `${who} / ${w.parameter}: ${cur?.displayValue ?? cur?.rawValue ?? "unset"} → ${to}`;
        }),
        ...reach.map(
          (t) =>
            `${t.name ?? t.uniqueId} (type): ${t.affectedCount == null ? `affected instances unknown (${t.uncounted ?? "uncounted"})` : `affects ${t.affectedCount} placed`}`,
        ),
      ],
    };
  };
  return {
    grid: { ...grid, getCell, onCommit, onRefusal: staging.onRefusal, refusal: staging.refusal },
    review,
    words,
    present,
    targets,
    refusal: readOnly ?? (!targets.length ? "Nothing staged in view" : null),
  };
}
