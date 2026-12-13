/**
 * Lens 2 · `Loom` (Fable D woven plant sheet + Muse cross-surface void-cell → Standards bridge).
 *
 * Weaves all Mechanical Equipment schedules into one element × `$include` fragment-band grid
 * (`HEADER`, `PERFORMANCE`, `HP EFFICIENCY`, `ELECTRICAL`, `PHYSICAL`), with:
 * - Inline `woven` / `not woven` / `+ on apply` / `− on apply` fragment toggles per section
 * - Hatched void cells for unwoven bands & missing firm `PE_*` parameters
 * - Muse's 1-click cross-surface handoff on void cells: clicking a void cell opens the handoff
 *   strip directly to `/proto-r2-standards?adopt=<paramName>` ("Share PE_E___Voltage into 17 families → Standards")
 * - Vertical right minimap (`84px`) tracking scroll viewport & staged/Pea/drift marks (N8)
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Grid,
  type GridBand,
  type GridCellData,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Button, Chip, Empty, Input } from "@pe/ui/write";
import { TYPES } from "./fixtures/project.ts";
import type { AsyncState, LiveScheduleCatalogEntry } from "./live-bridge.ts";
import {
  applySpecs,
  cellOf,
  hasParam,
  missingFamilyCountOf,
  planFor,
  rowsOf,
  setText,
  useWork,
  type CellRead,
  type ProjectSchedule,
  type Row,
} from "./model.ts";
import { MarkKey, VoidHandoffLink } from "./parts.tsx";
import { editValueOf, fillDownEdits, stageGridEdits } from "./sheet-lens.tsx";
import { compose, headerOf, toggleInclude, type ComposedField } from "./spec.ts";

interface Section {
  readonly id: string;
  readonly title: string;
  readonly schedules: readonly ProjectSchedule[];
  readonly rows: readonly Row[];
}

type LoomRow = { readonly id: string; readonly section: Section; readonly row: Row | null };

interface LoomColumn {
  readonly field: ComposedField;
  readonly band: string;
}

interface ActiveVoid {
  readonly paramName: string;
  readonly familyName?: string;
  readonly reason: "missing-family-param" | "unwoven-band";
  readonly sectionTitle: string;
  readonly band: string;
}

const BAND_ORDER = [
  "Header",
  "Performance",
  "HP Efficiency",
  "Electrical",
  "Physical Characteristics",
  "inline",
];

const BAND_SHORT: Readonly<Record<string, string>> = {
  Header: "HEADER",
  Performance: "PERFORMANCE",
  "HP Efficiency": "HP EFFICIENCY",
  Electrical: "ELECTRICAL",
  "Physical Characteristics": "PHYSICAL",
  inline: "INLINE",
};

const prefixOf = (sch: ProjectSchedule) =>
  sch.def.filters.find((f) => f.FilterType === "Contains")?.Value ?? sch.def.name;

export function FixtureLoomLens(p: { onOpenScheduleInSheet: (scheduleId: string) => void }) {
  const s = useWork();
  const [filter, setFilter] = useState("");
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [landed, setLanded] = useState<{ rowId: string; columnKey: string } | null>(null);
  const [view, setView] = useState({ top: 0, height: 1, left: 0, width: 1 });
  const [activeCell, setActiveCell] = useState<{
    schedule: ProjectSchedule;
    row: Row;
    cell: CellRead;
  } | null>(null);
  const [activeVoid, setActiveVoid] = useState<ActiveVoid | null>({
    paramName: "PE_E___Voltage",
    familyName: "Buffer Tank - Hydronic",
    reason: "missing-family-param",
    sectionTitle: "BT",
    band: "Electrical",
  });
  const [specFeedback, setSpecFeedback] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);

  const sections = useMemo(() => {
    const out = new Map<string, Section>();
    for (const sch of s.schedules) {
      if (sch.def.category !== "Mechanical Equipment") continue;
      const rows = rowsOf(sch.def);
      const id = JSON.stringify(sch.def.filters);
      const was = out.get(id);
      out.set(
        id,
        was
          ? { ...was, schedules: [...was.schedules, sch] }
          : {
              id,
              title: prefixOf(sch).replace(/-$/, "") || sch.def.name,
              schedules: [sch],
              rows,
            },
      );
    }
    return [...out.values()];
  }, [s.schedules]);

  const columns = useMemo(() => {
    const seen = new Map<string, LoomColumn>();
    const want = (def: { fields: readonly ComposedField[] }) => {
      for (const f of def.fields) {
        if (!f.IsHidden && !seen.has(f.ParameterName)) {
          seen.set(f.ParameterName, { field: f, band: f.origin ?? "inline" });
        }
      }
    };
    for (const sec of sections) {
      for (const sch of sec.schedules) {
        want(sch.def);
        const spec = sch.spec ? compose(s.texts, sch.spec) : null;
        if (spec) want(spec);
      }
    }
    const rank = (band: string) => (BAND_ORDER.indexOf(band) + 1 || BAND_ORDER.length) - 1;
    return [...seen.values()].toSorted((a, b) => rank(a.band) - rank(b.band));
  }, [sections, s.texts]);

  const weave = useMemo(() => {
    const out = new Map<string, { has: boolean; wants: boolean; path: string | null }>();
    for (const sec of sections) {
      for (const band of new Set(columns.map((c) => c.band))) {
        const specs = sec.schedules.flatMap((sch) =>
          sch.spec ? [[sch.spec, compose(s.texts, sch.spec)] as const] : [],
        );
        const owner = specs.find(([, spec]) =>
          spec?.fields.some((f) => (f.origin ?? "inline") === band),
        );
        out.set(`${sec.id}\n${band}`, {
          has: sec.schedules.some((sch) =>
            sch.def.fields.some((f) => (f.origin ?? "inline") === band),
          ),
          wants: Boolean(owner),
          path: owner?.[0] ?? specs[0]?.[0] ?? null,
        });
      }
    }
    return out;
  }, [sections, columns, s.texts]);

  const rows = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    return sections.flatMap((section): LoomRow[] => {
      const kept = section.rows.filter((row) => {
        if (!words.length) return true;
        const hay =
          `${section.title} ${section.schedules.map((x) => x.def.name).join(" ")} ${row.tag} ${Object.values(row.members[0]?.params ?? {}).join(" ")}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      if (words.length && !kept.length) return [];
      return [
        { id: `sec:${section.id}`, section, row: null },
        ...kept.map((row) => ({ id: `${section.id}|${row.id}`, section, row })),
      ];
    });
  }, [sections, filter]);

  const read = useMemo(() => {
    const cache = new Map<string, { cell: CellRead; schedule: ProjectSchedule } | null>();
    return (r: LoomRow, col: LoomColumn) => {
      if (!r.row) return null;
      const key = `${r.id}\n${col.field.ParameterName}`;
      if (!cache.has(key)) {
        const schedule = r.section.schedules.find((sch) =>
          sch.def.fields.some((f) => f.ParameterName === col.field.ParameterName),
        );
        const field = schedule?.def.fields.find((f) => f.ParameterName === col.field.ParameterName);
        cache.set(
          key,
          schedule && field ? { cell: cellOf(s, schedule.def, r.row, field), schedule } : null,
        );
      }
      return cache.get(key)!;
    };
  }, [s]);

  const byKey = useMemo(() => new Map(columns.map((c) => [c.field.ParameterName, c])), [columns]);

  const gridColumns = useMemo(
    () =>
      columns.map((c, i): GridColumn<LoomRow> => {
        const numeric = /Capacity|COP|EER|Voltage|Phase|MCA|MOCP|Weight|AirFlow|Pressure/.test(
          c.field.ParameterName,
        );
        return {
          key: c.field.ParameterName,
          label: headerOf(c.field),
          width:
            i === 0
              ? 148
              : c.field.CombinedParameters
                ? 124
                : numeric
                  ? 84
                  : /Description|Serves|Location|Notes/.test(c.field.ParameterName)
                    ? 162
                    : 118,
          kind: numeric ? "number" : "text",
          pinned: i === 0,
        };
      }),
    [columns],
  );

  const bands = useMemo(() => {
    const out: GridBand[] = [];
    columns.forEach((c, i) => {
      // Column 0 (`Tag`) is pinned and spans both header rows, so bands begin at column 1.
      if (i === 0) return;
      const last = out.at(-1);
      if (last && last.key === c.band) {
        out[out.length - 1] = { ...last, to: i };
      } else {
        out.push({
          key: c.band,
          from: i,
          to: i,
          node: (
            <span className="caps text-ink-2">
              {c.band === "inline" ? "INLINE" : `$include ${BAND_SHORT[c.band] ?? c.band}`}
            </span>
          ),
        });
      }
    });
    return out;
  }, [columns]);

  const bandStart = useMemo(
    () => new Set(bands.map((b) => columns[b.from]!.field.ParameterName)),
    [bands, columns],
  );

  const getCell = (r: LoomRow, column: GridColumn<LoomRow>): GridCellData => {
    const col = byKey.get(column.key)!;
    const state = weave.get(`${r.section.id}\n${col.band}`);
    if (!r.row) {
      if (column.pinned) {
        return {
          value: `${r.section.title} · ${r.section.rows.length}`,
          editable: false,
          hint: r.section.schedules.map((x) => x.def.name).join(" + "),
          trail: (
            <Button
              kind="quiet"
              iconOnly
              icon="↗"
              label={`Open ${r.section.schedules[0]!.def.name} in Sheet lens`}
              onPress={() => p.onOpenScheduleInSheet(r.section.schedules[0]!.id)}
            />
          ),
        };
      }
      if (!bandStart.has(column.key) || !state || col.band === "inline" || col.band === "Header") {
        return { value: "", editable: false };
      }
      const word =
        state.has && state.wants
          ? "woven"
          : state.wants
            ? "+ on apply"
            : state.has
              ? "− on apply"
              : "not woven";
      return {
        value: "",
        editable: false,
        trail: (
          <button
            type="button"
            className="r2s-weave"
            data-on={state.wants || undefined}
            data-pending={state.has !== state.wants || undefined}
            disabled={!state.path}
            onClick={() =>
              state.path && setText(state.path, toggleInclude(s.texts[state.path]!, col.band))
            }
          >
            {word}
          </button>
        ),
      };
    }

    const hit = read(r, col);
    const elType = TYPES.get(r.row.members[0]?.typeId ?? "");
    const familyMissing =
      !hasParam(col.field.ParameterName) ||
      Boolean(elType?.missingParams?.includes(col.field.ParameterName));

    if (!hit || hit.cell.missingOnFamily) {
      const missingCount = missingFamilyCountOf(col.field.ParameterName);
      const reason = familyMissing ? "missing-family-param" : "unwoven-band";
      return {
        value: "",
        editable: false,
        hint: familyMissing
          ? `Void: ${elType?.familyName ?? r.row.tag} lacks ${col.field.ParameterName} (${missingCount} families). Click to share via Standards.`
          : state?.wants
            ? `Will weave into ${r.section.title} on apply`
            : `${col.band} is not woven into ${r.section.title}. Click to adopt or weave.`,
        trail: (
          <button
            type="button"
            className="r2s-void"
            data-pending={state?.wants || undefined}
            data-missing={familyMissing ? "" : undefined}
            aria-label={`Void cell ${col.field.ParameterName} on ${r.row.tag}`}
            onClick={(e) => {
              e.stopPropagation();
              setActiveCell(null);
              setActiveVoid({
                paramName: col.field.ParameterName,
                familyName: elType?.familyName,
                reason,
                sectionTitle: r.section.title,
                band: col.band,
              });
            }}
          />
        ),
      };
    }

    const c = hit.cell;
    return {
      value: c.text,
      stagedBy: c.staged?.by,
      drift: c.drift !== null ? { value: c.drift, label: c.drift || "blank" } : null,
      editable: c.lock === null,
      hint: c.lock ?? undefined,
    };
  };

  const onCommit = (edits: Parameters<typeof stageGridEdits>[0]) =>
    setRefusal(
      stageGridEdits(edits, "the loom", (edit) => {
        const r = rows.find((x) => x.id === edit.rowId);
        const hit = r && read(r, byKey.get(edit.columnKey)!);
        return hit && r?.row ? { cell: hit.cell, tag: r.row.tag } : null;
      }),
    );

  // Sync minimap viewport with Grid's scroller
  useEffect(() => {
    const scroller = hostRef.current?.querySelector<HTMLElement>(".pe-grid-scroller");
    if (!scroller) return;
    const measure = () =>
      setView({
        top: scroller.scrollHeight ? scroller.scrollTop / scroller.scrollHeight : 0,
        height: scroller.scrollHeight ? scroller.clientHeight / scroller.scrollHeight : 1,
        left: scroller.scrollWidth ? scroller.scrollLeft / scroller.scrollWidth : 0,
        width: scroller.scrollWidth ? scroller.clientWidth / scroller.scrollWidth : 1,
      });
    measure();
    scroller.addEventListener("scroll", measure, { passive: true });
    const size = new ResizeObserver(measure);
    size.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", measure);
      size.disconnect();
    };
  }, [rows.length, columns.length]);

  const marks = useMemo(
    () =>
      rows.flatMap((r, y) =>
        columns.flatMap((col, x) => {
          const c = read(r, col)?.cell;
          const tone =
            c?.drift != null ? "alarm" : c?.staged?.by === "pea" ? "pea" : c?.staged ? "ink" : null;
          return tone ? [{ x, y, tone, rowId: r.id, columnKey: col.field.ParameterName }] : [];
        }),
      ),
    [rows, columns, read],
  );

  const pendingSpecs = sections.flatMap((sec) =>
    sec.schedules.flatMap((sch) =>
      sch.spec && planFor(s, sch.spec).action === "update" ? [sch.spec] : [],
    ),
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Loom Binding & Void-to-Standards Handoff Bar */}
      <div className="r2s-bar">
        {activeVoid ? (
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <VoidHandoffLink paramName={activeVoid.paramName} familyName={activeVoid.familyName} />
            <span className="flex flex-none items-center gap-2">
              <Input
                type="search"
                aria-label="Filter loom rows"
                placeholder="Filter plant…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="w-36"
              />
              {pendingSpecs.length > 0 && (
                <Button
                  kind="commit"
                  label={`Apply ${pendingSpecs.length} weave change${pendingSpecs.length === 1 ? "" : "s"}`}
                  onPress={() => {
                    const receipt = applySpecs(pendingSpecs);
                    setSpecFeedback(receipt.says);
                  }}
                />
              )}
            </span>
          </div>
        ) : activeCell ? (
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-(--radius) border border-line bg-(--artifact) px-1.5 py-0.5 font-mono">
                <strong className="font-strong">{activeCell.row.tag}</strong>
                <span className="text-ink-mute">/</span>
                <span>{headerOf(activeCell.cell.field)}</span>
              </span>
              <Chip tone={activeCell.cell.home === "type" ? "caution" : undefined}>
                {activeCell.cell.home === "type"
                  ? `type · reaches ${activeCell.cell.reach.elements} elements across ${activeCell.cell.reach.scheduleCount} schedules`
                  : activeCell.cell.home}
              </Chip>
              <span className="font-mono text-ink">{activeCell.cell.text || "blank"}</span>
            </span>
            <span className="flex flex-none items-center gap-2">
              <MarkKey />
              <Input
                type="search"
                aria-label="Filter loom rows"
                placeholder="Filter plant…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="w-36"
              />
            </span>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <span className="truncate text-ink-2">
              <strong className="font-strong text-ink">Mechanical Equipment Loom</strong> ·{" "}
              {sections.length} sections · {rows.filter((r) => r.row).length} elements ×{" "}
              {columns.length} cols · Click any hatched void cell to share missing parameters via
              Standards.
            </span>
            <span className="flex flex-none items-center gap-2">
              {specFeedback && <Chip tone="done">{specFeedback}</Chip>}
              <Input
                type="search"
                aria-label="Filter loom rows"
                placeholder="Filter plant…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="w-36"
              />
            </span>
          </div>
        )}
      </div>

      {/* Loom Grid + Vertical Minimap */}
      <div className="flex min-h-0 flex-1">
        <div
          ref={hostRef}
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
                  const hit = row && col ? read(row, col) : null;
                  return hit && row && col
                    ? {
                        rowId: row.id,
                        columnKey: col.field.ParameterName,
                        value: editValueOf(hit.cell),
                        editable: hit.cell.lock === null,
                      }
                    : null;
                }),
              );
            }
          }}
        >
          <Grid
            ariaLabel="Mechanical equipment woven loom"
            className="min-h-0 flex-1"
            columns={gridColumns}
            rows={rows}
            bands={bands}
            headerHeight={26}
            getRowId={(r) => r.id}
            getCell={getCell}
            isRowLocked={(r) => r.row === null}
            onCommit={onCommit}
            refusal={refusal}
            landed={landed}
            rowAttrs={(r) => ({ "data-r2s-section": r.row ? undefined : "" })}
            onActiveCellChange={(a) => {
              if (!a || !a.row.row) return;
              const col = byKey.get(a.column.key);
              if (!col) return;
              const hit = read(a.row, col);
              if (hit && !hit.cell.missingOnFamily) {
                setActiveVoid(null);
                setActiveCell({ schedule: hit.schedule, row: a.row.row, cell: hit.cell });
              } else {
                const elType = TYPES.get(a.row.row.members[0]?.typeId ?? "");
                setActiveCell(null);
                setActiveVoid({
                  paramName: col.field.ParameterName,
                  familyName: elType?.familyName,
                  reason: !hasParam(col.field.ParameterName)
                    ? "missing-family-param"
                    : "unwoven-band",
                  sectionTitle: a.row.section.title,
                  band: col.band,
                });
              }
            }}
          />
        </div>

        {/* Vertical Right Minimap (N8) */}
        <button
          type="button"
          className="r2s-minimap"
          aria-label="Minimap of the woven mechanical loom"
          onClick={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            const row =
              rows[
                Math.min(
                  rows.length - 1,
                  Math.floor(((e.clientY - box.top) / box.height) * rows.length),
                )
              ];
            const col =
              columns[
                Math.min(
                  columns.length - 1,
                  Math.floor(((e.clientX - box.left) / box.width) * columns.length),
                )
              ];
            if (row && col) {
              setLanded({
                rowId: row.row ? row.id : (rows[rows.indexOf(row) + 1]?.id ?? row.id),
                columnKey: col.field.ParameterName,
              });
            }
          }}
        >
          {rows.map((r, y) =>
            r.row ? null : (
              <i
                key={r.id}
                className="r2s-minimap-section"
                style={{ top: `${(y / rows.length) * 100}%` }}
                data-name={r.section.title}
              />
            ),
          )}
          {marks.map((m) => (
            <i
              key={`${m.rowId}\n${m.columnKey}`}
              className="r2s-minimap-mark"
              data-tone={m.tone}
              style={{
                top: `${(m.y / rows.length) * 100}%`,
                left: `${(m.x / columns.length) * 100}%`,
                width: `${100 / columns.length}%`,
                height: `${100 / rows.length}%`,
              }}
            />
          ))}
          <i
            className="r2s-minimap-view"
            style={{
              top: `${view.top * 100}%`,
              height: `${view.height * 100}%`,
              left: `${view.left * 100}%`,
              width: `${view.width * 100}%`,
            }}
          />
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ Live Loom Lens */

