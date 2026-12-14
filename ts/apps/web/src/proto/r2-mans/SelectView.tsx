import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Chip, Empty, Input } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Fan,
  Flame,
  Network,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Undo2,
  Users,
} from "lucide-react";
import { fmtNum, fmtRatio, fmtSigned } from "./domain";
import { EnvelopeMinimap, FactLine, RatioRuler } from "./primitives";
import { useR2Mans } from "./store";
import type { EvaluatedUnit, OverrideField } from "./types";

type QuickFilter = "all" | "alarm" | "overrides" | "party" | "cfm-drift";

const OVERRIDE_FIELDS: Array<{ field: OverrideField; label: string; unit: string }> = [
  { field: "coolOdtDb", label: "Cool ODT", unit: "°F" },
  { field: "coolIdtDb", label: "Cool IDT DB", unit: "°F" },
  { field: "coolIdtWb", label: "Cool IDT WB", unit: "°F" },
  { field: "heatIdt", label: "Heat IDT", unit: "°F" },
  { field: "sensLoad", label: "Sensible Load", unit: "Btu/h" },
  { field: "netLoad", label: "Net Cooling Load", unit: "Btu/h" },
  { field: "heatLoad", label: "Heating Load", unit: "Btu/h" },
  { field: "sensCap", label: "Sensible Cap", unit: "Btu/h" },
  { field: "netCap", label: "Net Cap", unit: "Btu/h" },
  { field: "heatCap", label: "Heating Cap", unit: "Btu/h" },
];

