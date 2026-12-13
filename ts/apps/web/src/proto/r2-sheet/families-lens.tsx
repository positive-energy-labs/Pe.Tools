/**
 * Lens 3 · `Loaded Families` (proving schedules & loaded-family type values share ONE Values grid).
 *
 * - Fixture mode: target-keyed `@pe/ui/grid` over every loaded project family & its types × firm
 *   `PE_*` parameters. Editing a type value here writes the EXACT same `t|<typeId>|<param>` target
 *   shown in `Sheet` and `Loom`! Surfaces `≠ disk` warnings (`Mitsubishi_SVZ-KP`, `PEAD_A`),
 *   clickable missing-parameter void cells linking to `/proto-r2-standards?adopt=<paramName>`, and
 *   a 1-click deep link to `/proto-r2-family?family=<name>`.
 * - Live Revit mode: calls real `callHostOp("revit.catalog.loaded-families", ...)` and displays
 *   real loaded families, categories, type counts, placed instance counts, and type names with
 *   honest empty/error handling and deep link to `/proto-r2-family?family=<name>`.
 */
import { useMemo, useState } from "react";
import {
  Grid,
  gridRefusalOf,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Button, Chip, Empty, Input } from "@pe/ui/write";
import { ELEMENTS, LOADED_FAMILIES, TYPES, type LoadedFamilyMeta } from "./fixtures/project.ts";
import type {
  AsyncState,
  LiveLoadedFamiliesResponse,
  LiveLoadedFamilyEntry,
} from "./live-bridge.ts";
import { stage, typeCellOf, useWork } from "./model.ts";
import { MarkKey, VoidHandoffLink } from "./parts.tsx";

const FAMILY_PARAM_COLS = [
  { key: "PE_G___Manufacturer", label: "Manufacturer", width: 132, kind: "text" as const },
  { key: "PE_G___Model", label: "Model", width: 112, kind: "text" as const },
  { key: "PE_E___Voltage", label: "Volts", width: 74, kind: "number" as const },
  { key: "PE_E___Phase", label: "Ph", width: 58, kind: "number" as const },
  { key: "PE_E___MCA", label: "MCA", width: 74, kind: "number" as const },
  { key: "PE_E___MOCP", label: "MOCP", width: 74, kind: "number" as const },
  { key: "PE_G___Length", label: "L (in)", width: 72, kind: "number" as const },
  { key: "PE_G___Width", label: "W (in)", width: 72, kind: "number" as const },
  { key: "PE_G___Height", label: "H (in)", width: 72, kind: "number" as const },
  { key: "PE_G___WeightOperating", label: "Weight", width: 82, kind: "number" as const },
  { key: "PE_M_HP_COP47", label: "COP 47", width: 78, kind: "number" as const },
  { key: "PE_M_Fan_Filter", label: "Filter", width: 96, kind: "text" as const },
] as const;

interface FixtureFamilyRow {
  readonly id: string;
  readonly family: LoadedFamilyMeta;
  readonly typeId: string;
  readonly typeName: string;
  readonly placedCount: number;
}

