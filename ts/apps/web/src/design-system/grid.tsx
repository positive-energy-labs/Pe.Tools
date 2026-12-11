/**
 * `@pe/ui/grid` specimen: a seeded 350×12 MEP parameter matrix over a swatch-local stand-in for
 * Host Work. The stand-in answers each commit after a delay: it writes in-range values and refuses
 * the rest with a reason, so the grid shows async commit, refusal, Revit drift and a Pea-staged
 * edit on real rows. It is a fixture: nothing here reaches a Host or a model.
 */
import { useCallback, useRef, useState, type ComponentProps } from "react";
import { Section } from "@pe/ui/pane";
import { Button, OutcomeLine } from "@pe/ui/write";
import {
  Grid,
  type GridActiveCell,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";

type Row = { id: string; values: Record<string, string> };
type Rule = { min: number; max: number };

const COLUMNS: readonly (GridColumn<Row> & { rule?: Rule })[] = [
  { key: "mark", label: "Mark", width: 96, editable: false, pinned: true },
  { key: "family", label: "Family", width: 150 },
  { key: "level", label: "Level", width: 84 },
  { key: "system", label: "System", width: 120 },
  {
    key: "cfm",
    label: "Airflow",
    unit: "CFM",
    width: 180,
    kind: "number",
    rule: { min: 0, max: 20000 },
  },
  { key: "esp", label: "ESP", unit: "in.wg", width: 84, kind: "number", rule: { min: 0, max: 6 } },
  {
    key: "fpm",
    label: "Velocity",
    unit: "FPM",
    width: 180,
    kind: "number",
    rule: { min: 0, max: 4000 },
  },
  { key: "w", label: "Width", unit: "in", width: 76, kind: "number", rule: { min: 4, max: 120 } },
  { key: "h", label: "Height", unit: "in", width: 76, kind: "number", rule: { min: 4, max: 120 } },
  { key: "hp", label: "Motor", unit: "HP", width: 76, kind: "number", rule: { min: 0, max: 200 } },
  {
    key: "volts",
    label: "Voltage",
    unit: "V",
    width: 84,
    kind: "number",
    rule: { min: 115, max: 480 },
  },
  { key: "note", label: "Comment", width: 180 },
];
const RULES = new Map(COLUMNS.flatMap((c) => (c.rule ? [[c.key, c.rule] as const] : [])));
const LABELS = new Map(COLUMNS.map((c) => [c.key, c.label]));

/** mulberry32: the same 350 rows on every load, so a drive can name a cell by its value. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const KINDS = [
  { prefix: "AHU", family: "Air Handler", system: "Supply Air", cfm: [4000, 18000], hp: [10, 60] },
  { prefix: "VAV", family: "VAV Box", system: "Supply Air", cfm: [150, 1800], hp: [0, 0] },
  { prefix: "EF", family: "Exhaust Fan", system: "Exhaust Air", cfm: [300, 6000], hp: [1, 10] },
  { prefix: "SD", family: "Supply Diffuser", system: "Supply Air", cfm: [80, 600], hp: [0, 0] },
  { prefix: "RG", family: "Return Grille", system: "Return Air", cfm: [100, 900], hp: [0, 0] },
] as const;
const LEVELS = ["L1", "L2", "L3", "L4", "Roof"];
const VOLTS = ["120", "208", "277", "460"];

function seedRows(count: number): Row[] {
  const rand = seeded(20261211);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
  const between = ([lo, hi]: readonly [number, number], step = 1) =>
    Math.round((lo + rand() * (hi - lo)) / step) * step;
  return Array.from({ length: count }, (_, i) => {
    const kind = pick(KINDS);
    const terminal = kind.hp[1] === 0;
    return {
      id: `row-${i + 1}`,
      values: {
        mark: `${kind.prefix}-${i + 1}`,
        family: kind.family,
        level: pick(LEVELS),
        system: kind.system,
        cfm: String(between(kind.cfm, 10)),
        esp: (between([10, terminal ? 50 : 300]) / 100).toFixed(2),
        fpm: String(between([400, 2200], 25)),
        w: String(between([6, terminal ? 24 : 72], 2)),
        h: String(between([6, terminal ? 24 : 48], 2)),
        hp: terminal ? "0" : String(between(kind.hp)),
        volts: terminal ? "120" : pick(VOLTS),
        note: "",
      },
    };
  });
}
const ROWS = seedRows(350);

type Key = `${string}/${string}`;
const keyOf = (rowId: string, columnKey: string): Key => `${rowId}/${columnKey}`;
/** What the stand-in Host holds over the seed: writes, pending commits, Pea's staging, drift. */
type Overlay = Partial<Omit<GridCellData, "value">> & { value?: string };
/** Seeded marks a drive can find without scrolling: drift on row 2, Pea's staging on row 4. */
const SEEDED: ReadonlyMap<Key, Overlay> = new Map<Key, Overlay>([
  [keyOf("row-2", "cfm"), { drift: { revitValue: "1150" } }],
  [keyOf("row-4", "esp"), { value: "0.75", stagedBy: "pea" }],
  [keyOf("row-40", "cfm"), { drift: { revitValue: "980" } }],
]);

const why = (columnKey: string, value: string): string | null => {
  const rule = RULES.get(columnKey);
  if (!rule) return null;
  const n = Number(value);
  if (value === "" || Number.isNaN(n)) return `${LABELS.get(columnKey)} needs a number`;
  if (n < rule.min || n > rule.max)
    return `${LABELS.get(columnKey)} ${value} is outside ${rule.min}–${rule.max}`;
  return null;
};
const HOST_DELAY = 450;

/** The stand-in Host's last answer, drawn by write's one outcome line. */
type Event = ComponentProps<typeof OutcomeLine>;

function Describe({ active }: { active: GridActiveCell<Row> }) {
  const { row, column, cell } = active;
  const unit = column.unit ? ` ${column.unit}` : "";
  return (
    <div className="grid gap-1">
      <p>
        <span className="font-mono">{row.values.mark}</span> · {column.label}:{" "}
        <span className="font-mono">
          {cell.value || "—"}
          {unit}
        </span>
      </p>
      <p className="text-ink-2">
        {cell.pending
          ? "Host is writing this value."
          : cell.stagedBy === "pea"
            ? `Pea staged ${cell.value}${unit} for review; it is not in Revit yet.`
            : cell.drift
              ? `Revit now has ${cell.drift.revitValue}${unit}; this value is stale.`
              : cell.stagedBy === "human"
                ? "Staged by you."
                : cell.editable === false || column.editable === false
                  ? "Revit owns this value."
                  : "Type to edit; Enter commits through the Host."}
      </p>
    </div>
  );
}

export function GridSpecimen() {
  const [cells, setCells] = useState<ReadonlyMap<Key, Overlay>>(SEEDED);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [active, setActive] = useState<GridActiveCell<Row> | null>(null);
  const [event, setEvent] = useState<Event>({ kind: "ok", text: "Host ready" });
  const refusalId = useRef(0);

  const patch = (changes: readonly [Key, Overlay][]) =>
    setCells((prev) => {
      const next = new Map(prev);
      for (const [key, change] of changes) next.set(key, { ...prev.get(key), ...change });
      return next;
    });

  const getCell = useCallback(
    (row: Row, column: GridColumn<Row>): GridCellData => {
      const over = cells.get(keyOf(row.id, column.key));
      return { ...over, value: over?.value ?? row.values[column.key] ?? "" };
    },
    [cells],
  );

  /** The stand-in Host: one answer per batch after a delay, refusing out-of-range values. */
  const onCommit = async (edits: readonly GridCellEdit[]) => {
    patch(edits.map((e) => [keyOf(e.rowId, e.columnKey), { pending: true }]));
    setEvent({ kind: "busy", text: `Host writing ${edits.length} value(s)` });
    await new Promise((done) => setTimeout(done, HOST_DELAY));
    const bad = edits.flatMap((e) => {
      const reason = why(e.columnKey, e.value);
      return reason ? [{ edit: e, reason }] : [];
    });
    const good = edits.filter((e) => !bad.some((b) => b.edit === e));
    patch([
      ...good.map((e): [Key, Overlay] => [
        keyOf(e.rowId, e.columnKey),
        { value: e.value, pending: false, stagedBy: "human", drift: null },
      ]),
      ...bad.map(({ edit }): [Key, Overlay] => [
        keyOf(edit.rowId, edit.columnKey),
        { pending: false },
      ]),
    ]);
    // The newest refusal replaces the last; a write landing on the refused cell answers it.
    const first = bad[0];
    const next: GridRefusal | null = first
      ? {
          id: ++refusalId.current,
          rowId: first.edit.rowId,
          columnKey: first.edit.columnKey,
          text: first.edit.value,
          reason: first.reason,
        }
      : null;
    setRefusal(
      (prev) =>
        next ??
        (prev && good.some((e) => e.rowId === prev.rowId && e.columnKey === prev.columnKey)
          ? null
          : prev),
    );
    setEvent(
      first
        ? { kind: "refused", text: `Host refused: ${first.reason}` }
        : { kind: "ok", text: `Host wrote ${good.length} value(s)` },
    );
  };

  const stagePea = () => {
    patch([[keyOf("row-3", "cfm"), { value: "1450", stagedBy: "pea", drift: null }]]);
    setEvent({ kind: "ok", text: "staged row 3 airflow 1450 CFM", by: "pea" });
  };
  const drift = () => {
    patch([[keyOf("row-1", "fpm"), { drift: { revitValue: "1875" } }]]);
    setEvent({ kind: "ok", text: "Revit changed row 1 velocity to 1875 FPM" });
  };

  const staged = [...cells.values()].filter((c) => c.stagedBy).length;
  const pending = [...cells.values()].filter((c) => c.pending).length;

  return (
    <Section label="grid · 350×12 MEP parameters over a stand-in Host">
      <div data-swatch="grid" className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button label="Pea stages an edit" onPress={stagePea} />
          <Button label="Revit drifts a value" onPress={drift} />
          <OutcomeLine {...event} />
        </div>
        <p className="text-ink-2">
          Stand-in Host: numbers outside each column's range are refused (try 99999 in Airflow).
        </p>
        <Grid
          ariaLabel="MEP parameters"
          columns={COLUMNS}
          rows={ROWS}
          getRowId={(row) => row.id}
          getCell={getCell}
          onCommit={onCommit}
          refusal={refusal}
          onActiveCellChange={setActive}
          height={440}
        />
        <p className="flex justify-between gap-2 text-ink-2">
          <span>
            {ROWS.length} rows × {COLUMNS.length} columns · {staged} staged · {pending} pending
          </span>
          <span className="truncate text-ink-mute">
            Enter / F2 / type to edit · Tab / Enter advance · Shift+Arrows range · Ctrl+C / Ctrl+V
            TSV
          </span>
        </p>
        {/* Fixed min height (96px) so moving between cells never shifts the page under the pointer. */}
        <div className="min-h-24 border-t border-line p-gutter">
          {active ? (
            <Describe active={active} />
          ) : (
            <p className="text-ink-mute">Select a cell to inspect details.</p>
          )}
        </div>
      </div>
    </Section>
  );
}
