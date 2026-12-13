/**
 * Lens 1 · `Sheet` (Neon B zero-chrome workbook + Fable A/C target semantics & evidence).
 *
 * 100% viewport-width `@pe/ui/grid` with:
 * - Compact Binding & Formula Bar (target kind, reach across schedules, inline Combined editor,
 *   `<varies>` popover, quick Drift/Pea/Evidence triggers)
 * - `Type Map` sibling highlight toggle (lights up every row sharing the active Revit Type)
 * - Bottom Workbook Tab Rail with pending marks (bold yours, pea Pea's, alarm drift)
 * - Full support for BOTH Live Revit (`revit.detail.schedules`) and Fixture target store.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Grid,
  gridRefusalOf,
  type GridBand,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Button, Chip, Empty, Input } from "@pe/ui/write";
import { PDFS } from "./fixtures/project.ts";
import type {
  AsyncState,
  LiveScheduleCatalogEntry,
  LiveScheduleCellBinding,
  LiveScheduleColumn,
  LiveScheduleDetailEntry,
  LiveScheduleRow,
} from "./live-bridge.ts";
import {
  VARIES,
  accept,
  cellOf,
  factsOf,
  reread,
  rowsOf,
  stage,
  unstage,
  useWork,
  type CellRead,
  type Intent,
  type ProjectSchedule,
  type Row,
  type TargetKey,
} from "./model.ts";
import { CombinedBarEditor, MarkKey, VariesPopover, VoidHandoffLink } from "./parts.tsx";
import { headerOf, type ComposedField } from "./spec.ts";

const UNIT = "\u001f";
const collator = new Intl.Collator(undefined, { numeric: true });
const HOME_WORD: Readonly<Record<CellRead["home"], string>> = {
  instance: "",
  type: "type",
  combined: "combined",
  count: "counted",
  absent: "void",
};

const widthOf = (field: ComposedField, kind: "text" | "number") => {
  if (field.ColumnWidth) return Math.round(Math.min(320, Math.max(60, field.ColumnWidth * 760)));
  if (field.CombinedParameters) return 136;
  const head = headerOf(field).length;
  return kind === "number"
    ? Math.max(106, Math.min(136, head * 4 + 48))
    : Math.max(108, Math.min(200, head * 7 + 30));
};

function splitCombined(cell: CellRead, value: string): readonly string[] | null {
  if (value.includes(UNIT)) return value.split(UNIT);
  if (value.trim() === "") return cell.parts.map(() => "");
  const bits = value.split(/\s*[x×]\s*/i).map((bit) => bit.replace(/["”']/g, "").trim());
  return bits.length === cell.parts.length ? bits : null;
}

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
          reason: `${headerOf(c.field)} takes ${c.parts.length} values: ${c.parts.map((x) => headerOf(x.cell.field)).join(" × ")}`,
        });
        continue;
      }
      c.parts.forEach((part, i) =>
        intents.push({ targets: part.cell.targets, value: bits[i] ?? "", edit }),
      );
    } else if (edit.value !== VARIES) {
      intents.push({ targets: c.targets, value: edit.value, edit });
    }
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

export const editValueOf = (c: CellRead) =>
  c.home === "combined" ? c.parts.map((x) => x.cell.text).join(UNIT) : c.text;

/* ------------------------------------------------------------------ Fixture Sheet Lens */

export interface FixtureSheetLensProps {
  readonly schedule: ProjectSchedule;
  readonly openTabIds: readonly string[];
  readonly typeMap: boolean;
  readonly landed: { readonly rowId: string; readonly columnKey: string } | null;
  readonly onPickSchedule: (id: string) => void;
  readonly onOpenEvidence: (key?: TargetKey) => void;
}

