/**
 * The live sheet every variant shares: `@pe/ui/grid` over one project schedule, with Revit's cell
 * semantics drawn where they bite. A column head says where its values live (type, combined,
 * count); the fact bar says what an edit to the active cell would write; a combined cell opens
 * into its parts; a grouped row opens into its elements.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Grid,
  gridRefusalOf,
  type GridBand,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Button, Input } from "@pe/ui/write";
import { PDFS } from "./fixtures/project.ts";
import {
  VARIES,
  accept,
  cellOf,
  reread,
  rowsOf,
  stage,
  unstage,
  useWork,
  type CellRead,
  type Intent,
  type ProjectSchedule,
  type Row,
} from "./model.ts";
import { headerOf, type ComposedField } from "./spec.ts";

export interface ActiveCell {
  readonly schedule: ProjectSchedule;
  readonly row: Row;
  readonly cell: CellRead;
}

const UNIT = "\u001f";
const collator = new Intl.Collator(undefined, { numeric: true });
const HOME_WORD: Readonly<Record<CellRead["home"], string>> = {
  instance: "",
  type: "type",
  combined: "combined",
  count: "counted",
  absent: "absent",
};

const widthOf = (field: ComposedField, kind: "text" | "number") => {
  if (field.ColumnWidth) return Math.round(Math.min(320, Math.max(60, field.ColumnWidth * 760)));
  if (field.CombinedParameters) return 132;
  const head = headerOf(field).length;
  return kind === "number"
    ? Math.max(88, Math.min(128, head * 4 + 40))
    : Math.max(104, Math.min(200, head * 7 + 28));
};

/** The parts of a combined cell, each typed on its own. Enter stages them as one step. */
function PartsEditor(p: { cell: CellRead; onDone: (encoded: string) => void }) {
  const [values, setValues] = useState(() =>
    p.cell.parts.map((part) => (part.cell.text === VARIES ? "" : part.cell.text)),
  );
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => form.current?.querySelector("input")?.focus());
    return () => cancelAnimationFrame(id);
  }, []);
  const reach = p.cell.reach;
  return (
    <form
      ref={form}
      className="grid w-64 gap-1 p-gutter"
      onSubmit={(e) => {
        e.preventDefault();
        p.onDone(values.join(UNIT));
      }}
    >
      {p.cell.parts.map((part, i) => (
        <label key={part.param} className="grid grid-cols-[1fr_6rem] items-center gap-2">
          <span className="min-w-0 truncate">
            {headerOf(part.cell.field)}
            <span className="block truncate font-mono text-ink-mute">{part.param}</span>
          </span>
          <Input
            aria-label={headerOf(part.cell.field)}
            value={values[i]}
            placeholder={part.cell.varies ? VARIES : undefined}
            onChange={(e) => setValues(values.with(i, e.target.value))}
          />
        </label>
      ))}
      <p className="text-ink-2">
        {p.cell.parts[0]?.cell.home === "type"
          ? `type · writes ${reach.elements} elements`
          : `writes ${reach.elements} elements`}
      </p>
      <div className="flex justify-end">
        <Button kind="commit" label="stage parts" type="submit" />
      </div>
    </form>
  );
}

