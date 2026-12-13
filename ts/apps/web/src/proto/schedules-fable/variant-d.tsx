/**
 * D · Loom. No schedule to open: every piece of mechanical equipment is one row on one sheet, and
 * the firm's fragments are its column bands. A schedule is a section of rows and the set of bands
 * it weaves in, so `$include` is something you see and toggle, and an electrical column is one
 * column across the whole plant. A cell outside a section's bands is void. The minimap is the map.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Grid,
  type GridBand,
  type GridCellData,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Pane } from "@pe/ui/pane";
import { Button, Input, useKeys } from "@pe/ui/write";
import {
  cellOf,
  hasParam,
  planFor,
  rowsOf,
  setText,
  useWork,
  type CellRead,
  type ProjectSchedule,
  type Row,
} from "./model.ts";
import { MarkKey } from "./parts.tsx";
import {
  FactBar,
  editValueOf,
  fillDownEdits,
  gridCellOf,
  stageGridEdits,
  type ActiveCell,
} from "./sheet.tsx";
import { compose, headerOf, toggleInclude, type ComposedField } from "./spec.ts";
import { ApplyButton } from "./specui.tsx";
import type { VariantProps } from "./mount.tsx";

/** Schedules that list the same elements (a schedule and its Perf twin) are one section. */
interface Section {
  readonly id: string;
  readonly title: string;
  readonly schedules: readonly ProjectSchedule[];
  readonly rows: readonly Row[];
}
type LoomRow = { readonly id: string; readonly section: Section; readonly row: Row | null };
interface LoomColumn {
  readonly field: ComposedField;
  /** The fragment the column belongs to; inline fields share the band "inline". */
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
const prefixOf = (sch: ProjectSchedule) =>
  sch.def.filters.find((f) => f.FilterType === "Contains")?.Value ?? sch.def.name;

export function Loom({ go }: VariantProps) {
  const s = useWork();
  const [active, setActive] = useState<ActiveCell | null>(null);
  const [filter, setFilter] = useState("");
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [landed, setLanded] = useState<{ rowId: string; columnKey: string } | null>(null);
  const [view, setView] = useState({ top: 0, height: 1, left: 0, width: 1 });
  const host = useRef<HTMLDivElement>(null);
  const filterBox = useRef<HTMLSpanElement>(null);
  useKeys([
    {
      chord: "/",
      label: "Filter rows",
      run: () => filterBox.current?.querySelector("input")?.focus(),
    },
  ]);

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
          : { id, title: prefixOf(sch).replace(/-$/, "") || sch.def.name, schedules: [sch], rows },
      );
    }
    return [...out.values()];
  }, [s.schedules]);

  const columns = useMemo(() => {
    const seen = new Map<string, LoomColumn>();
    const want = (def: { fields: readonly ComposedField[] }) => {
      for (const f of def.fields)
        if (!f.IsHidden && !seen.has(f.ParameterName))
          seen.set(f.ParameterName, { field: f, band: f.origin ?? "inline" });
    };
    for (const sec of sections)
      for (const sch of sec.schedules) {
        want(sch.def);
        const spec = sch.spec ? compose(s.texts, sch.spec) : null;
        if (spec) want(spec);
      }
    const rank = (band: string) => (BAND_ORDER.indexOf(band) + 1 || BAND_ORDER.length) - 1;
    return [...seen.values()].toSorted((a, b) => rank(a.band) - rank(b.band));
  }, [sections, s.texts]);

  /** Per section and band: whether the project has it, and whether the spec asks for it. */
  const weave = useMemo(() => {
    const out = new Map<string, { has: boolean; wants: boolean; path: string | null }>();
    for (const sec of sections)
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
              ? 150
              : c.field.CombinedParameters
                ? 124
                : numeric
                  ? 84
                  : /Description|Serves|Location|Notes/.test(c.field.ParameterName)
                    ? 168
                    : 120,
          kind: numeric ? "number" : "text",
          pinned: i === 0,
        };
      }),
    [columns],
  );
  const bands = useMemo(() => {
    const out: GridBand[] = [];
    columns.forEach((c, i) => {
      const last = out.at(-1);
      if (last && last.key === c.band) out[out.length - 1] = { ...last, to: i };
      else
        out.push({
          key: c.band,
          from: i,
          to: i,
          node: (
            <span className="caps text-ink-2">
              {c.band === "inline" ? "written inline" : `$include ${c.band}`}
            </span>
          ),
        });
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
      if (column.pinned)
        return {
          value: `${r.section.title} · ${r.section.rows.length}`,
          editable: false,
          hint: r.section.schedules.map((x) => x.def.name).join(" + "),
          trail: (
            <Button
              kind="quiet"
              iconOnly
              icon="↗"
              label={`Open ${r.section.schedules[0]!.def.name} alone`}
              onPress={() => go({ variant: "a", schedule: r.section.schedules[0]!.id })}
            />
          ),
        };
      if (!bandStart.has(column.key) || !state || col.band === "inline" || col.band === "Header")
        return { value: "", editable: false };
      // The weave mark: the section's spec includes this fragment, or does not, or is about to.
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
            data-control="quiet"
            className="sf-weave"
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
    if (!hit)
      return {
        value: "",
        editable: false,
        hint:
          !hasParam(col.field.ParameterName) && !col.field.CombinedParameters
            ? `${col.field.ParameterName} is not a parameter in this project`
            : state?.wants
              ? `Created when ${r.section.title}'s spec is applied`
              : `${r.section.schedules.map((x) => x.def.name).join(" + ")}: ${col.band === "inline" ? headerOf(col.field) : col.band} is not woven in`,
        trail: <i className="sf-void" data-pending={state?.wants || undefined} />,
      };
    return gridCellOf(hit.cell);
  };

  const onCommit = (edits: Parameters<typeof stageGridEdits>[0]) =>
    setRefusal(
      stageGridEdits(edits, "the loom", (edit) => {
        const r = rows.find((x) => x.id === edit.rowId);
        const hit = r && read(r, byKey.get(edit.columnKey)!);
        return hit && r?.row ? { cell: hit.cell, tag: r.row.tag } : null;
      }),
    );

  // The minimap follows the grid's own scroller: the viewport box is where you are (N8).
  useEffect(() => {
    const scroller = host.current?.querySelector<HTMLElement>(".pe-grid-scroller");
    if (!scroller) return;
    const measure = () =>
      setView({
        top: scroller.scrollTop / scroller.scrollHeight,
        height: scroller.clientHeight / scroller.scrollHeight,
        left: scroller.scrollLeft / scroller.scrollWidth,
        width: scroller.clientWidth / scroller.scrollWidth,
      });
    measure();
    scroller.addEventListener("scroll", measure, { passive: true });
    const size = new ResizeObserver(measure);
    size.observe(scroller);
    return () => (scroller.removeEventListener("scroll", measure), size.disconnect());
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
  const pending = sections.flatMap((sec) =>
    sec.schedules.flatMap((sch) =>
      sch.spec && planFor(s, sch.spec).action === "update" ? [sch.spec] : [],
    ),
  );

  return (
    <Pane head={false} body="flush" scroll="clip">
      <div className="sf-rail">
        <strong className="font-strong">Mechanical equipment</strong>
        <span className="text-ink-2">
          {sections.length} sections · {sections.reduce((n, x) => n + x.schedules.length, 0)}{" "}
          schedules · {rows.filter((r) => r.row).length} elements × {columns.length} columns
        </span>
        <span className="ml-auto flex min-w-0 items-center gap-2">
          <MarkKey />
          <span ref={filterBox} className="w-44">
            <Input
              type="search"
              aria-label="Filter rows"
              placeholder="filter rows  /"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </span>
          <ApplyButton
            paths={pending}
            label={`apply ${pending.length} spec ${pending.length === 1 ? "change" : "changes"}`}
          />
        </span>
      </div>
      <FactBar
        active={active}
        hint="One row per element, one band per fragment. A section's weave marks add or drop a fragment from its spec."
      />
      <div className="flex min-h-0 flex-1">
        <div
          ref={host}
          className="sf-sheet sf-loom flex min-h-0 min-w-0 flex-1 flex-col"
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
            ariaLabel="Mechanical equipment, all schedules"
            className="min-h-0 flex-1"
            columns={gridColumns}
            rows={rows}
            bands={bands}
            getRowId={(r) => r.id}
            getCell={getCell}
            isRowLocked={(r) => r.row === null}
            onCommit={onCommit}
            refusal={refusal}
            landed={landed}
            rowAttrs={(r) => ({ "data-sf-section": r.row ? undefined : "" })}
            onActiveCellChange={(a) => {
              const hit = a ? read(a.row, byKey.get(a.column.key)!) : null;
              setActive(
                hit && a?.row.row
                  ? { schedule: hit.schedule, row: a.row.row, cell: hit.cell }
                  : null,
              );
            }}
          />
        </div>
        <button
          type="button"
          className="sf-minimap"
          aria-label="Map of the whole sheet"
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
            if (row && col)
              setLanded({
                rowId: row.row ? row.id : (rows[rows.indexOf(row) + 1]?.id ?? row.id),
                columnKey: col.field.ParameterName,
              });
          }}
        >
          {rows.map((r, y) =>
            r.row ? null : (
              <i
                key={r.id}
                className="sf-minimap-section"
                style={{ top: `${(y / rows.length) * 100}%` }}
                data-name={r.section.title}
              />
            ),
          )}
          {marks.map((m) => (
            <i
              key={`${m.rowId}\n${m.columnKey}`}
              className="sf-minimap-mark"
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
            className="sf-minimap-view"
            style={{
              top: `${view.top * 100}%`,
              height: `${view.height * 100}%`,
              left: `${view.left * 100}%`,
              width: `${view.width * 100}%`,
            }}
          />
        </button>
      </div>
    </Pane>
  );
}