export function FixtureSheetLens({
  schedule,
  openTabIds,
  typeMap,
  landed,
  onPickSchedule,
  onOpenEvidence,
}: FixtureSheetLensProps) {
  const s = useWork();
  const { def } = schedule;
  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [active, setActive] = useState<{ row: Row; field: ComposedField } | null>(null);
  const [formulaText, setFormulaText] = useState("");

  useEffect(() => {
    setActive(null);
    setFilter("");
    setSort(null);
    setRefusal(null);
  }, [schedule.id]);

  const fields = useMemo(
    () => def.fields.filter((f) => showHidden || !f.IsHidden),
    [def, showHidden],
  );
  const byKey = useMemo(() => new Map(fields.map((f) => [f.ParameterName, f])), [fields]);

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
      if (!words.length) return true;
      const hay = fields
        .map((f) => read(row, f).text)
        .join(" ")
        .toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    if (sort && sortField) {
      top = top.toSorted(
        (a, b) => sort.dir * collator.compare(read(a, sortField).text, read(b, sortField).text),
      );
    }
    return top.flatMap((row): Row[] =>
      openGroups.has(row.id)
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
  }, [def, fields, byKey, read, filter, sort, openGroups]);

  const activeCell = useMemo(
    () => (active ? read(active.row, active.field) : null),
    [active, read],
  );

  useEffect(() => {
    setFormulaText(activeCell?.text ?? "");
  }, [active?.row.id, active?.field.ParameterName, activeCell?.text]);

  // Sibling rows sharing the active cell's Revit Type (`Type Map` always highlights when on;
  // when off, highlights only while a type cell is active).
  const siblingRows = useMemo(() => {
    const out = new Set<string>();
    if (!active || !activeCell) return out;
    const isTyped =
      activeCell.home === "type" ||
      (activeCell.home === "combined" && activeCell.parts[0]?.cell.home === "type");
    if (!typeMap && !isTyped) return out;
    const typeIds = new Set(active.row.members.map((m) => m.typeId));
    for (const row of rows) {
      if (row.id !== active.row.id && row.members.some((m) => typeIds.has(m.typeId))) {
        out.add(row.id);
      }
    }
    return out;
  }, [active, activeCell, typeMap, rows]);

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
              className="r2s-head"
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
                {[word, probe?.unit].filter(Boolean).join(" · ") || "\u00a0"}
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
      if (last && last.to === i - 1 && last.key.startsWith(`${name}\n`)) {
        out[out.length - 1] = { ...last, to: i };
      } else {
        out.push({
          key: `${name}\n${i}`,
          from: i,
          to: i,
          node: <span className="caps text-ink-2">{name}</span>,
        });
      }
    });
    return out.length ? out : undefined;
  }, [fields]);

  const toggleGroup = (id: string) =>
    setOpenGroups((was) => new Set(was.has(id) ? [...was].filter((x) => x !== id) : [...was, id]));

  const getCell = (row: Row, column: GridColumn<Row>): GridCellData => {
    const field = byKey.get(column.key)!;
    const c = read(row, field);
    const grouped = column.pinned && row.members.length > 1;
    const ev = c.evidence;
    const evDoc = ev ? PDFS.find((d) => d.id === ev.doc) : null;

    let trail: GridCellData["trail"] = undefined;
    if (grouped) {
      trail = (
        <button
          type="button"
          data-control="quiet"
          className="r2s-fold"
          aria-expanded={openGroups.has(row.id)}
          aria-label={`${row.tag}: ${row.members.length} elements`}
          onClick={() => toggleGroup(row.id)}
        >
          <i>›</i>
        </button>
      );
    } else if (ev && c.targets[0]) {
      const targetKey = c.targets[0];
      trail = (
        <button
          type="button"
          className="r2s-ev-pip"
          data-status={ev.status}
          title={
            ev.status === "committed"
              ? `Committed target evidence (${evDoc?.file ?? ev.doc} · printed ${ev.printed})`
              : `PDF evidence (${evDoc?.file ?? ev.doc} · printed ${ev.printed})`
          }
          onClick={(e) => {
            e.stopPropagation();
            onOpenEvidence(targetKey);
          }}
        >
          {evDoc?.pageLabel ?? "PDF"}
        </button>
      );
    }

    return {
      value: c.text,
      stagedBy: c.staged?.by,
      drift: c.drift !== null ? { value: c.drift, label: c.drift || "blank" } : null,
      editable: c.lock === null,
      hint: c.lock ?? undefined,
      trail,
    };
  };

  const onCommit = (edits: readonly GridCellEdit[]) =>
    setRefusal(
      stageGridEdits(edits, def.name, (edit) => {
        const row = rows.find((r) => r.id === edit.rowId);
        const field = byKey.get(edit.columnKey);
        return row && field ? { cell: read(row, field), tag: row.tag } : null;
      }),
    );

  const commitFormula = () => {
    if (!active || !activeCell || activeCell.lock !== null || activeCell.home === "combined")
      return;
    if (formulaText === activeCell.text) return;
    onCommit([
      {
        rowId: active.row.id,
        columnKey: active.field.ParameterName,
        coord: { row: 0, col: 0 },
        value: formulaText,
      },
    ]);
  };

  const tabFacts = useMemo(() => new Map(s.schedules.map((sch) => [sch.id, factsOf(s, sch)])), [s]);

  const isTyped =
    activeCell &&
    (activeCell.home === "type" ||
      (activeCell.home === "combined" && activeCell.parts[0]?.cell.home === "type"));

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Compact Binding & Formula Bar (never blank at cold start) */}
      <div className="r2s-bar">
        {active && activeCell ? (
          <>
            <span className="inline-flex items-center gap-1 rounded-(--radius) border border-line bg-(--artifact) px-1.5 py-0.5 font-mono">
              <strong className="font-strong">{active.row.tag || "untagged"}</strong>
              <span className="text-ink-mute">/</span>
              <span>{headerOf(active.field)}</span>
            </span>

            {activeCell.missingOnFamily ? (
              <VoidHandoffLink paramName={active.field.ParameterName} />
            ) : (
              <>
                <Chip
                  tone={isTyped ? "caution" : activeCell.home === "combined" ? "pea" : undefined}
                >
                  {isTyped
                    ? `type · reaches ${activeCell.reach.elements} elements across ${activeCell.reach.scheduleCount} schedule${activeCell.reach.scheduleCount === 1 ? "" : "s"}`
                    : activeCell.home === "combined"
                      ? `combined · ${activeCell.parts.length} params`
                      : activeCell.varies
                        ? `grouped <varies> · ${active.row.members.length}`
                        : activeCell.home}
                </Chip>

                {activeCell.home === "combined" ? (
                  <CombinedBarEditor cell={activeCell} tag={active.row.tag} />
                ) : activeCell.varies ? (
                  <VariesPopover
                    cell={activeCell}
                    tag={active.row.tag}
                    count={active.row.members.length}
                  />
                ) : (
                  <div className="flex min-w-44 max-w-sm flex-1 items-center gap-1.5">
                    <Input
                      aria-label="Formula bar cell value"
                      value={formulaText}
                      readOnly={activeCell.lock !== null}
                      onChange={(e) => setFormulaText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitFormula();
                        }
                      }}
                      onBlur={commitFormula}
                      className="flex-1 font-mono"
                    />
                    {activeCell.unit && (
                      <span className="font-mono text-ink-2">{activeCell.unit}</span>
                    )}
                  </div>
                )}

                {/* Inline target actions */}
                <div className="ml-auto flex flex-none items-center gap-1.5">
                  {activeCell.drift !== null && (
                    <>
                      <Chip tone="alarm">Revit now {activeCell.drift || "blank"}</Chip>
                      <Button
                        kind="framed"
                        label="Re-read"
                        onPress={() => reread(activeCell.targets)}
                      />
                    </>
                  )}
                  {activeCell.staged?.by === "pea" && activeCell.staged.open && (
                    <Button
                      kind="commit"
                      label="Accept Pea"
                      onPress={() => accept(activeCell.targets)}
                    />
                  )}
                  {activeCell.evidence && activeCell.targets[0] && (
                    <Button
                      kind="framed"
                      label={
                        activeCell.evidence.status === "committed"
                          ? `Evidence · printed ${activeCell.evidence.printed}`
                          : `Inspect PDF · printed ${activeCell.evidence.printed}`
                      }
                      onPress={() => onOpenEvidence(activeCell.targets[0])}
                    />
                  )}
                  {activeCell.staged && (
                    <Button kind="quiet" label="Drop" onPress={() => unstage(activeCell.targets)} />
                  )}
                </div>
              </>
            )}
          </>
        ) : (
          <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
            <span className="truncate text-ink-2">
              <strong className="font-strong text-ink">{def.name}</strong> · Target-keyed sheet ·
              Pick any cell for Revit reach, inline Combined parts, or persistent PDF evidence.
            </span>
            <span className="flex flex-none items-center gap-2">
              <MarkKey />
              <Input
                type="search"
                aria-label="Filter rows"
                placeholder="Filter rows…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="w-40"
              />
            </span>
          </div>
        )}
      </div>

      {/* 100% Viewport Width Grid */}
      <div
        className="r2s-sheet flex min-h-0 min-w-0 flex-1 flex-col"
        onKeyDown={(e) => {
          if (
            (e.ctrlKey || e.metaKey) &&
            e.key.toLowerCase() === "d" &&
            !(e.target as HTMLElement).matches("input")
          ) {
            e.preventDefault();
            onCommit(
              fillDownEdits(e.currentTarget, (r, c) => {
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
            "data-r2s-sibling": siblingRows.has(row.id) ? "" : undefined,
            "data-r2s-member": row.within ? "" : undefined,
          })}
          empty={
            <Empty story={filter ? "filter" : "scope"} exit="Clear the filter or switch schedule.">
              {filter ? "No rows match this filter." : "This schedule has no elements."}
            </Empty>
          }
          onActiveCellChange={(a) => {
            const field = a ? byKey.get(a.column.key) : undefined;
            setActive(a && field ? { row: a.row, field } : null);
          }}
        />
      </div>

      {/* Bottom Workbook Tab Rail */}
      <div className="r2s-tabrail">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {openTabIds.map((id) => {
            const sch = s.schedules.find((x) => x.id === id);
            if (!sch) return null;
            const f = tabFacts.get(id);
            const isCurrent = id === schedule.id;
            return (
              <button
                key={id}
                type="button"
                className="r2s-tab"
                aria-current={isCurrent ? "page" : undefined}
                onClick={() => onPickSchedule(id)}
              >
                <span>{sch.def.name.replace(/ Schedule$/, "")}</span>
                {f && f.staged > 0 && <span className="r2s-dot" title={`${f.staged} staged`} />}
                {f && f.pea > 0 && (
                  <span className="r2s-dot" data-tone="pea" title={`${f.pea} Pea readings`} />
                )}
                {f && f.drift > 0 && (
                  <span className="r2s-dot" data-tone="alarm" title={`${f.drift} Revit moved`} />
                )}
              </button>
            );
          })}
        </div>
        <div className="flex flex-none items-center gap-2 font-mono text-ink-2">
          {def.fields.some((f) => f.IsHidden) && (
            <Button
              kind="quiet"
              label={showHidden ? "Hide hidden" : "Hidden cols"}
              pressed={showHidden}
              onPress={() => setShowHidden((v) => !v)}
            />
          )}
          <span>
            {rows.length} rows · {fields.length} cols
          </span>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ Live Revit Sheet Lens */

export interface LiveSheetLensProps {
  readonly catalogState: AsyncState<readonly LiveScheduleCatalogEntry[]>;
  readonly detailState: AsyncState<LiveScheduleDetailEntry | null>;
  readonly selectedScheduleId: number | null;
  readonly openTabIds: readonly number[];
  readonly typeMap: boolean;
  readonly onPickSchedule: (scheduleId: number) => void;
  readonly onRefresh: () => void;
  readonly onSwitchFixture: () => void;
}

export function LiveSheetLens({
  catalogState,
  detailState,
  selectedScheduleId,
  openTabIds,
  typeMap,
  onPickSchedule,
  onRefresh,
  onSwitchFixture,
}: LiveSheetLensProps) {
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState<{
    row: LiveScheduleRow;
    col: LiveScheduleColumn;
    colIndex: number;
    binding: LiveScheduleCellBinding | null;
  } | null>(null);

  const detail = "data" in detailState ? detailState.data : null;
  const catalog = "data" in catalogState ? (catalogState.data ?? []) : [];

  useEffect(() => {
    setActive(null);
    setFilter("");
  }, [selectedScheduleId]);

  const rawRows = useMemo(() => detail?.rows ?? [], [detail]);
  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return rawRows;
    return rawRows.filter((row) => row.values.some((v) => v.toLowerCase().includes(q)));
  }, [rawRows, filter]);

  const liveColumns = useMemo<GridColumn<LiveScheduleRow>[]>(() => {
    const cols = detail?.columns ?? [];
    return cols.map((col, i) => {
      const sampleBinding = rawRows[0]?.bindings?.find((b) => b.columnNumber === col.columnNumber);
      const sub = col.isCombinedParameter
        ? "combined"
        : col.isCalculated
          ? "calculated"
          : sampleBinding?.isTypeParameter
            ? "type"
            : sampleBinding?.displayUnit?.symbol || sampleBinding?.displayUnit?.label || "";
      const numeric =
        sampleBinding?.storageType === "Double" || sampleBinding?.storageType === "Integer";
      return {
        key: String(col.columnNumber),
        label: col.headerText || col.fieldName,
        width: i === 0 ? 156 : numeric ? 96 : 136,
        kind: numeric ? "number" : "text",
        pinned: i === 0,
        head: (
          <div className="r2s-head">
            <span className="truncate">{col.headerText || col.fieldName}</span>
            <span className="truncate text-ink-mute">{sub || "\u00a0"}</span>
          </div>
        ),
      };
    });
  }, [detail, rawRows]);

  const colIndexByKey = useMemo(
    () =>
      new Map((detail?.columns ?? []).map((c, idx) => [String(c.columnNumber), { col: c, idx }])),
    [detail],
  );

  // Highlight live sibling rows sharing any targetElementId when a type-bound cell is active.
  const siblingRowNumbers = useMemo(() => {
    const out = new Set<number>();
    if (!active?.binding || (!typeMap && !active.binding.isTypeParameter)) return out;
    const ids = new Set(active.binding.targetElementIds);
    if (!ids.size) return out;
    for (const row of filteredRows) {
      if (row.rowNumber === active.row.rowNumber) continue;
      const b = row.bindings?.find((x) => x.columnNumber === active.col.columnNumber);
      if (b?.targetElementIds.some((id) => ids.has(id))) out.add(row.rowNumber);
    }
    return out;
  }, [active, filteredRows, typeMap]);

  if (catalogState.kind === "loading" && !catalog.length) {
    return (
      <div className="grid flex-1 place-content-center gap-2 p-gutter">
        <p className="font-mono text-ink-2">
          Reading live Revit schedules via revit.catalog.schedules…
        </p>
      </div>
    );
  }

  if (catalogState.kind === "error") {
    return (
      <div className="grid flex-1 place-content-center gap-2 p-gutter">
        <p data-tone="alarm" className="font-strong">
          Live schedule catalog failed
        </p>
        <p className="font-mono text-ink-2">{catalogState.message}</p>
        <div className="flex gap-2">
          <Button kind="framed" label="Retry live read" onPress={onRefresh} />
          <Button kind="quiet" label="Switch to Fixture" onPress={onSwitchFixture} />
        </div>
      </div>
    );
  }

  if (catalogState.kind === "ready" && catalog.length === 0) {
    return (
      <Empty story="scope" exit="Open a Revit project with schedules, or switch to Fixture.">
        No non-template schedules found in the active Revit document.
      </Empty>
    );
  }

  const activeValue = active ? (active.row.values[active.colIndex] ?? "") : "";
  const activeBinding = active?.binding ?? null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Live Binding & Formula Bar */}
      <div className="r2s-bar">
        {active ? (
          <>
            <span className="inline-flex items-center gap-1 rounded-(--radius) border border-line bg-(--artifact) px-1.5 py-0.5 font-mono">
              <strong className="font-strong">
                {active.row.values[0] || `Row ${active.row.rowNumber}`}
              </strong>
              <span className="text-ink-mute">/</span>
              <span>{active.col.headerText || active.col.fieldName}</span>
            </span>

            <Chip
              tone={
                activeBinding?.isTypeParameter
                  ? "caution"
                  : active.col.isCombinedParameter
                    ? "pea"
                    : undefined
              }
            >
              {active.col.isCombinedParameter
                ? "combined"
                : active.col.isCalculated
                  ? "calculated"
                  : activeBinding?.isTypeParameter
                    ? `type · ${activeBinding.targetElementIds.length} target${activeBinding.targetElementIds.length === 1 ? "" : "s"}`
                    : activeBinding
                      ? `instance · ${activeBinding.targetElementIds.length} element${activeBinding.targetElementIds.length === 1 ? "" : "s"}`
                      : "unbound"}
            </Chip>

            {activeBinding?.hasMixedValues && <Chip tone="caution">grouped &lt;varies&gt;</Chip>}
            {activeBinding && activeBinding.blocker !== "None" && (
              <Chip dashed>{activeBinding.blocker}</Chip>
            )}
            <span className="truncate font-mono text-ink">
              {activeValue || "blank"}
              {activeBinding?.displayUnit?.symbol ? ` ${activeBinding.displayUnit.symbol}` : ""}
            </span>
            {activeBinding?.parameterName && (
              <span className="ml-auto font-mono text-ink-mute">{activeBinding.parameterName}</span>
            )}
          </>
        ) : (
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <span className="truncate text-ink-2">
              <strong className="font-strong text-ink">
                {detail?.scheduleName ?? "Loading schedule…"}
              </strong>
              {detail
                ? ` · ${detail.categoryName ?? "Uncategorized"} · ${detail.visibleBodyRowCount} rows · ${detail.subjectCount} subjects · bindings: ${detail.bindingStatus}`
                : ""}
            </span>
            <span className="flex flex-none items-center gap-2">
              <Input
                type="search"
                aria-label="Filter live rows"
                placeholder="Filter rows…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="w-40"
              />
              <Button kind="quiet" label="Refresh" onPress={onRefresh} />
            </span>
          </div>
        )}
      </div>

      {/* Live Grid Body */}
      <div className="r2s-sheet flex min-h-0 min-w-0 flex-1 flex-col">
        {detailState.kind === "error" ? (
          <div className="grid flex-1 place-content-center gap-2 p-gutter">
            <p data-tone="alarm" className="font-strong">
              Could not read schedule rows from Revit
            </p>
            <p className="font-mono text-ink-2">{detailState.message}</p>
            <Button kind="framed" label="Retry" onPress={onRefresh} />
          </div>
        ) : detailState.kind === "loading" && !detail ? (
          <div className="grid flex-1 place-content-center p-gutter font-mono text-ink-2">
            Reading live rows &amp; cell bindings via revit.detail.schedules…
          </div>
        ) : detail && liveColumns.length > 0 ? (
          <Grid
            ariaLabel={detail.scheduleName}
            className="min-h-0 flex-1"
            columns={liveColumns}
            rows={filteredRows}
            headerHeight={32}
            getRowId={(r) => String(r.rowNumber)}
            getCell={(row, col) => {
              const info = colIndexByKey.get(col.key);
              const val = info ? (row.values[info.idx] ?? "") : "";
              const binding = info
                ? row.bindings?.find((b) => b.columnNumber === info.col.columnNumber)
                : undefined;
              return {
                value: val,
                editable: false,
                hint: binding
                  ? `${binding.parameterName ?? col.label} · ${binding.isTypeParameter ? "Type" : "Instance"} · ${binding.blocker !== "None" ? binding.blocker : "live read-only preview"}`
                  : "Live Revit cell (read-only in prototype)",
              };
            }}
            rowAttrs={(row) => ({
              "data-r2s-sibling": siblingRowNumbers.has(row.rowNumber) ? "" : undefined,
            })}
            empty={
              <Empty
                story={filter ? "filter" : "scope"}
                exit="Clear the filter or pick another schedule."
              >
                {filter
                  ? "No live rows match this filter."
                  : "This Revit schedule currently has 0 rows."}
              </Empty>
            }
            onActiveCellChange={(a) => {
              if (!a) {
                setActive(null);
                return;
              }
              const info = colIndexByKey.get(a.column.key);
              if (!info) return;
              const binding =
                a.row.bindings?.find((b) => b.columnNumber === info.col.columnNumber) ?? null;
              setActive({ row: a.row, col: info.col, colIndex: info.idx, binding });
            }}
          />
        ) : (
          <Empty story="scope" exit="Pick a schedule from the combobox or bottom tabs.">
            No columns returned for this schedule.
          </Empty>
        )}
      </div>

      {/* Live Bottom Workbook Tab Rail */}
      <div className="r2s-tabrail">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {openTabIds.map((id) => {
            const entry = catalog.find((c) => c.scheduleId === id);
            if (!entry) return null;
            const current = id === selectedScheduleId;
            return (
              <button
                key={id}
                type="button"
                className="r2s-tab"
                aria-current={current ? "page" : undefined}
                onClick={() => onPickSchedule(id)}
              >
                <span>{entry.name}</span>
                <span className="font-mono text-ink-mute">{entry.visibleBodyRowCount}</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-none items-center gap-2 font-mono text-ink-2">
          <span>
            {filteredRows.length} rows · {liveColumns.length} cols · {catalog.length} live schedules
          </span>
        </div>
      </div>
    </div>
  );
}