/** Text typed or pasted over a combined cell, split back into its parts; null when it does not fit. */
function splitCombined(cell: CellRead, value: string): readonly string[] | null {
  if (value.includes(UNIT)) return value.split(UNIT);
  if (value.trim() === "") return cell.parts.map(() => "");
  const bits = value.split(/\s*[x×]\s*/i).map((bit) => bit.replace(/["”']/g, "").trim());
  return bits.length === cell.parts.length ? bits : null;
}

/** A cell read as the grid draws it: bold yours, pea Pea's, alarm where Revit moved, a lock's reason as its hint. */
export function gridCellOf(c: CellRead): GridCellData {
  return {
    value: c.text,
    stagedBy: c.staged?.by,
    drift: c.drift !== null ? { value: c.drift, label: c.drift || "blank" } : null,
    editable: c.lock === null,
    hint: c.lock ?? undefined,
    pick:
      c.home === "combined" && c.lock === null
        ? (choose) => <PartsEditor cell={c} onDone={choose} />
        : undefined,
    trail:
      c.staged?.by === "pea" && !c.staged.open ? (
        <span data-tone="pea" aria-label="accepted">
          ✓
        </span>
      ) : undefined,
  };
}

/** The grid's one commit path, as one undoable step: each edit becomes writes to its cell's targets. */
export function stageGridEdits(
  edits: readonly GridCellEdit[],
  where: string,
  resolve: (edit: GridCellEdit) => { cell: CellRead; tag: string } | null,
): GridRefusal | null {
  const refused: Omit<GridRefusal, "id">[] = [];
  const intents: (Intent & { edit: GridCellEdit })[] = [];
  let first = "";
  for (const edit of edits) {
    const hit = resolve(edit);
    if (!hit) continue;
    const c = hit.cell;
    first ||= `${hit.tag} · ${headerOf(c.field)}`;
    if (c.home === "combined") {
      const bits = splitCombined(c, edit.value);
      if (!bits) {
        refused.push({
          rowId: edit.rowId,
          columnKey: edit.columnKey,
          text: edit.value,
          reason: `${headerOf(c.field)} takes ${c.parts.length} values: ${c.parts.map((x) => headerOf(x.cell.field)).join(" x ")}`,
        });
        continue;
      }
      c.parts.forEach((part, i) =>
        intents.push({ targets: part.cell.targets, value: bits[i] ?? "", edit }),
      );
    } else if (edit.value !== VARIES) intents.push({ targets: c.targets, value: edit.value, edit });
  }
  for (const no of stage(
    "human",
    edits.length === 1 ? first : `${edits.length} cells in ${where}`,
    intents,
  )) {
    const hit = intents.find((x) => x.targets === no.targets);
    if (hit)
      refused.push({
        rowId: hit.edit.rowId,
        columnKey: hit.edit.columnKey,
        text: hit.edit.value,
        reason: no.reason,
      });
  }
  return gridRefusalOf(refused);
}

/** Ctrl+D: the selected range's top row, copied down. The grid keeps its range to itself, so this
 *  reads the selected cells off the page (a gap the proposal names). */
export function fillDownEdits(
  root: HTMLElement,
  textAt: (
    row: number,
    col: number,
  ) => { rowId: string; columnKey: string; value: string; editable: boolean } | null,
): GridCellEdit[] {
  const coords = [
    ...root.querySelectorAll<HTMLElement>('[role="gridcell"][aria-selected="true"]'),
  ].map((el) => el.dataset.gridCell!.split(":").map(Number) as [number, number]);
  if (coords.length < 2) return [];
  const top = Math.min(...coords.map(([r]) => r));
  return coords
    .filter(([r]) => r !== top)
    .flatMap(([r, c]): GridCellEdit[] => {
      const [to, from] = [textAt(r, c), textAt(top, c)];
      return to?.editable && from
        ? [
            {
              rowId: to.rowId,
              columnKey: to.columnKey,
              coord: { row: r, col: c },
              value: from.value,
            },
          ]
        : [];
    });
}

/** A cell's value as an edit carries it: a combined cell's parts ride together. */
export const editValueOf = (c: CellRead) =>
  c.home === "combined" ? c.parts.map((x) => x.cell.text).join(UNIT) : c.text;

export interface SheetProps {
  readonly schedule: ProjectSchedule;
  readonly showHidden?: boolean;
  readonly filter?: string;
  /** Only rows carrying a staged edit, a Pea reading or drift. */
  readonly touchedOnly?: boolean;
  readonly landed?: { readonly rowId: string; readonly columnKey: string } | null;
  readonly onActive?: (active: ActiveCell | null) => void;
  readonly empty?: ReactNode;
}

export function Sheet({
  schedule,
  showHidden,
  filter = "",
  touchedOnly,
  landed,
  onActive,
  empty,
}: SheetProps) {
  const s = useWork();
  const { def } = schedule;
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [active, setActive] = useState<ActiveCell | null>(null);
  const onActiveRef = useRef(onActive);
  onActiveRef.current = onActive;

  const fields = useMemo(
    () => def.fields.filter((f) => showHidden || !f.IsHidden),
    [def, showHidden],
  );
  const byKey = useMemo(() => new Map(fields.map((f) => [f.ParameterName, f])), [fields]);

  /** One read per cell per Work state. */
  const read = useMemo(() => {
    const cache = new Map<string, CellRead>();
    return (row: Row, field: ComposedField) => {
      const key = `${row.id}\n${field.ParameterName}`;
      let hit = cache.get(key);
      if (!hit) cache.set(key, (hit = cellOf(s, def, row, field)));
      return hit;
    };
  }, [s, def]);

  const rows = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    const sortField = sort ? byKey.get(sort.key) : undefined;
    let top = rowsOf(def).filter((row) => {
      const cells = fields.map((f) => read(row, f));
      if (touchedOnly && !cells.some((c) => c.staged || c.drift !== null)) return false;
      const hay = cells
        .map((c) => c.text)
        .join(" ")
        .toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    if (sort && sortField)
      top = top.toSorted(
        (a, b) => sort.dir * collator.compare(read(a, sortField).text, read(b, sortField).text),
      );
    return top.flatMap((row): Row[] =>
      open.has(row.id)
        ? [
            row,
            ...row.members.map((el) => ({
              id: el.id,
              tag: el.params.PE_G___TagInstance ?? "",
              members: [el],
              within: row.id,
            })),
          ]
        : [row],
    );
  }, [def, fields, byKey, read, filter, touchedOnly, sort, open]);

  // The rows an edit to the active cell would also write: same type, another row.
  const reachRows = useMemo(() => {
    const out = new Set<string>();
    if (!active || active.cell.reach.beyondRow === 0) return out;
    const typeIds = new Set(active.row.members.map((m) => m.typeId));
    for (const row of rows)
      if (row.id !== active.row.id && row.members.some((m) => typeIds.has(m.typeId)))
        out.add(row.id);
    return out;
  }, [active, rows]);

  const columns = useMemo(
    () =>
      fields.map((field, i): GridColumn<Row> => {
        const sample = rowsOf(def)[0];
        const probe = sample ? read(sample, field) : null;
        const kind = probe?.kind ?? "text";
        const word = field.IsHidden ? "hidden" : probe ? HOME_WORD[probe.home] : "";
        const dir = sort?.key === field.ParameterName ? sort.dir : 0;
        return {
          key: field.ParameterName,
          label: headerOf(field),
          width: widthOf(field, kind),
          kind,
          pinned: i === 0,
          head: (
            <button
              type="button"
              className="sf-head"
              data-hidden={field.IsHidden || undefined}
              onClick={() =>
                setSort(
                  dir === 0
                    ? { key: field.ParameterName, dir: 1 }
                    : dir === 1
                      ? { key: field.ParameterName, dir: -1 }
                      : null,
                )
              }
            >
              <span className="truncate">
                {headerOf(field)}
                {dir ? (dir === 1 ? " ↑" : " ↓") : ""}
              </span>
              <span className="truncate text-ink-mute">
                {[word, probe?.unit].filter(Boolean).join(" · ") || " "}
              </span>
            </button>
          ),
        };
      }),
    [fields, def, read, sort],
  );

  const bands = useMemo(() => {
    const out: GridBand[] = [];
    fields.forEach((f, i) => {
      const name = f.HeaderGroup;
      const last = out.at(-1);
      if (!name) return;
      if (last && last.to === i - 1 && last.key.startsWith(`${name}\n`))
        out[out.length - 1] = { ...last, to: i };
      else
        out.push({
          key: `${name}\n${i}`,
          from: i,
          to: i,
          node: <span className="caps text-ink-2">{name}</span>,
        });
    });
    return out.length ? out : undefined;
  }, [fields]);

  const toggle = (id: string) =>
    setOpen((was) => new Set(was.has(id) ? [...was].filter((x) => x !== id) : [...was, id]));

  const getCell = (row: Row, column: GridColumn<Row>): GridCellData => {
    const field = byKey.get(column.key)!;
    const c = read(row, field);
    const grouped = column.pinned && row.members.length > 1;
    const base = gridCellOf(c);
    return grouped
      ? {
          ...base,
          trail: (
            <button
              type="button"
              data-control="quiet"
              className="sf-fold"
              aria-expanded={open.has(row.id)}
              aria-label={`${row.tag}: ${row.members.length} elements`}
              onClick={() => toggle(row.id)}
            >
              <i>›</i>
            </button>
          ),
        }
      : base;
  };

  const onCommit = (edits: readonly GridCellEdit[]) =>
    setRefusal(
      stageGridEdits(edits, def.name, (edit) => {
        const row = rows.find((r) => r.id === edit.rowId);
        const field = byKey.get(edit.columnKey);
        return row && field ? { cell: read(row, field), tag: row.tag } : null;
      }),
    );

  const fillDown = (root: HTMLElement) =>
    onCommit(
      fillDownEdits(root, (r, c) => {
        const [row, col] = [rows[r], columns[c]];
        if (!row || !col) return null;
        const cell = read(row, byKey.get(col.key)!);
        return {
          rowId: row.id,
          columnKey: col.key,
          value: editValueOf(cell),
          editable: cell.lock === null,
        };
      }),
    );

  return (
    <div
      className="sf-sheet flex min-h-0 min-w-0 flex-1 flex-col"
      onKeyDown={(e) => {
        if (
          (e.ctrlKey || e.metaKey) &&
          e.key.toLowerCase() === "d" &&
          !(e.target as HTMLElement).matches("input")
        ) {
          e.preventDefault();
          fillDown(e.currentTarget);
        }
      }}
    >
      <Grid
        ariaLabel={def.name}
        className="min-h-0 flex-1"
        columns={columns}
        rows={rows}
        bands={bands}
        headerHeight={32}
        getRowId={(row) => row.id}
        getCell={getCell}
        onCommit={onCommit}
        refusal={refusal}
        landed={landed}
        rowAttrs={(row) => ({
          "data-sf-reach": reachRows.has(row.id) ? "" : undefined,
          "data-sf-member": row.within ? "" : undefined,
        })}
        empty={empty}
        onActiveCellChange={(a) => {
          const field = a ? byKey.get(a.column.key) : undefined;
          const next = a && field ? { schedule, row: a.row, cell: read(a.row, field) } : null;
          setActive(next);
          onActiveRef.current?.(next);
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ the fact bar */

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What an edit to this cell writes, in one line. */
export function reachSays(c: CellRead, row: Row): string {
  if (c.home === "count" || c.home === "absent") return c.lock ?? "";
  const parts =
    c.home === "combined" ? `${c.parts.map((p) => headerOf(p.cell.field)).join(" x ")} · ` : "";
  const typed = c.home === "type" || (c.home === "combined" && c.parts[0]?.cell.home === "type");
  if (!typed)
    return `${parts}instance · writes ${row.members.length === 1 ? "this element only" : `all ${row.members.length} elements in the row`}`;
  const beyond = c.reach.beyondRow
    ? `: this row and ${c.reach.beyondRow} more${c.reach.beyondSchedule ? `, ${c.reach.beyondSchedule} outside this schedule` : ""}`
    : "";
  return `${parts}type ${c.reach.typeNames.join(" + ")} · writes ${plural(c.reach.elements, "element")}${beyond}`;
}

/**
 * The active cell's facts in one fixed place (I4): where the value lives, what an edit writes,
 * what is staged over it and by whom, and what Revit holds now. Two rows tall whatever it says.
 */
export function FactBar({ active, hint }: { active: ActiveCell | null; hint?: string }) {
  const s = useWork();
  if (!active)
    return (
      <div className="sf-facts text-ink-mute">
        <span>
          {hint ??
            "Arrow keys move · type to edit · Shift+arrows select · Ctrl+C / Ctrl+V tables · Ctrl+D fills down"}
        </span>
        <span>&nbsp;</span>
      </div>
    );
  const schedule = s.schedules.find((x) => x.id === active.schedule.id) ?? active.schedule;
  const row = active.row;
  // Read again from the Work as it is now: an accept or a re-read changes facts the grid's cell keeps.
  const c = cellOf(s, schedule.def, row, active.cell.field);
  const typed = c.home === "type" || (c.home === "combined" && c.parts[0]?.cell.home === "type");
  const doc = c.staged?.source ? PDFS.find((d) => d.id === c.staged!.source!.doc) : undefined;
  return (
    <div className="sf-facts" data-sf-home={typed ? "type" : c.home}>
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="truncate text-ink-2">{schedule.def.name}</span>
        <span>›</span>
        <strong className="font-strong">{row.tag || "untagged"}</strong>
        <span>›</span>
        <span className="truncate">{headerOf(c.field)}</span>
        <span className="font-mono">
          {c.staged ? (
            <>
              <span className="text-ink-2">{c.read || "blank"}</span> →{" "}
              <span data-staged={c.staged.by} data-tone={c.staged.by === "pea" ? "pea" : undefined}>
                {c.text || "blank"}
              </span>
            </>
          ) : (
            c.text || "blank"
          )}
          {c.unit ? <span className="text-ink-mute"> {c.unit}</span> : null}
        </span>
        {c.varies && (
          <span className="truncate font-mono text-ink-2">
            {c.spread.map(([v, n]) => `${n} × ${v || "blank"}`).join(" · ")}
          </span>
        )}
      </span>
      <span className="flex min-w-0 items-center gap-2">
        <span
          className="sf-reach truncate"
          data-typed={typed && c.reach.beyondRow > 0 ? "" : undefined}
        >
          {reachSays(c, row)}
        </span>
        {c.staged?.by === "pea" && (
          <span className="flex flex-none items-center gap-1" data-tone="pea">
            pea{doc ? ` · ${doc.file}` : ""}
            {c.staged.source ? (
              <span className="font-mono"> · read {c.staged.source.confidence.toFixed(2)}</span>
            ) : null}
            {c.staged.open && (
              <Button kind="quiet" label="accept" onPress={() => accept(c.targets)} />
            )}
            <Button kind="quiet" label="drop" onPress={() => unstage(c.targets)} />
          </span>
        )}
        {c.staged?.by === "human" && (
          <Button kind="quiet" label="unstage" onPress={() => unstage(c.targets)} />
        )}
        {c.drift !== null && (
          <span className="flex flex-none items-center gap-1" data-tone="alarm">
            Revit now {c.drift || "blank"}
            <Button
              kind="quiet"
              label="re-read"
              hint="Take Revit's value as the read"
              onPress={() => reread(c.targets)}
            />
          </span>
        )}
      </span>
    </div>
  );
}