const LIVE_BANDS = [
  {
    key: "header",
    label: "HEADER",
    match: /Tag|Mark|Description|Manufacturer|Model|Location|Serves/i,
  },
  { key: "perf", label: "PERFORMANCE", match: /AirFlow|CFM|Static|Capacity|COP|EER|GPM|Head|MBH/i },
  { key: "elec", label: "ELECTRICAL", match: /Volt|Phase|MCA|MOCP|Amp|Watt|Power|FLA|HP/i },
  { key: "phys", label: "PHYSICAL", match: /Length|Width|Height|Weight|Dimension|Size/i },
] as const;

export function LiveLoomLens(p: {
  catalogState: AsyncState<readonly LiveScheduleCatalogEntry[]>;
  onOpenScheduleInSheet: (scheduleId: number) => void;
}) {
  const [filter, setFilter] = useState("");
  const [activeParam, setActiveParam] = useState<string | null>(null);
  const entries = "data" in p.catalogState ? (p.catalogState.data ?? []) : [];

  const mechEntries = useMemo(() => {
    const mech = entries.filter((e) => (e.categoryName ?? "").toLowerCase().includes("mechanical"));
    const base = mech.length ? mech : entries;
    const q = filter.trim().toLowerCase();
    return q
      ? base.filter(
          (e) =>
            e.name.toLowerCase().includes(q) || (e.categoryName ?? "").toLowerCase().includes(q),
        )
      : base;
  }, [entries, filter]);

  const columns = useMemo<GridColumn<LiveScheduleCatalogEntry>[]>(
    () => [
      { key: "name", label: "Schedule", width: 240, pinned: true },
      { key: "rows", label: "Rows", width: 72, kind: "number" },
      { key: "sheets", label: "Sheets", width: 110 },
      ...LIVE_BANDS.map((b) => ({ key: b.key, label: b.label, width: 140 })),
      { key: "open", label: "Open", width: 88 },
    ],
    [],
  );

  if (p.catalogState.kind === "loading" && !entries.length) {
    return (
      <div className="grid flex-1 place-content-center p-gutter font-mono text-ink-2">
        Weaving live schedules from revit.catalog.schedules…
      </div>
    );
  }
  if (p.catalogState.kind === "error") {
    return (
      <div className="grid flex-1 place-content-center p-gutter" data-tone="alarm">
        {p.catalogState.message}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="r2s-bar">
        {activeParam ? (
          <VoidHandoffLink paramName={activeParam} />
        ) : (
          <span className="truncate text-ink-2">
            <strong className="font-strong text-ink">Live Loom Coverage</strong> ·{" "}
            {mechEntries.length} schedules from live Revit · Hatched bands lack matching parameters
            in the schedule.
          </span>
        )}
        <Input
          type="search"
          aria-label="Filter live loom"
          placeholder="Filter schedules…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="ml-auto w-44"
        />
      </div>
      <div className="r2s-sheet flex min-h-0 flex-1 flex-col">
        <Grid
          ariaLabel="Live Revit schedule fragment coverage loom"
          className="min-h-0 flex-1"
          columns={columns}
          rows={mechEntries}
          getRowId={(r) => String(r.scheduleId)}
          getCell={(row, col) => {
            if (col.key === "name") {
              return { value: row.name, editable: false };
            }
            if (col.key === "rows") {
              return { value: String(row.visibleBodyRowCount), editable: false };
            }
            if (col.key === "sheets") {
              return {
                value: row.sheetPlacements.map((s) => s.sheetNumber).join(", ") || "unplaced",
                editable: false,
              };
            }
            if (col.key === "open") {
              return {
                value: "",
                editable: false,
                trail: (
                  <Button
                    kind="quiet"
                    label="Sheet ↗"
                    onPress={() => p.onOpenScheduleInSheet(row.scheduleId)}
                  />
                ),
              };
            }
            const band = LIVE_BANDS.find((b) => b.key === col.key);
            const matched = band
              ? (row.parameterUsages ?? []).filter((u) =>
                  band.match.test(`${u.fieldName} ${u.columnHeading}`),
                )
              : [];
            if (matched.length === 0) {
              const suggestedParam =
                col.key === "elec"
                  ? "PE_E___Voltage"
                  : col.key === "phys"
                    ? "PE_G___WeightOperating"
                    : col.key === "perf"
                      ? "PE_M_Fan_AirFlowDesign"
                      : "PE_G___Manufacturer";
              return {
                value: "",
                editable: false,
                hint: `No ${band?.label ?? col.key} fields in ${row.name}. Click to adopt via Standards.`,
                trail: (
                  <button
                    type="button"
                    className="r2s-void"
                    data-missing=""
                    aria-label={`Missing ${band?.label} band on ${row.name}`}
                    onClick={() => setActiveParam(suggestedParam)}
                  />
                ),
              };
            }
            return {
              value: `${matched.length} cols`,
              editable: false,
              hint: matched.map((m) => m.columnHeading || m.fieldName).join(", "),
            };
          }}
          empty={
            <Empty story="scope" exit="Clear filter or open a Revit project with schedules.">
              No schedules matched in the live model.
            </Empty>
          }
        />
      </div>
    </div>
  );
}
