import {
  authorLabel,
  cellTargetId,
  type Author,
  settingsFieldPointer,
  unreviewed,
  type CellTarget,
  type CellWrite,
  type JsonValue,
  type SettingTier,
} from "@pe/host-contracts/agent";
import { useMemo, useRef, useState } from "react";
import {
  servedCells,
  type EnumChoice,
  type SheetSlot,
  type StateCellData,
} from "@pe/host-contracts/agent/slots";
import { decode, subjectCode, subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-ref";
import { useMention } from "@pe/web-kernel/attention";
import {
  Grid,
  gridRefusalOf,
  type GridActiveCell,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridHandle,
  type GridRefusal,
} from "@pe/ui/grid";
import { List, useCollection } from "@pe/ui/list";
import { Button, Empty } from "@pe/ui/write";
import type { WorkDoor, WorkOutcome } from "./use-work";

export interface SheetProps {
  readonly slot: SheetSlot;
  readonly work: WorkDoor | null;
  readonly read?: unknown;
  readonly search?: Record<string, unknown>;
  readonly readOnly?: string | null;
  readonly settingLock?: string;
  readonly setting?: { readonly tier: SettingTier; readonly owner: string };
  readonly onWorkOutcome?: (outcome: WorkOutcome) => void;
  readonly onUndo?: () => void | Promise<void>;
}

type Choice = EnumChoice & { key: string };
type Staged = {
  readonly value?: unknown;
  readonly delete?: true;
  readonly by?: Author;
  readonly acceptedBy?: Author;
};
export interface SheetRow {
  readonly id: string;
  readonly cell: StateCellData;
  readonly label: string;
  readonly unit?: string;
  readonly ref?: string;
  readonly refusal?: string;
  readonly field?: string;
  readonly choices: readonly Choice[];
}

const keyOf = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const textOf = (value: unknown) => (value == null ? "" : keyOf(value));

function drawRow(slot: SheetSlot, cell: StateCellData, read: unknown): SheetRow {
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
    choices: choices.map((c) => ({ ...c, key: keyOf(c.value) })),
  };
}

const cellText = (row: SheetRow, value: unknown) =>
  textOf(row.field && typeof value === "object" && value ? Reflect.get(value, row.field) : value);
const elementOf = (code: string) => {
  const ref = decode(code);
  return ref.ok &&
    ref.value.keyKind === "UniqueId" &&
    subjectCode({ keyKind: "UniqueId", key: ref.value.key }) === code
    ? ref.value.key
    : null;
};
const writeOf = (row: SheetRow, target: CellTarget, edit: GridCellEdit): CellWrite => {
  if (edit.intent === "drop-draft") return { target, drop: true };
  if (edit.intent === "clear") return { target, clear: true };
  const choice = row.choices.find((c) => c.key === edit.value);
  if (!choice) return { target, text: edit.value };
  const value = (row.field ? { [row.field]: choice.value } : choice.value) as JsonValue;
  return { target, value };
};
const gestureLabel = (sent: readonly { readonly edit: GridCellEdit; readonly row: SheetRow }[]) => {
  if (sent.every(({ edit }) => edit.intent === "drop-draft")) {
    return sent.length === 1
      ? `Drop draft for ${sent[0]!.row.label}`
      : `Drop ${sent.length} drafts`;
  }
  if (sent.every(({ edit }) => edit.intent === "clear")) {
    return sent.length === 1 ? `Clear ${sent[0]!.row.label}` : `Clear ${sent.length} cells`;
  }
  return sent.length === 1 ? `Edit ${sent[0]!.row.label}` : `Edit ${sent.length} cells`;
};