export function FixtureLoadedFamiliesLens() {
  const s = useWork();
  const [filter, setFilter] = useState("");
  const [onlyDiskDrift, setOnlyDiskDrift] = useState(false);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [activeVoid, setActiveVoid] = useState<{
    paramName: string;
    familyName: string;
  } | null>(null);
  const [activeInfo, setActiveInfo] = useState<{
    row: FixtureFamilyRow;
    param: string;
  } | null>(null);

  const allRows = useMemo<FixtureFamilyRow[]>(
    () =>
      LOADED_FAMILIES.flatMap((family) =>
        family.typeIds.map((typeId) => {
          const t = TYPES.get(typeId)!;
          return {
            id: typeId,
            family,
            typeId,
            typeName: t.typeName,
            placedCount: ELEMENTS.filter((e) => e.typeId === typeId).length,
          };
        }),
      ),
    [],
  );

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return allRows.filter((r) => {
      if (onlyDiskDrift && !r.family.differsFromDisk) return false;
      if (!q) return true;
      return `${r.family.familyName} ${r.typeName} ${r.family.category}`.toLowerCase().includes(q);
    });
  }, [allRows, filter, onlyDiskDrift]);

  const columns = useMemo<GridColumn<FixtureFamilyRow>[]>(
    () => [
      { key: "familyType", label: "Family : Type", width: 252, pinned: true },
      { key: "disk", label: "Disk", width: 118 },
      { key: "placed", label: "Placed", width: 68, kind: "number" },
      ...FAMILY_PARAM_COLS.map((c) => ({
        key: c.key,
        label: c.label,
        width: c.width,
        kind: c.kind,
      })),
    ],
    [],
  );

  const onCommit = (edits: readonly GridCellEdit[]) => {
    const refused: Omit<GridRefusal, "id">[] = [];
    for (const edit of edits) {
      const row = rows.find((r) => r.id === edit.rowId);
      if (!row) continue;
      const cell = typeCellOf(s, row.typeId, edit.columnKey);
      if (cell.missing) continue;
      const res = stage("human", `${row.family.familyName} : ${row.typeName} · ${edit.columnKey}`, [
        { targets: [cell.key], value: edit.value },
      ]);
      if (res[0]) {
        refused.push({
          rowId: edit.rowId,
          columnKey: edit.columnKey,
          text: edit.value,
          reason: res[0].reason,
        });
      }
    }
    setRefusal(gridRefusalOf(refused));
  };

  const activeCell = activeInfo ? typeCellOf(s, activeInfo.row.typeId, activeInfo.param) : null;
  const driftCount = LOADED_FAMILIES.filter((f) => f.differsFromDisk).length;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Loaded Families Binding & Deep-Link Bar */}
      <div className="r2s-bar">
        {activeVoid ? (
          <VoidHandoffLink paramName={activeVoid.paramName} familyName={activeVoid.familyName} />
        ) : activeInfo && activeCell ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-(--radius) border border-line bg-(--artifact) px-1.5 py-0.5 font-mono">
              <strong className="font-strong">{activeInfo.row.family.familyName}</strong>
              <span className="text-ink-mute">:</span>
              <span>{activeInfo.row.typeName}</span>
            </span>
            <Chip tone="caution">
              type target · {activeCell.elements} placed across{" "}
              {Math.max(1, activeCell.scheduleNames.length)} schedule
              {activeCell.scheduleNames.length === 1 ? "" : "s"}
            </Chip>
            {activeInfo.row.family.differsFromDisk && (
              <Chip tone="alarm">≠ disk · {activeInfo.row.family.diskNote}</Chip>
            )}
            <a
              href={`/proto-r2-family?family=${encodeURIComponent(activeInfo.row.family.familyName)}`}
              data-control="framed"
              className="ml-auto inline-flex items-center gap-1 no-underline"
            >
              Open in Family Bench ↗
            </a>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <span className="truncate text-ink-2">
              <strong className="font-strong text-ink">Loaded Families</strong> ·{" "}
              {LOADED_FAMILIES.length} families ({allRows.length} types) · Same target store as
              Sheet &amp; Loom: edit any type cell here and watch schedules update.
            </span>
            <span className="flex flex-none items-center gap-2">
              <MarkKey />
              <Button
                kind="framed"
                label={`≠ disk (${driftCount})`}
                pressed={onlyDiskDrift}
                onPress={() => setOnlyDiskDrift((v) => !v)}
              />
              <Input
                type="search"
                aria-label="Filter loaded families"
                placeholder="Filter families…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="w-40"
              />
            </span>
          </div>
        )}
      </div>

      {/* Target-Keyed Loaded Families Grid */}
      <div className="r2s-sheet flex min-h-0 min-w-0 flex-1 flex-col">
        <Grid
          ariaLabel="Loaded project families and firm parameter values"
          className="min-h-0 flex-1"
          columns={columns}
          rows={rows}
          getRowId={(r) => r.id}
          onCommit={onCommit}
          refusal={refusal}
          getCell={(row, col) => {
            if (col.key === "familyType") {
              return {
                value: `${row.family.familyName} : ${row.typeName}`,
                editable: false,
                trail: (
                  <a
                    href={`/proto-r2-family?family=${encodeURIComponent(row.family.familyName)}`}
                    data-control="quiet"
                    className="no-underline"
                    title={`Inspect ${row.family.familyName} in Structure (/proto-r2-family)`}
                  >
                    ↗
                  </a>
                ),
              };
            }
            if (col.key === "disk") {
              return row.family.differsFromDisk
                ? {
                    value: "project",
                    editable: false,
                    drift: { value: "disk .rfa newer", label: "≠ disk" },
                    hint: row.family.diskNote,
                  }
                : { value: "matches", editable: false };
            }
            if (col.key === "placed") {
              return { value: String(row.placedCount), editable: false };
            }
            const c = typeCellOf(s, row.typeId, col.key);
            if (c.missing) {
              return {
                value: "",
                editable: false,
                hint: `${row.family.familyName} lacks ${col.key}. Click to share via Standards.`,
                trail: (
                  <button
                    type="button"
                    className="r2s-void"
                    data-missing=""
                    aria-label={`Missing ${col.key} on ${row.family.familyName}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveInfo(null);
                      setActiveVoid({ paramName: col.key, familyName: row.family.familyName });
                    }}
                  />
                ),
              };
            }
            return {
              value: c.text,
              stagedBy: c.staged?.by,
              drift: c.drift !== null ? { value: c.drift, label: c.drift || "blank" } : null,
              editable: true,
            };
          }}
          onActiveCellChange={(a) => {
            if (!a) return;
            if (a.column.key.startsWith("PE_")) {
              const c = typeCellOf(s, a.row.typeId, a.column.key);
              if (c.missing) {
                setActiveInfo(null);
                setActiveVoid({
                  paramName: a.column.key,
                  familyName: a.row.family.familyName,
                });
              } else {
                setActiveVoid(null);
                setActiveInfo({ row: a.row, param: a.column.key });
              }
            } else {
              setActiveVoid(null);
              setActiveInfo({ row: a.row, param: "PE_G___Manufacturer" });
            }
          }}
          empty={
            <Empty story="filter" exit="Clear the filter or ≠ disk toggle.">
              No loaded families match this filter.
            </Empty>
          }
        />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ Live Loaded Families Lens */

export function LiveLoadedFamiliesLens(p: {
  familiesState: AsyncState<LiveLoadedFamiliesResponse>;
  onRefresh: () => void;
  onSwitchFixture: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [category, setCategory] = useState("ALL");
  const data = "data" in p.familiesState ? p.familiesState.data : null;
  const families = useMemo(() => data?.families ?? [], [data]);

  const categories = useMemo(
    () => [...new Set(families.map((f) => f.categoryName ?? "Uncategorized"))].toSorted(),
    [families],
  );

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return families.filter((f) => {
      if (category !== "ALL" && (f.categoryName ?? "Uncategorized") !== category) return false;
      if (!q) return true;
      const hay =
        `${f.familyName} ${f.categoryName ?? ""} ${f.types.map((t) => t.typeName).join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [families, category, filter]);

  const columns = useMemo<GridColumn<LiveLoadedFamilyEntry>[]>(
    () => [
      { key: "familyName", label: "Loaded Family", width: 260, pinned: true },
      { key: "categoryName", label: "Category", width: 170 },
      { key: "typeCount", label: "Types", width: 72, kind: "number" },
      { key: "placedInstanceCount", label: "Placed", width: 76, kind: "number" },
      { key: "types", label: "Type Names", width: 340 },
      { key: "bench", label: "Structure", width: 112 },
    ],
    [],
  );

  if (p.familiesState.kind === "loading" && !data) {
    return (
      <div className="grid flex-1 place-content-center p-gutter font-mono text-ink-2">
        Reading live project families via revit.catalog.loaded-families…
      </div>
    );
  }

  if (p.familiesState.kind === "error") {
    return (
      <div className="grid flex-1 place-content-center gap-2 p-gutter">
        <p data-tone="alarm" className="font-strong">
          Live loaded-families catalog failed
        </p>
        <p className="font-mono text-ink-2">{p.familiesState.message}</p>
        <div className="flex gap-2">
          <Button kind="framed" label="Retry" onPress={p.onRefresh} />
          <Button kind="quiet" label="Switch to Fixture" onPress={p.onSwitchFixture} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="r2s-bar">
        <span className="truncate text-ink-2">
          <strong className="font-strong text-ink">Live Loaded Families</strong>
          {data?.summary
            ? ` · ${data.summary.totalFamilies} families (${data.summary.placedFamilies} placed, ${data.summary.unplacedFamilies} unplaced) · ${data.summary.totalTypes} types · ${data.summary.totalPlacedInstances} instances`
            : ""}
        </span>
        <span className="ml-auto flex flex-none items-center gap-2">
          <select
            aria-label="Filter by category"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="rounded-(--radius) border border-line bg-(--page) px-2 py-0.5 text-ink"
          >
            <option value="ALL">All categories ({categories.length})</option>
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
          <Input
            type="search"
            aria-label="Filter live loaded families"
            placeholder="Filter families or types…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="w-48"
          />
          <Button kind="quiet" label="Refresh" onPress={p.onRefresh} />
        </span>
      </div>

      <div className="r2s-sheet flex min-h-0 min-w-0 flex-1 flex-col">
        <Grid
          ariaLabel="Live Revit loaded families"
          className="min-h-0 flex-1"
          columns={columns}
          rows={filtered}
          getRowId={(r) => String(r.familyId)}
          getCell={(row, col) => {
            if (col.key === "familyName") return { value: row.familyName, editable: false };
            if (col.key === "categoryName")
              return { value: row.categoryName ?? "Uncategorized", editable: false };
            if (col.key === "typeCount") return { value: String(row.typeCount), editable: false };
            if (col.key === "placedInstanceCount") {
              return {
                value: String(row.placedInstanceCount),
                editable: false,
                hint: row.placedInstanceCount === 0 ? "Loaded in project but unplaced" : undefined,
              };
            }
            if (col.key === "types") {
              const names = row.types.map((t) => t.typeName);
              return {
                value:
                  names.slice(0, 5).join(", ") + (names.length > 5 ? ` +${names.length - 5}` : ""),
                editable: false,
                hint: names.join("\n"),
              };
            }
            return {
              value: "",
              editable: false,
              trail: (
                <a
                  href={`/proto-r2-family?family=${encodeURIComponent(row.familyName)}`}
                  data-control="quiet"
                  className="no-underline"
                >
                  Bench ↗
                </a>
              ),
            };
          }}
          empty={
            <Empty story={filter || category !== "ALL" ? "filter" : "scope"} exit="Clear filters.">
              {families.length
                ? "No loaded families match this filter."
                : "No loaded families returned."}
            </Empty>
          }
        />
      </div>
    </div>
  );
}