export function SelectView() {
  const wb = useR2Mans();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<QuickFilter>("all");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [ovOpen, setOvOpen] = useState(false);
  const [ovField, setOvField] = useState<OverrideField>("coolIdtDb");
  const [ovValue, setOvValue] = useState("");
  const [ovReason, setOvReason] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest("input,textarea,select,[contenteditable],[role=slider]")) return;
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const selected = wb.evalByTag.get(wb.selectedTag) ?? wb.evaluated[0]!;
  const { conditions } = wb.fixture;
  const { ratioFloor, ratioCeiling } = conditions.constants;

  const treeRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (ev: EvaluatedUnit) => {
      if (filter === "alarm" && ev.status !== "alarm") return false;
      if (filter === "overrides" && ev.overrideCount === 0) return false;
      if (filter === "party" && ev.unit.people === 0) return false;
      if (
        filter === "cfm-drift" &&
        !ev.diagnostics.some(
          (d) => d.code === "UPDATE_MANJ_AIRFLOW" || d.code === "TERMINAL_IMBALANCE",
        )
      ) {
        return false;
      }
      if (!q) return true;
      return (
        ev.unit.tag.toLowerCase().includes(q) ||
        ev.unit.model.toLowerCase().includes(q) ||
        ev.areaServed.toLowerCase().includes(q) ||
        ev.rooms.some((r) => r.revitName.toLowerCase().includes(q))
      );
    };

    const byParent = new Map<string, EvaluatedUnit[]>();
    const roots: EvaluatedUnit[] = [];
    for (const ev of wb.evaluated) {
      if (ev.unit.parentTag && wb.evalByTag.has(ev.unit.parentTag)) {
        const list = byParent.get(ev.unit.parentTag) ?? [];
        list.push(ev);
        byParent.set(ev.unit.parentTag, list);
      } else {
        roots.push(ev);
      }
    }

    const rows: Array<{ ev: EvaluatedUnit; depth: number; childCount: number }> = [];
    for (const root of roots) {
      const kids = byParent.get(root.unit.tag) ?? [];
      const matchingKids = kids.filter(matches);
      if (!matches(root) && matchingKids.length === 0) continue;
      rows.push({ ev: root, depth: 0, childCount: kids.length });
      if (!collapsed[root.unit.tag]) {
        const shownKids = q || filter !== "all" ? matchingKids : kids;
        for (const kid of shownKids) {
          rows.push({ ev: kid, depth: 1, childCount: 0 });
        }
      }
    }
    return rows;
  }, [wb.evaluated, wb.evalByTag, query, filter, collapsed]);

  const compatibleModels = useMemo(
    () => wb.fixture.catalog.filter((m) => m.kind === selected.unit.kind),
    [wb.fixture.catalog, selected.unit.kind],
  );

  // Live Plant Rollup target: parent plant/OU if selected is a child, else selected itself (or WWHP-1-4 / B-1-2)
  const plantTarget = selected.unit.parentTag
    ? (wb.evalByTag.get(selected.unit.parentTag) ?? selected)
    : selected;
  const boilerPlant = wb.evalByTag.get("B-1-2");
  const wwhpPlant = wb.evalByTag.get("WWHP-1-4");

  const gauges = [
    {
      name: "Sensible",
      load: selected.sensLoad,
      cap: selected.sensCap,
      value: selected.sensRatio,
    },
    {
      name: "Net cooling",
      load: selected.netLoad,
      cap: selected.netCap,
      value: selected.netRatio,
    },
    {
      name: "Heating",
      load: selected.heatLoad,
      cap: selected.heatCap,
      value: selected.heatRatio,
    },
    {
      name: selected.unit.people > 0 ? `Party (${selected.unit.people}p)` : "Party",
      load: selected.partySensLoad ?? 0,
      cap: selected.sensCap,
      value: selected.partySensRatio,
    },
  ];

  const alarmCount = wb.evaluated.filter((e) => e.status === "alarm").length;
  const overrideUnitsCount = wb.evaluated.filter((e) => e.overrideCount > 0).length;
  const partyCount = wb.evaluated.filter((e) => e.unit.people > 0).length;
  const cfmDriftCount = wb.evaluated.filter((e) =>
    e.diagnostics.some((d) => d.code === "UPDATE_MANJ_AIRFLOW" || d.code === "TERMINAL_IMBALANCE"),
  ).length;

  const submitOverride = () => {
    const num = Number(ovValue);
    if (!Number.isFinite(num) || !ovReason.trim()) return;
    wb.setOverride(selected.unit.tag, ovField, num, ovReason);
    setOvValue("");
    setOvReason("");
    setOvOpen(false);
  };

  return (
    <div className="r2m-select-grid" data-view-panel="select">
      {/* LEFT: Neon A's searchable Plant -> OU -> IU/FC tree with filter chips & inline model swaps */}
      <aside className="r2m-tree-pane" data-ground="recess">
        <div className="r2m-tree-head">
          <div className="r2m-row-between">
            <span className="r2m-kicker">Equipment Tree</span>
            <span className="r2m-mono r2m-muted">
              {treeRows.length} / {wb.evaluated.length}
            </span>
          </div>
          <label className="r2m-search-box">
            <Search size={13} className="r2m-muted" />
            <input
              ref={searchRef}
              type="search"
              aria-label="Search equipment mark, model, or room"
              placeholder="Find mark, model, room  (/)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className="r2m-chip-row">
            {(
              [
                ["all", `All (${wb.evaluated.length})`],
                ["alarm", `Alarms (${alarmCount})`],
                ["overrides", `Overrides (${overrideUnitsCount})`],
                ["party", `Party (${partyCount})`],
                ["cfm-drift", `CFM Δ (${cfmDriftCount})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="r2m-filter-pill"
                aria-pressed={filter === id}
                data-tone={id === "alarm" && alarmCount > 0 ? "alarm" : undefined}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="r2m-scroll r2m-tree-list" data-scroll="">
          {treeRows.length === 0 ? (
            <div className="r2m-pad">
              <Empty story="filter" exit="Clear the active filter or search">
                No matching equipment
              </Empty>
              <Button
                label="Clear filters"
                onPress={() => {
                  setQuery("");
                  setFilter("all");
                }}
              />
            </div>
          ) : (
            treeRows.map(({ ev, depth, childCount }) => {
              const isSel = ev.unit.tag === selected.unit.tag;
              const rowModels = wb.fixture.catalog.filter((m) => m.kind === ev.unit.kind);
              const primaryRatio =
                wb.partyMode && ev.partySensRatio !== null
                  ? ev.partySensRatio
                  : (ev.netRatio ?? ev.heatRatio);
              const ratioTone = ev.combination?.invalidated
                ? "alarm"
                : primaryRatio === null
                  ? undefined
                  : primaryRatio < ratioFloor
                    ? "alarm"
                    : primaryRatio > 1.25
                      ? "caution"
                      : "done";

              return (
                <div
                  key={ev.unit.tag}
                  className={`r2m-tree-row ${depth > 0 ? "r2m-tree-child" : "r2m-tree-root"}`}
                  data-selected={isSel ? "true" : undefined}
                  data-unit-row={ev.unit.tag}
                  onClick={() => wb.setSelectedTag(ev.unit.tag)}
                >
                  <div className="r2m-tree-top">
                    {childCount > 0 ? (
                      <button
                        type="button"
                        className="r2m-expand-btn"
                        aria-label={`Toggle ${ev.unit.tag} children`}
                        aria-expanded={!collapsed[ev.unit.tag]}
                        onClick={(e) => {
                          e.stopPropagation();
                          setCollapsed((c) => ({ ...c, [ev.unit.tag]: !c[ev.unit.tag] }));
                        }}
                      >
                        {collapsed[ev.unit.tag] ? (
                          <ChevronRight size={13} />
                        ) : (
                          <ChevronDown size={13} />
                        )}
                      </button>
                    ) : (
                      <span className="r2m-tree-spacer" />
                    )}
                    <span className="r2m-mono r2m-tree-tag">{ev.unit.tag}</span>
                    <span className="r2m-tree-name" title={ev.areaServed}>
                      {ev.areaServed}
                    </span>
                    <span className="r2m-tree-marks">
                      {ev.combination?.invalidated && (
                        <span data-tone="alarm" title="Multi-head combination invalidated">
                          !
                        </span>
                      )}
                      {ev.overrideCount > 0 && (
                        <span data-tone="caution" title={`${ev.overrideCount} override(s)`}>
                          ◆
                        </span>
                      )}
                      {ev.unit.provenance === "allocated" && (
                        <span className="r2m-muted" title="Allocated remainder (unpublished row)">
                          ≈
                        </span>
                      )}
                    </span>
                    <span className="r2m-mono r2m-tree-ratio" data-tone={ratioTone}>
                      {fmtRatio(primaryRatio)}
                    </span>
                  </div>

                  {/* Inline model swapper directly inside the tree row */}
                  <div className="r2m-tree-sub" onClick={(e) => e.stopPropagation()}>
                    <select
                      aria-label={`Swap model for ${ev.unit.tag}`}
                      className="r2m-inline-select r2m-mono"
                      value={ev.unit.model}
                      onChange={(e) => wb.updateUnitModel(ev.unit.tag, e.target.value)}
                    >
                      {rowModels.map((m) => (
                        <option key={m.model} value={m.model}>
                          {m.model}
                        </option>
                      ))}
                    </select>
                    {ev.unit.qty > 1 && <span className="r2m-mono r2m-muted">×{ev.unit.qty}</span>}
                    {ev.unit.standbyOnly && (
                      <span className="r2m-tag-pill" data-tone="caution">
                        N+1
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="r2m-tree-foot">
          <span data-tone="caution">◆ Override</span>
          <span>≈ Allocated</span>
          <span data-tone="alarm">! Alarm / Combo</span>
        </div>
      </aside>

      {/* CENTER: Astra A's Braun/Tufte Sizing Bench */}
      <main className="r2m-bench r2m-scroll" data-ground="page" data-scroll="">
        <div className="r2m-bench-head">
          <div>
            <div className="r2m-kicker">
              {selected.unit.parentTag
                ? `Parent: ${selected.unit.parentTag}`
                : "Central / Standalone"}
              {" · "}
              {selected.unit.revitElementId}
              {" · "}
              {selected.unit.provenance === "published" ? "Published row" : "Allocated remainder"}
            </div>
            <h1 className="r2m-serif-title">
              <span className="r2m-mono">{selected.unit.tag}</span> {selected.areaServed}
            </h1>
          </div>
          <div className="r2m-row">
            {selected.unit.standbyOnly && (
              <Chip tone="caution">N+1 Standby · demand counted once</Chip>
            )}
            {selected.overrideCount > 0 && (
              <Chip tone="caution">
                ◆{" "}
                {selected.staleOverrideCount > 0
                  ? "Stale override"
                  : `${selected.overrideCount} override`}
              </Chip>
            )}
            <Fan size={20} className="r2m-muted" />
          </div>
        </div>

        {/* Multi-Head Combination Invalidation Guard (Osuri OU-3 / OU-4) */}
        {selected.combination?.invalidated && (
          <div className="r2m-banner" data-tone="alarm" data-combo-invalidated="true">
            <AlertTriangle size={16} />
            <div className="r2m-banner-body">
              <strong>
                Multi-head combination rating invalidated ({selected.combination.parentTag})
              </strong>
              <p>{selected.combination.detail}</p>
            </div>
            <div className="r2m-row">
              <Button
                label="Restore DSB baseline"
                icon={<RotateCcw size={13} />}
                onPress={() => wb.restoreCombinationBaseline(selected.combination!.parentTag)}
              />
              <Button
                kind="framed"
                label="Mark re-rated"
                onPress={() => wb.rerateCombination(selected.combination!.parentTag)}
              />
            </div>
          </div>
        )}

        {/* Chadds FC-4 1 Btu/h Rounding Honesty Callout */}
        {selected.unit.roundingNote && (
          <div className="r2m-banner" data-tone="pea" data-fc4-rounding="true">
            <div className="r2m-banner-body">
              <strong>
                RHVAC system reading preserved: {fmtNum(selected.unit.roundingNote.reportedNet)}{" "}
                Btu/h net (1 Btu/h rounding delta)
              </strong>
              <p>
                Displayed rows sum to{" "}
                <span className="r2m-mono">
                  {fmtNum(selected.unit.roundingNote.roomNet)} +{" "}
                  {fmtNum(selected.unit.roundingNote.ventNet)} −{" "}
                  {fmtNum(Math.abs(selected.unit.roundingNote.miscReturnNet))} ={" "}
                  {fmtNum(selected.unit.roundingNote.displayedSum)} Btu/h
                </span>
                . {selected.unit.roundingNote.explanation}
              </p>
            </div>
          </div>
        )}

        {/* Equipment Selector & Conditions Strip */}
        <section className="r2m-bench-section">
          <div className="r2m-equip-grid">
            <label className="r2m-field r2m-field-wide">
              <span>
                Selected Model ·{" "}
                <strong
                  className="r2m-mono"
                  data-tone={selected.capSource === "invalidated-combo" ? "alarm" : undefined}
                >
                  {selected.capSource === "dsb"
                    ? "DSB condition-corrected"
                    : selected.capSource === "invalidated-combo"
                      ? "INVALIDATED COMBO"
                      : selected.capSource}
                </strong>
              </span>
              <select
                aria-label="Selected equipment model"
                className="r2m-select r2m-mono"
                value={selected.unit.model}
                onChange={(e) => wb.updateUnitModel(selected.unit.tag, e.target.value)}
              >
                {compatibleModels.map((m) => (
                  <option key={m.model} value={m.model}>
                    {m.model} — {m.ratingOrigin}
                  </option>
                ))}
              </select>
            </label>

            <label className="r2m-field">
              <span>Qty</span>
              <Input
                type="number"
                aria-label="Equipment quantity"
                min={1}
                max={12}
                value={selected.unit.qty}
                onChange={(e) =>
                  wb.updateUnitQty(selected.unit.tag, Math.max(1, Number(e.target.value) || 1))
                }
              />
            </label>

            {!selected.isParent && (
              <label className="r2m-field">
                <span>Party guests</span>
                <Input
                  type="number"
                  aria-label="Party guest count"
                  min={0}
                  max={120}
                  value={selected.unit.people}
                  onChange={(e) =>
                    wb.updateUnitPeople(selected.unit.tag, Math.max(0, Number(e.target.value) || 0))
                  }
                />
              </label>
            )}
          </div>

          <div className="r2m-cond-line r2m-mono">
            <span>Cool ODT {selected.coolOdtDb}°F</span>
            <span data-tone={selected.unit.overrides.coolIdtDb ? "caution" : undefined}>
              Cool IDT {selected.coolIdtDb.toFixed(1)} / {selected.coolIdtWb.toFixed(1)}°F
            </span>
            <span>
              Heat {selected.heatOdt}°F {conditions.heatOdtWb !== null ? "WB" : "DB"} →{" "}
              {selected.heatIdt}°F
            </span>
            {selected.equipmentFanCfm !== null && selected.equipmentFanCfm > 0 && (
              <span>Fan {fmtNum(selected.equipmentFanCfm)} CFM</span>
            )}
          </div>
        </section>

        {/* Astra A's Tick-Marked Capacity ÷ Load Ratio Rulers */}
        <section className="r2m-bench-section">
          <div className="r2m-row-between">
            <h2 className="r2m-section-title">Capacity ÷ load (exact unrounded inputs)</h2>
            <span className="r2m-muted r2m-mono">
              Target {ratioFloor.toFixed(2)} – {ratioCeiling.toFixed(2)}× · review &gt; 1.25×
            </span>
          </div>

          <div className="r2m-gauge-row r2m-gauge-head">
            <span>Mode</span>
            <span className="r2m-right">Load (Btu/h)</span>
            <span className="r2m-right">Capacity</span>
            <span className="r2m-right">Ratio</span>
            <div className="r2m-ruler-scale r2m-mono">
              <span>0</span>
              <span>1.0</span>
              <span>2.0×</span>
            </div>
          </div>

          {gauges.map((g) => {
            const invalid = Boolean(selected.combination?.invalidated);
            const tone = invalid
              ? "alarm"
              : g.value === null
                ? undefined
                : g.value < ratioFloor
                  ? "alarm"
                  : g.value > 1.25
                    ? "caution"
                    : "done";
            return (
              <div className="r2m-gauge-row" key={g.name} data-gauge-mode={g.name.toLowerCase()}>
                <span>{g.name}</span>
                <span className="r2m-right r2m-mono">{g.load > 0 ? fmtNum(g.load) : "—"}</span>
                <span className="r2m-right r2m-mono">
                  {g.cap !== null ? fmtNum(g.cap, g.cap % 1 !== 0 ? 1 : 0) : "—"}
                </span>
                <span className="r2m-right r2m-mono r2m-ratio-big" data-tone={tone}>
                  {g.value !== null ? g.value.toFixed(2) : "—"}
                </span>
                {g.value !== null ? (
                  <RatioRuler
                    value={g.value}
                    low={ratioFloor}
                    high={ratioCeiling}
                    invalidated={invalid}
                  />
                ) : (
                  <span className="r2m-muted">
                    {g.name.startsWith("Party") ? "No guests" : "n/a"}
                  </span>
                )}
              </div>
            );
          })}

          <div className="r2m-meta-strip">
            <span>
              Lat→Sen conv:{" "}
              <strong className="r2m-mono">
                {selected.latSenConvBtu ? `${fmtNum(selected.latSenConvBtu)} Btu/h` : "n/a"}
              </strong>
            </span>
            <span>
              Eligible Aux Heat:{" "}
              <strong
                className="r2m-mono"
                data-tone={selected.heatStripsKw > 0 ? "alarm" : undefined}
              >
                {selected.unit.parentTag ? `${selected.heatStripsKw} kW` : "n/a"}
              </strong>
            </span>
            {selected.partyNetLoad !== null && (
              <span>
                Party Net:{" "}
                <strong className="r2m-mono">
                  {fmtNum(selected.partyNetLoad)} Btu/h ({fmtRatio(selected.partyNetRatio)})
                </strong>
              </span>
            )}
          </div>
        </section>

        {/* Party Load Slider */}
        {!selected.isParent && (
          <section className="r2m-bench-section">
            <div className="r2m-row-between">
              <h2 className="r2m-section-title">
                <Users size={14} /> Party load sensitivity
              </h2>
              <span className="r2m-mono r2m-muted">
                {selected.unit.people} guests · +
                {fmtNum(selected.unit.people * conditions.constants.partySensPerPerson)} sens / +
                {fmtNum(selected.unit.people * conditions.constants.partyNetPerPerson)} net Btu/h
              </span>
            </div>
            <Slider
              label="Party guest count"
              min={0}
              max={Math.max(40, selected.unit.people)}
              value={selected.unit.people}
              onValueChange={(n) => wb.updateUnitPeople(selected.unit.tag, n)}
            />
          </section>
        )}

        {/* Auditable Amber Overrides */}
        <section className="r2m-bench-section">
          <div className="r2m-row-between">
            <h2 className="r2m-section-title">
              <SlidersHorizontal size={14} /> Auditable Overrides ({selected.overrideCount})
            </h2>
            <Button
              label={ovOpen ? "Close form" : "Record override"}
              pressed={ovOpen}
              onPress={() => setOvOpen((v) => !v)}
            />
          </div>

          {selected.overrideCount === 0 ? (
            <div className="r2m-muted">
              Inherited cleanly from Project Conditions, RHVAC Load Preview, and DSB/Catalog.
            </div>
          ) : (
            <div className="r2m-stack-sm">
              {Object.values(selected.unit.overrides).map((ov) => {
                if (!ov) return null;
                return (
                  <div key={ov.field} className="r2m-amber-box" data-tone="caution" data-wash="">
                    <div className="r2m-row-between">
                      <strong className="r2m-mono">
                        {ov.field}: {fmtNum(ov.originalValue, 1)} → {fmtNum(ov.value, 1)}
                        {ov.stale ? " · STALE (check import)" : ""}
                      </strong>
                      <div className="r2m-row">
                        {ov.stale && (
                          <Button
                            kind="framed"
                            label="Confirm basis"
                            onPress={() => wb.verifyOverride(selected.unit.tag, ov.field)}
                          />
                        )}
                        <Button
                          kind="quiet"
                          icon={<Undo2 size={12} />}
                          label="Reset"
                          onPress={() => wb.clearOverride(selected.unit.tag, ov.field)}
                        />
                      </div>
                    </div>
                    <div>{ov.reason}</div>
                    <div className="r2m-mono r2m-muted">
                      {ov.author} · {ov.updatedAt} · basis {ov.baselineHash}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {ovOpen && (
            <div className="r2m-ov-form">
              <select
                aria-label="Override field"
                className="r2m-select"
                value={ovField}
                onChange={(e) => setOvField(e.target.value as OverrideField)}
              >
                {OVERRIDE_FIELDS.map((f) => (
                  <option key={f.field} value={f.field}>
                    {f.label} ({f.unit})
                  </option>
                ))}
              </select>
              <Input
                type="number"
                aria-label="Override value"
                placeholder="Value"
                value={ovValue}
                onChange={(e) => setOvValue(e.target.value)}
              />
              <Input
                aria-label="Override reason"
                placeholder="Design reason (required)"
                value={ovReason}
                onChange={(e) => setOvReason(e.target.value)}
              />
              <Button
                kind="commit"
                label="Apply"
                refusal={!ovValue || !ovReason.trim() ? "Enter value and reason" : null}
                onPress={submitOverride}
              />
            </div>
          )}
        </section>

        {/* Airflow Three-Truth & Connected Children */}
        <section className="r2m-bench-section">
          <div className="r2m-row-between">
            <h2 className="r2m-section-title">
              {selected.childTags.length > 0
                ? `Connected children (${selected.childTags.length})`
                : "Airflow three-truth · CFM"}
            </h2>
            {selected.rooms.length > 0 && (
              <Button
                kind="quiet"
                icon={<ArrowRight size={13} />}
                label="Open in Balance"
                onPress={() => {
                  wb.setBalanceSystemTag(selected.unit.tag);
                  wb.setView("balance");
                }}
              />
            )}
          </div>

          {selected.childTags.length > 0 ? (
            <div className="r2m-stack-xs">
              {selected.childTags.slice(0, 8).map((cTag) => {
                const cEv = wb.evalByTag.get(cTag);
                if (!cEv) return null;
                return (
                  <FactLine
                    key={cTag}
                    label={
                      <button
                        type="button"
                        className="r2m-link-btn"
                        onClick={() => wb.setSelectedTag(cTag)}
                      >
                        <span className="r2m-mono">{cTag}</span> · {cEv.areaServed} (
                        {cEv.unit.model})
                      </button>
                    }
                    tone={cEv.combination?.invalidated ? "alarm" : undefined}
                  >
                    {fmtNum(cEv.netLoad)} load / {fmtNum(cEv.netCap)} cap
                  </FactLine>
                );
              })}
              {selected.childTags.length > 8 && (
                <div className="r2m-muted">
                  + {selected.childTags.length - 8} more connected units in tree
                </div>
              )}
            </div>
          ) : (
            <div>
              <FactLine label="RHVAC Manual J design">{fmtNum(selected.rhvacCfm)} CFM</FactLine>
              <FactLine
                label="Selected equipment fan"
                tone={
                  selected.airflowDeltaManJVsEquip &&
                  Math.abs(selected.airflowDeltaManJVsEquip) >= 5
                    ? "caution"
                    : undefined
                }
              >
                {fmtNum(selected.equipmentFanCfm)} CFM
                {selected.airflowDeltaManJVsEquip
                  ? ` (${fmtSigned(selected.airflowDeltaManJVsEquip)} vs ManJ)`
                  : ""}
              </FactLine>
              <FactLine label="Modeled room supply terminals">
                {selected.rooms.length > 0
                  ? `${fmtNum(selected.terminalSupplyCfm)} CFM (${selected.rooms.length} rooms)`
                  : "No rooms modeled in excerpt"}
              </FactLine>
            </div>
          )}
        </section>
      </main>

      {/* RIGHT: Neon D's 2D Envelope Minimap above Astra A's Live Plant Rollup Card */}
      <aside className="r2m-rail r2m-scroll" data-ground="artifact" data-scroll="">
        <EnvelopeMinimap
          evaluated={wb.evaluated}
          selectedTag={selected.unit.tag}
          onSelect={wb.setSelectedTag}
        />

        {/* Astra A's Live Plant Rollup Card */}
        <section className="r2m-card">
          <div className="r2m-card-head">
            <span className="r2m-kicker">
              <Network size={13} /> Live Plant Rollup
            </span>
            <button
              type="button"
              className="r2m-link-btn r2m-mono"
              onClick={() => wb.setSelectedTag(plantTarget.unit.tag)}
            >
              {plantTarget.unit.tag}
            </button>
          </div>
          <div className="r2m-card-body">
            {plantTarget.childTags.length > 0 ? (
              <>
                <FactLine label="Equipment">
                  {plantTarget.unit.qty} × {plantTarget.unit.model}
                </FactLine>
                <FactLine label="Connected children">{plantTarget.childTags.length} units</FactLine>
                <FactLine label="Summed Net Cool">{fmtNum(plantTarget.netLoad)} Btu/h</FactLine>
                <FactLine label="Summed Heating">{fmtNum(plantTarget.heatLoad)} Btu/h</FactLine>
                <FactLine
                  label="Plant Net Cap ÷ Load"
                  tone={
                    plantTarget.combination?.invalidated
                      ? "alarm"
                      : plantTarget.netRatio && plantTarget.netRatio < 1
                        ? "alarm"
                        : "done"
                  }
                >
                  {fmtRatio(plantTarget.netRatio)} ({fmtNum(plantTarget.netCap)})
                </FactLine>
                <FactLine
                  label="Plant Heat Cap ÷ Load"
                  tone={plantTarget.heatRatio && plantTarget.heatRatio < 1 ? "alarm" : "done"}
                >
                  {fmtRatio(plantTarget.heatRatio)} ({fmtNum(plantTarget.heatCap)})
                </FactLine>
                {plantTarget.connectedCapRatio !== null && (
                  <FactLine label="Nominal connected ratio">
                    {(plantTarget.connectedCapRatio * 100).toFixed(0)}%
                  </FactLine>
                )}
              </>
            ) : (
              <>
                <FactLine label="Standalone unit">
                  {selected.unit.qty} × {selected.unit.model}
                </FactLine>
                {wwhpPlant && (
                  <FactLine label="WWHP-1-4 (36 FCs)">
                    {fmtRatio(wwhpPlant.netRatio)} cool · {fmtRatio(wwhpPlant.heatRatio)} heat
                  </FactLine>
                )}
              </>
            )}

            {boilerPlant && (
              <div className="r2m-subcard">
                <div className="r2m-row-between">
                  <button
                    type="button"
                    className="r2m-link-btn r2m-mono"
                    onClick={() => wb.setSelectedTag("B-1-2")}
                  >
                    <Flame size={12} /> B-1-2 Snowmelt
                  </button>
                  <span
                    className="r2m-mono"
                    data-tone={
                      boilerPlant.heatRatio && boilerPlant.heatRatio < 1 ? "alarm" : "done"
                    }
                  >
                    {fmtRatio(boilerPlant.heatRatio)}
                  </span>
                </div>
                <div className="r2m-muted r2m-mono">
                  {boilerPlant.unit.qty} × {boilerPlant.unit.model} = {fmtNum(boilerPlant.heatCap)}{" "}
                  / {fmtNum(boilerPlant.heatLoad)} Btu/h
                </div>
                <Button
                  kind="quiet"
                  label="Compare boiler scenarios →"
                  onPress={() => wb.setView("issue")}
                />
              </div>
            )}
          </div>
        </section>

        {/* Decision History */}
        <section className="r2m-card">
          <div className="r2m-card-head">
            <span className="r2m-kicker">Design Decisions</span>
            <span className="r2m-mono r2m-muted">{wb.fixture.decisionLog.length}</span>
          </div>
          <div className="r2m-card-body r2m-history-list">
            {wb.fixture.decisionLog.slice(0, 6).map((entry, idx) => (
              <div key={idx} className="r2m-history-item">
                {entry}
              </div>
            ))}
          </div>
        </section>
      </aside>
    </div>
  );
}