export function planSheetCommit(
  rows: readonly SheetRow[],
  edits: readonly GridCellEdit[],
  resolve: {
    readonly targetOf: (row: SheetRow) => CellTarget | null;
    readonly lockOf: (row: SheetRow) => string | null;
    readonly settingLock: string;
    readonly closed: string | null;
  },
):
  | {
      readonly ok: true;
      readonly label: string;
      readonly sent: readonly {
        readonly edit: GridCellEdit;
        readonly row: SheetRow;
        readonly write: CellWrite;
      }[];
    }
  | { readonly ok: false; readonly refused: readonly Omit<GridRefusal, "id">[] } {
  const refused: Omit<GridRefusal, "id">[] = [];
  const sent: { readonly edit: GridCellEdit; readonly row: SheetRow; readonly write: CellWrite }[] =
    [];
  for (const edit of edits) {
    const row = rows.find((candidate) => candidate.id === edit.rowId);
    if (!row) {
      refused.push({
        rowId: edit.rowId,
        columnKey: edit.columnKey,
        text: edit.value,
        reason: edit.lockReason ?? "Cell is no longer on this sheet",
      });
      continue;
    }
    const lock = edit.locked
      ? (edit.lockReason ?? resolve.lockOf(row) ?? "Cell is read-only")
      : resolve.lockOf(row);
    if (lock) {
      refused.push({
        rowId: edit.rowId,
        columnKey: edit.columnKey,
        text: edit.value,
        reason: lock,
      });
      continue;
    }
    const target = resolve.targetOf(row);
    if (!target) {
      refused.push({
        rowId: edit.rowId,
        columnKey: edit.columnKey,
        text: edit.value,
        reason:
          row.cell.home.at === "setting"
            ? resolve.settingLock
            : (resolve.closed ?? "Cell cannot be edited"),
      });
      continue;
    }
    sent.push({ edit, row, write: writeOf(row, target, edit) });
  }
  if (refused.length > 0) return { ok: false, refused };
  return { ok: true, sent, label: gestureLabel(sent) };
}

const sourceWords = ({ cell, ref }: SheetRow, model: string) => {
  const home = ref?.replace(/^work:([^/]+)\/.*$/, "in /$1");
  const from = (words: string) => (home ? `${words} ${home}` : words);
  const differs = cell.drift.stagedDiffersFromModel === true;
  return [
    cell.source === "none" ? "no value" : differs ? cell.source : from(cell.source),
    differs && from(`model ${model || "blank"}`),
    cell.freshness !== "fresh" && cell.freshness,
  ]
    .filter(Boolean)
    .join(" · ");
};

