import { authorLabel } from "@pe/host-contracts/agent";
import { useMemo, useState } from "react";
import {
  schemaOf,
  servedCells,
  type EnumChoice,
  type SheetSlot,
  type StateCellData,
} from "@pe/host-contracts/agent/slots";
import { subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-ref";
import { useMention } from "@pe/web-kernel/attention";
import {
  Grid,
  gridRefusalOf,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { List, useCollection } from "@pe/ui/list";
import { Button, Empty } from "@pe/ui/write";
import { workCellAt, type WorkDoor } from "./cell-handle";
import type { WorkOutcome } from "./use-work";

export interface SheetProps {
  readonly slot: SheetSlot;
  readonly work: WorkDoor | null;
  readonly read?: unknown;
  readonly search?: Record<string, unknown>;
  readonly readOnly?: string | null;
  readonly settingLock?: string;
  readonly onWorkOutcome?: (outcome: WorkOutcome) => void;
}

type Choice = EnumChoice & { key: string };
interface Row {
  readonly id: string;
  readonly cell: StateCellData;
  readonly label: string;
  readonly unit?: string;
  readonly ref?: string;
  readonly refusal?: string;
  readonly field?: string;
  readonly numeric: boolean;
  readonly choices: readonly Choice[];
}

const keyOf = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const textOf = (value: unknown) => (value == null ? "" : keyOf(value));

function drawRow(slot: SheetSlot, cell: StateCellData, read: unknown): Row {
  const b = slot.bindings[cell.binding]!;
  const layer = read === undefined ? undefined : b.model?.(read, cell.row);
  const fields = b.domain.kind === "object" ? Object.entries(b.domain.fields) : [];
  const [field, domain] = fields.length === 1 ? fields[0]! : [undefined, b.domain];
  const choices =
    domain.kind !== "enum"
      ? []
      : typeof domain.choices === "function"
        ? domain.choices(read, cell.row)
        : domain.choices;
  return {
    id: `${cell.binding}:${cell.row ?? ""}`,
    cell,
    label:
      (cell.row !== undefined && read !== undefined && b.rowLabel?.(read, cell.row)) ||
      b.label ||
      cell.binding,
    unit: layer?.unit || (domain.kind === "number" ? domain.unit : undefined),
    ref: layer?.ref,
    refusal: layer?.refusal,
    field,
    numeric: domain.kind === "number",
    choices: choices.map((c) => ({ ...c, key: keyOf(c.value) })),
  };
}

const cellText = (row: Row, value: unknown) =>
  textOf(row.field && typeof value === "object" && value ? Reflect.get(value, row.field) : value);
const cellValue = (row: Row, text: string): unknown => {
  const choice = row.choices.find((c) => c.key === text);
  const value = choice
    ? choice.value
    : text.trim() === ""
      ? null
      : row.numeric
        ? Number(text)
        : text;
  return value == null ? null : row.field ? { [row.field]: value } : value;
};
const bindingPath = ({ binding, row }: StateCellData): [string, ...string[]] => {
  const [first = binding, ...rest] = binding.split(".");
  return [first, ...rest, ...(row === undefined ? [] : [row])];
};
const sourceWords = ({ cell, ref }: Row, model: string) => {
  const from = (words: string) => (ref ? `${words} ${ref}` : words);
  const differs = cell.drift.stagedDiffersFromModel === true;
  return [
    cell.source === "none" ? "no value" : differs ? cell.source : from(cell.source),
    differs && from(`model ${model || "blank"}`),
    cell.freshness !== "fresh" && cell.freshness,
  ]
    .filter(Boolean)
    .join(" · ");
};

const COLUMNS: readonly GridColumn<Row>[] = [
  { key: "cell", label: "cell", width: 144, editable: false },
  {
    key: "value",
    label: "value",
    width: 112,
    format: (text, row) =>
      [row.choices.find((c) => c.key === text)?.label ?? text, row.unit].filter(Boolean).join(" "),
  },
  { key: "source", label: "source", width: 144, editable: false },
];

function Choices(p: { label: string; choices: readonly Choice[]; choose: (text: string) => void }) {
  const of = useCollection({
    nodes: p.choices.map((item) => ({ key: item.key, item })),
    text: (c) => c.label,
    refused: (c) => c.disabled ?? null,
    onPick: p.choose,
  });
  return (
    <div className="w-56">
      <List of={of} label={p.label} row={(c) => ({ title: c.label, sub: c.description })} />
    </div>
  );
}

export function Sheet({
  slot,
  work,
  read,
  search = {},
  readOnly,
  settingLock = "Saved at its home. Change it in Settings",
  onWorkOutcome,
}: SheetProps) {
  const mention = useMention();
  const [typedOnly, setTypedOnly] = useState(false);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);

  const served = useMemo(() => servedCells(read) ?? [], [read]);
  const all = served
    .filter((cell) => cell.binding in slot.bindings)
    .map((cell) => drawRow(slot, cell, read));
  const typed = all.filter((row) => row.cell.pending);
  const shown = typedOnly ? typed : all;
  const from = read !== undefined ? slot.from?.(read, search) : null;
  const empty = slot.empty?.(read ?? null);
  const said = read !== undefined ? slot.note?.(read) : null;

  const handle = (row: Row) =>
    work &&
    workCellAt(work, bindingPath(row.cell), {
      readOnly,
      onOutcome: onWorkOutcome,
      draft: slot.draft === true,
    });
  const lockOf = (row: Row) =>
    row.refusal ??
    (row.cell.home.at === "setting"
      ? settingLock
      : (handle(row)?.refusal ?? (work ? null : (readOnly ?? "Work is unavailable"))));

  const cellOf = (row: Row, column: GridColumn<Row>): GridCellData => {
    const { cell } = row;
    const model = cellText(row, cell.model);
    if (column.key === "cell") return { value: row.label };
    if (column.key === "source")
      return {
        value: sourceWords(row, model),
        hint:
          cell.drift.modelDrift === "unknown"
            ? "No receipt: whether the model changed beneath this value is unknown"
            : undefined,
      };
    const lock = lockOf(row);
    const by = cell.pending?.by;
    return {
      value: cellText(row, cell.value),
      stagedBy: by,
      editable: !lock,
      hint: lock ?? (by && `Staged by ${authorLabel[by]}`),
      drift:
        cell.drift.modelDrift === true
          ? { value: model || "blank", ...(cell.home.at === "store" ? { holder: "Store" } : {}) }
          : null,
      pick: row.choices.length
        ? (choose) => <Choices label={row.label} choices={row.choices} choose={choose} />
        : undefined,
    };
  };

  const commit = async (edits: readonly GridCellEdit[]) => {
    const refused: Omit<GridRefusal, "id">[] = [];
    const no = (edit: GridCellEdit, reason: string) =>
      refused.push({ rowId: edit.rowId, columnKey: edit.columnKey, text: edit.value, reason });
    const staged = edits.flatMap((edit) => {
      const row = all.find((candidate) => candidate.id === edit.rowId);
      const door = row && handle(row);
      if (!door) return [];
      const value = cellValue(row, edit.value);
      const parsed =
        value === null ? null : schemaOf(slot.bindings[row.cell.binding]!.domain).safeParse(value);
      if (door.refusal) no(edit, door.refusal);
      else if (parsed && !parsed.success)
        no(edit, parsed.error.issues[0]?.message ?? "Invalid value");
      else return [{ edit, ...door.editOf(parsed ? { value: parsed.data } : "clear") }];
      return [];
    });
    if (work && staged.length) {
      const outcome = await work.apply(
        staged.flatMap((one) => one.patches),
        { label: staged.length === 1 ? staged[0]!.label : `Edit ${staged.length} cells` },
      );
      onWorkOutcome?.(outcome);
      if (!outcome.ok) for (const { edit } of staged) no(edit, outcome.error);
    }
    setRefusal(
      (was) =>
        gridRefusalOf(refused) ??
        (was && edits.some((edit) => edit.rowId === was.rowId) ? null : was),
    );
  };

  const note = said ? (
    <p role="note" className="min-w-0 text-ink-2" data-sheet-note="">
      {said}
    </p>
  ) : null;
  if (empty)
    return (
      <>
        {note}
        <p className="text-ink-2">{empty}</p>
      </>
    );

  return (
    <section aria-label="Sheet" className="flex min-w-0 flex-col items-start gap-1">
      {from?.href ? (
        <a href={from.href} className="min-w-0 truncate text-ink-2" data-sheet-from="">
          {from.says}
        </a>
      ) : from ? (
        <p className="min-w-0 text-ink-2" data-sheet-from="">
          {from.says}
        </p>
      ) : null}
      {note}
      <Button
        kind="quiet"
        pressed={typedOnly}
        label={typedOnly ? "Show every cell" : "Show typed cells only"}
        onPress={() => setTypedOnly(!typedOnly)}
      >
        typed only ({typed.length})
      </Button>
      {!all.length ? (
        <Empty story="scope" exit="Open a subject to list its cells">
          Nothing on this sheet yet
        </Empty>
      ) : !shown.length ? (
        <Empty story="filter" exit="Show every cell to type one">
          No typed cells
        </Empty>
      ) : (
        <Grid
          ariaLabel="Sheet cells"
          className="w-full"
          height={`min(${30 + shown.length * 24}px, 70dvh)`}
          columns={COLUMNS}
          rows={shown}
          getRowId={(row) => row.id}
          getCell={cellOf}
          onCommit={commit}
          refusal={refusal}
          rowAttrs={({ cell, label }) => ({
            "data-subject": undefined,
            ...mention(subjectRefCodeSchema.safeParse(cell.row).data),
            "data-sheet-cell": label,
            "data-sheet-address":
              cell.row === undefined ? cell.binding : `${cell.binding}:${cell.row}`,
            "data-source": cell.source,
            "data-model-drift": String(cell.drift.modelDrift),
          })}
        />
      )}
    </section>
  );
}