const COLUMNS: readonly GridColumn<SheetRow>[] = [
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

export async function stageGridEdits(
  work: WorkDoor,
  sent: readonly { readonly edit: GridCellEdit; readonly write: CellWrite }[],
  label: string,
  onOutcome?: (outcome: WorkOutcome) => void,
): Promise<Omit<GridRefusal, "id">[]> {
  const outcome = await work.edit(
    sent.map(({ write }) => write),
    label,
  );
  onOutcome?.(outcome);
  if (outcome.ok) return [];
  const reasons = new Map(
    outcome.cells?.map(({ target, reason }) => [cellTargetId(target), reason]),
  );
  const held = reasons.size ? "Not staged: another cell in this edit was refused" : outcome.error;
  return sent
    .map(({ edit, write }) => ({ edit, own: reasons.get(cellTargetId(write.target)) }))
    .sort((a, b) => Number(!a.own) - Number(!b.own))
    .map(({ edit, own }) => ({
      rowId: edit.rowId,
      columnKey: edit.columnKey,
      text: edit.value,
      reason: own ?? held,
    }));
}

export function Choices(p: {
  label: string;
  choices: readonly Choice[];
  choose: (text: string) => void;
}) {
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

function settingsDocOf(
  work: WorkDoor | null,
  setting: SheetProps["setting"],
  owner: string,
): unknown {
  if (!work) return undefined;
  const boundSetting =
    setting &&
    work.bound?.find(
      ({ key }) =>
        key.binding === "file" &&
        key.route === "settings" &&
        key.file.path === `Settings/${owner}.json` &&
        (setting.tier === "project"
          ? key.file.home.startsWith("project:")
          : key.file.home === setting.tier),
    );
  return boundSetting ? boundSetting.doc : work.doc;
}

export function Sheet({
  slot,
  work,
  read,
  search = {},
  readOnly,
  settingLock = "Saved at its home. Change it in Settings",
  setting,
  onWorkOutcome,
  onUndo,
}: SheetProps) {
  const mention = useMention();
  const gridRef = useRef<GridHandle>(null);
  const [typedOnly, setTypedOnly] = useState(false);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [active, setActive] = useState<GridActiveCell<SheetRow> | null>(null);

  const served = useMemo(() => servedCells(read) ?? [], [read]);
  const all = served
    .filter((cell) => cell.binding in slot.bindings)
    .map((cell) => drawRow(slot, cell, read));
  const typed = all.filter((row) => row.cell.pending);
  const shown = typedOnly ? typed : all;
  const from = read !== undefined ? slot.from?.(read, search) : null;
  const empty = slot.empty?.(read ?? null);
  const said = read !== undefined ? slot.note?.(read) : null;

  const targetOf = ({ cell }: SheetRow): CellTarget | null => {
    const { home, binding, row: subject } = cell;
    if (home.at === "setting")
      return setting && home.owner === setting.owner && home.tiers.includes(setting.tier)
        ? { at: "setting", tier: setting.tier, owner: home.owner, path: home.path }
        : null;
    if (!work?.key) return null;
    const element = home.at === "parameter" && subject !== undefined && elementOf(subject);
    return element
      ? { at: "parameter", element, parameter: home.parameter }
      : {
          at: "cell",
          product: work.key.route,
          cell: binding,
          ...(subject !== undefined && { subject }),
        };
  };
  const closed =
    readOnly ??
    (!work
      ? "Work is unavailable"
      : (work.error ?? (work.doc === undefined ? "Reading Work…" : null)));
  const lockOf = (row: SheetRow) =>
    row.refusal ?? (targetOf(row) ? closed : row.cell.home.at === "setting" ? settingLock : closed);
  const stagedSetting = ({ cell: { home } }: SheetRow) => {
    if (home.at !== "setting" || home.owner !== setting?.owner) return undefined;
    const doc = settingsDocOf(work, setting, home.owner);
    const fields = (doc as { fields?: Record<string, { edit?: Staged | null }> } | undefined)
      ?.fields;
    return fields?.[settingsFieldPointer([...home.path])]?.edit ?? undefined;
  };

  const cellOf = (row: SheetRow, column: GridColumn<SheetRow>): GridCellData => {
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
    const staged = stagedSetting(row);
    const edit = staged ?? cell.pending;
    const by = edit?.by;
    const cleared = Boolean(staged?.delete);
    return {
      value: cleared ? "" : cellText(row, staged ? staged.value : cell.value),
      stagedBy: by,
      editable: !lock,
      lockReason: lock ?? undefined,
      hint:
        lock ??
        (by &&
          `${cleared ? "Cleared" : "Staged"} by ${authorLabel[by]}${unreviewed(edit) ? ", not reviewed" : edit?.acceptedBy ? ", accepted" : ""} · Delete drops draft, Shift+Delete clears value`),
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
    const planned = planSheetCommit(all, edits, { targetOf, lockOf, settingLock, closed });
    if (!planned.ok) {
      const next = gridRefusalOf(planned.refused);
      setRefusal(next);
      if (next) onWorkOutcome?.({ ok: false, stale: false, error: next.reason });
      return;
    }
    if (!work || !planned.sent.length) return;
    const refused = await stageGridEdits(work, planned.sent, planned.label, onWorkOutcome);
    setRefusal(
      (was) =>
        gridRefusalOf(refused) ??
        (was && edits.some((edit) => edit.rowId === was.rowId) ? null : was),
    );
  };

  const activeRow = active?.column.key === "value" ? active.row : null;
  const activeLock = activeRow ? lockOf(activeRow) : null;
  const activeStaged = activeRow
    ? Boolean(stagedSetting(activeRow) ?? activeRow.cell.pending)
    : false;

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
      <div className="flex flex-wrap items-center gap-1">
        <Button
          kind="quiet"
          pressed={typedOnly}
          label={typedOnly ? "Show every cell" : "Show typed cells only"}
          onPress={() => setTypedOnly(!typedOnly)}
        >
          typed only ({typed.length})
        </Button>
        {activeRow && (
          <>
            <Button
              kind="quiet"
              label={`Drop draft for ${activeRow.label}`}
              refusal={activeLock ?? (activeStaged ? null : "No draft staged on this cell")}
              onPress={() => gridRef.current?.clearSelection("drop-draft")}
            >
              Drop draft
            </Button>
            <Button
              kind="quiet"
              label={`Clear value for ${activeRow.label}`}
              refusal={activeLock}
              onPress={() => gridRef.current?.clearSelection("clear")}
            >
              Clear value
            </Button>
          </>
        )}
      </div>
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
          ref={gridRef}
          ariaLabel="Sheet cells"
          className="w-full"
          height={`min(${30 + shown.length * 24}px, 70dvh)`}
          columns={COLUMNS}
          rows={shown}
          getRowId={(row) => row.id}
          getCell={cellOf}
          onCommit={commit}
          onUndo={onUndo}
          onRefusal={(next) => {
            setRefusal(next);
            onWorkOutcome?.({ ok: false, stale: false, error: next.reason });
          }}
          onActiveCellChange={setActive}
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
