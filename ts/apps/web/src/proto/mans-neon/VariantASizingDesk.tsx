import { useEffect, useMemo, useRef, useState } from "react";
import { Split } from "@pe/ui/pane";
import { Button, Chip } from "@pe/ui/write";
import {
  ChevronDown,
  ChevronRight,
  Flame,
  Layers,
  Search,
  ShieldAlert,
  Sparkles,
  Undo2,
  Users,
} from "lucide-react";
import { formatBtu } from "./calc";
import { RatioBulletGauge, WorkbenchTopBar, unitKindLabel } from "./shared";
import { useMansWorkbench } from "./store";
import type { EvaluatedUnit, OverrideField } from "./types";

type QuickFilter = "all" | "alarm" | "overrides" | "cfm-drift" | "strips" | "party";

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

export function VariantASizingDesk() {
  const wb = useMansWorkbench();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<QuickFilter>("all");
  const [collapsedParents, setCollapsedParents] = useState<Record<string, boolean>>({});
  const [expandedRooms, setExpandedRooms] = useState<Record<string, boolean>>({});
  const [ovField, setOvField] = useState<OverrideField>("coolIdtDb");
  const [ovValue, setOvValue] = useState("");
  const [ovReason, setOvReason] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  // `/` focuses search input per Surface Philosophy N3
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
      ) {
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const selectedEval = wb.evalByTag.get(wb.selectedTag) ?? wb.evaluated[0];

  // Build ordered hierarchical tree rows: top-level parents/standalone, followed by their children
  const treeRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matchesItem = (ev: EvaluatedUnit) => {
      if (filter === "alarm" && ev.status !== "alarm") return false;
      if (filter === "overrides" && ev.overrideCount === 0) return false;
      if (
        filter === "cfm-drift" &&
        !ev.diagnostics.some(
          (d) => d.code === "UPDATE_MANJ_AIRFLOW" || d.code === "TERMINAL_IMBALANCE",
        )
      ) {
        return false;
      }
      if (filter === "strips" && ev.heatStripsKw === 0) return false;
      if (filter === "party" && ev.unit.people === 0) return false;

      if (!q) return true;
      return (
        ev.unit.tag.toLowerCase().includes(q) ||
        ev.unit.model.toLowerCase().includes(q) ||
        ev.areaServed.toLowerCase().includes(q) ||
        ev.unit.notes.toLowerCase().includes(q) ||
        ev.rooms.some(
          (r) => r.revitName.toLowerCase().includes(q) || r.revitNumber.toLowerCase().includes(q),
        )
      );
    };

    const childrenByParent = new Map<string, EvaluatedUnit[]>();
    const roots: EvaluatedUnit[] = [];
    for (const ev of wb.evaluated) {
      if (ev.unit.parentTag && wb.evalByTag.has(ev.unit.parentTag)) {
        const list = childrenByParent.get(ev.unit.parentTag) ?? [];
        list.push(ev);
        childrenByParent.set(ev.unit.parentTag, list);
      } else {
        roots.push(ev);
      }
    }

    const out: Array<{ ev: EvaluatedUnit; depth: number; childCount: number }> = [];
    for (const root of roots) {
      const kids = childrenByParent.get(root.unit.tag) ?? [];
      const matchingKids = kids.filter(matchesItem);
      const rootMatches = matchesItem(root);
      if (!rootMatches && matchingKids.length === 0) continue;

      out.push({ ev: root, depth: 0, childCount: kids.length });
      if (!collapsedParents[root.unit.tag]) {
        for (const kid of q || filter !== "all" ? matchingKids : kids) {
          out.push({ ev: kid, depth: 1, childCount: 0 });
        }
      }
    }
    return out;
  }, [wb.evaluated, wb.evalByTag, query, filter, collapsedParents]);

  const compatibleModels = useMemo(() => {
    if (!selectedEval) return [];
    return wb.fixture.catalog.filter((m) => m.kind === selectedEval.unit.kind);
  }, [wb.fixture.catalog, selectedEval]);

  const totalNetCool = useMemo(() => {
    const leafUnits = wb.evaluated.filter(
      (e) =>
        !e.isParent &&
        e.unit.kind !== "wine" &&
        e.unit.kind !== "unit-heater" &&
        e.unit.kind !== "plant-boiler",
    );
    return leafUnits.reduce((s, e) => s + e.netLoad, 0);
  }, [wb.evaluated]);

  const totalHeat = useMemo(() => {
    const leafUnits = wb.evaluated.filter(
      (e) =>
        !e.isParent &&
        e.unit.kind !== "wine" &&
        e.unit.kind !== "unit-heater" &&
        e.unit.kind !== "plant-boiler",
    );
    return leafUnits.reduce((s, e) => s + e.heatLoad, 0);
  }, [wb.evaluated]);

  const totalStripsKw = useMemo(
    () => wb.evaluated.reduce((s, e) => s + e.heatStripsKw, 0),
    [wb.evaluated],
  );

  const toggleParent = (tag: string) =>
    setCollapsedParents((prev) => ({ ...prev, [tag]: !prev[tag] }));

  const toggleRooms = (tag: string) => setExpandedRooms((prev) => ({ ...prev, [tag]: !prev[tag] }));

  const handleAddOverride = () => {
    if (!selectedEval) return;
    const parsed = Number(ovValue);
    if (!Number.isFinite(parsed)) return;
    wb.setOverride(
      selectedEval.unit.tag,
      ovField,
      parsed,
      ovReason || `Manual ${ovField} override`,
    );
    setOvValue("");
    setOvReason("");
  };

  return (
    <>
      <WorkbenchTopBar subtitle="A · System Tree & Manual S Sizing Desk" />
      <div className="mn-body">
        <div className="mn-kpi-grid">
          <div className="mn-kpi">
            <span className="mn-kpi-label">Building Net Cooling</span>
            <span className="mn-kpi-val">
              {formatBtu(totalNetCool)} <span className="text-ink-2">Btu/h</span>
            </span>
            <span className="mn-kpi-sub mn-mono">{(totalNetCool / 12000).toFixed(2)} tons net</span>
          </div>
          <div className="mn-kpi">
            <span className="mn-kpi-label">Building Heating Loss</span>
            <span className="mn-kpi-val">
              {formatBtu(totalHeat)} <span className="text-ink-2">Btu/h</span>
            </span>
            <span className="mn-kpi-sub mn-mono">
              {wb.evaluated.filter((e) => !e.isParent).length} terminal units ·{" "}
              {wb.evaluated.filter((e) => e.isParent).length} plants/OUs
            </span>
          </div>
          <div className="mn-kpi">
            <span className="mn-kpi-label">Manual S Compliance</span>
            <span
              className="mn-kpi-val"
              data-tone={wb.evaluated.some((e) => e.status === "alarm") ? "alarm" : "done"}
            >
              {wb.evaluated.filter((e) => e.status === "ok").length} / {wb.evaluated.length}
            </span>
            <span className="mn-kpi-sub">
              {wb.evaluated.filter((e) => e.status === "alarm").length} under/missing ·{" "}
              {wb.evaluated.filter((e) => e.overrideCount > 0).length} with overrides
            </span>
          </div>
          <div className="mn-kpi">
            <span className="mn-kpi-label">Aux Heat Strips Required</span>
            <span className="mn-kpi-val" data-tone={totalStripsKw > 0 ? "caution" : "done"}>
              {totalStripsKw} kW
            </span>
            <span className="mn-kpi-sub">
              Threshold &gt; {wb.fixture.conditions.constants.stripThresholdBtu.toLocaleString()}{" "}
              Btu/h deficit
            </span>
          </div>
        </div>

        <div className="flex min-h-0 flex-1">
          <Split
            id="mans-neon-a-split"
            axis="row"
            sized={{ side: "end", px: 380, max: 520 }}
            startSide={{ floor: 520 }}
            endSide={{ floor: 320, fold: "inspector" }}
            start={
              <section className="mn-panel flex-1">
                <div className="mn-filterbar">
                  <label className="inline-flex items-center gap-1.5 border border-line-2 bg-(--page) px-2 py-0.5 rounded-(--radius)">
                    <Search size={13} className="text-ink-2" />
                    <input
                      ref={searchRef}
                      type="search"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Filter tag, model, room… ( / )"
                      aria-label="Filter equipment tree"
                      className="border-0 bg-transparent text-ink outline-none w-[190px] text-[12px]"
                    />
                  </label>

                  {(
                    [
                      ["all", `All (${wb.evaluated.length})`],
                      [
                        "alarm",
                        `Alarms (${wb.evaluated.filter((e) => e.status === "alarm").length})`,
                      ],
                      [
                        "overrides",
                        `Overrides (${wb.evaluated.filter((e) => e.overrideCount > 0).length})`,
                      ],
                      ["party", `Party (${wb.evaluated.filter((e) => e.unit.people > 0).length})`],
                      ["cfm-drift", "CFM Drift"],
                      ["strips", "Heat Strips"],
                    ] as const
                  ).map(([id, lbl]) => (
                    <Button
                      key={id}
                      kind={filter === id ? "framed" : "quiet"}
                      pressed={filter === id}
                      label={lbl}
                      onPress={() => setFilter(id)}
                    />
                  ))}

                  <div className="ms-auto flex items-center gap-2">
                    <Button
                      kind={wb.partyMode ? "commit" : "framed"}
                      pressed={wb.partyMode}
                      icon={<Users size={13} />}
                      label={wb.partyMode ? "Party Load: ON (+250/500)" : "Party Load: OFF"}
                      onPress={() => wb.setPartyMode(!wb.partyMode)}
                    />
                  </div>
                </div>

                <div
                  className="mn-table-wrap"
                  tabIndex={0}
                  role="region"
                  aria-label="Manual S equipment hierarchy"
                >
                  <table className="mn-table">
                    <thead>
                      <tr>
                        <th>Tag / Hierarchy</th>
                        <th>Model (Swap Live)</th>
                        <th className="mn-num">Qty</th>
                        <th>Area Served</th>
                        <th className="mn-num">CFM</th>
                        <th>IDT °F</th>
                        <th className="mn-num">{wb.partyMode ? "Party Sens" : "Sens Load"}</th>
                        <th>{wb.partyMode ? "Party Sens Ratio" : "Sens Ratio"}</th>
                        <th>{wb.partyMode ? "Party Net Ratio" : "Net Ratio"}</th>
                        <th>Heat Ratio</th>
                        <th className="mn-num">Strips</th>
                        <th>Checks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {treeRows.map(({ ev, depth, childCount }) => {
                        const isSelected = selectedEval?.unit.tag === ev.unit.tag;
                        const rowModels = wb.fixture.catalog.filter((m) => m.kind === ev.unit.kind);
                        const sensDisplayLoad =
                          wb.partyMode && ev.partySensLoad ? ev.partySensLoad : ev.sensLoad;
                        const sensDisplayRatio =
                          wb.partyMode && ev.partySensRatio ? ev.partySensRatio : ev.sensRatio;
                        const netDisplayRatio =
                          wb.partyMode && ev.partyNetRatio ? ev.partyNetRatio : ev.netRatio;
                        const hasTempOverride = Boolean(
                          ev.unit.overrides.coolIdtDb ||
                          ev.unit.overrides.coolIdtWb ||
                          ev.unit.overrides.coolOdtDb ||
                          ev.unit.overrides.heatIdt,
                        );
                        const hasLoadOverride = Boolean(
                          ev.unit.overrides.sensLoad ||
                          ev.unit.overrides.netLoad ||
                          ev.unit.overrides.heatLoad,
                        );
                        const roomsOpen = Boolean(expandedRooms[ev.unit.tag]);

                        return (
                          <FragmentRow
                            key={ev.unit.tag}
                            ev={ev}
                            depth={depth}
                            childCount={childCount}
                            isSelected={isSelected}
                            collapsed={Boolean(collapsedParents[ev.unit.tag])}
                            roomsOpen={roomsOpen}
                            rowModels={rowModels}
                            sensDisplayLoad={sensDisplayLoad}
                            sensDisplayRatio={sensDisplayRatio}
                            netDisplayRatio={netDisplayRatio}
                            hasTempOverride={hasTempOverride}
                            hasLoadOverride={hasLoadOverride}
                            onSelect={() => wb.setSelectedTag(ev.unit.tag)}
                            onToggleParent={() => toggleParent(ev.unit.tag)}
                            onToggleRooms={() => toggleRooms(ev.unit.tag)}
                            onSwapModel={(m) => wb.updateUnitModel(ev.unit.tag, m)}
                          />
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            }
            end={
              selectedEval ? (
                <aside className="mn-panel flex-1" data-ground="artifact">
                  <div className="mn-panel-head">
                    <h2 className="mn-panel-title">
                      <Layers size={13} />
                      {selectedEval.unit.tag} · {unitKindLabel(selectedEval.unit.kind)}
                    </h2>
                    <span
                      className="mn-badge"
                      data-tone={
                        selectedEval.capSource === "dsb"
                          ? "pea"
                          : selectedEval.capSource === "override"
                            ? "caution"
                            : undefined
                      }
                    >
                      cap: {selectedEval.capSource}
                    </span>
                  </div>

                  <div className="mn-scroll p-3 flex flex-col gap-3">
                    {/* Header identity & model selector */}
                    <div className="flex flex-col gap-1.5 border-b border-line pb-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <strong className="text-[14px]">{selectedEval.areaServed}</strong>
                        <span className="mn-mono text-ink-2">
                          {selectedEval.unit.revitElementId}
                        </span>
                      </div>
                      <div className="text-ink-2 text-[11px] mn-mono">
                        RHVAC: {selectedEval.unit.rhvacSystemName}
                      </div>

                      <div className="mn-form-grid mt-1">
                        <div className="mn-field-box">
                          <label htmlFor="insp-model">Selected Model</label>
                          <select
                            id="insp-model"
                            className="mn-select mn-mono"
                            value={selectedEval.unit.model}
                            onChange={(e) =>
                              wb.updateUnitModel(selectedEval.unit.tag, e.target.value)
                            }
                          >
                            {compatibleModels.map((m) => (
                              <option key={m.model} value={m.model}>
                                {m.model}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="mn-field-box">
                          <label htmlFor="insp-qty">Qty (Revit Instances)</label>
                          <input
                            id="insp-qty"
                            type="number"
                            min={1}
                            max={12}
                            className="mn-input mn-input-mono"
                            value={selectedEval.unit.qty}
                            onChange={(e) =>
                              wb.updateUnitQty(selectedEval.unit.tag, Number(e.target.value) || 1)
                            }
                          />
                        </div>
                        <div className="mn-field-box">
                          <label htmlFor="insp-people">Party People (+250/500)</label>
                          <input
                            id="insp-people"
                            type="number"
                            min={0}
                            max={120}
                            className="mn-input mn-input-mono"
                            value={selectedEval.unit.people}
                            onChange={(e) =>
                              wb.updateUnitPeople(
                                selectedEval.unit.tag,
                                Number(e.target.value) || 0,
                              )
                            }
                          />
                        </div>
                      </div>
                    </div>

                    {/* Capacity vs Load Physics Table */}
                    <div className="flex flex-col gap-1.5 border-b border-line pb-2.5">
                      <div className="mn-panel-title">Manual S Capacity Verification</div>
                      <table className="mn-table">
                        <thead>
                          <tr>
                            <th>Mode</th>
                            <th className="mn-num">Load</th>
                            <th className="mn-num">Capacity</th>
                            <th>Ratio</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td>Sensible Cool</td>
                            <td className="mn-num mn-mono">{formatBtu(selectedEval.sensLoad)}</td>
                            <td className="mn-num mn-mono">{formatBtu(selectedEval.sensCap)}</td>
                            <td>
                              <RatioBulletGauge ratio={selectedEval.sensRatio} label="Sensible" />
                            </td>
                          </tr>
                          <tr>
                            <td>Net Total Cool</td>
                            <td className="mn-num mn-mono">{formatBtu(selectedEval.netLoad)}</td>
                            <td className="mn-num mn-mono">{formatBtu(selectedEval.netCap)}</td>
                            <td>
                              <RatioBulletGauge ratio={selectedEval.netRatio} label="Net Cooling" />
                            </td>
                          </tr>
                          <tr>
                            <td>Heating</td>
                            <td className="mn-num mn-mono">{formatBtu(selectedEval.heatLoad)}</td>
                            <td className="mn-num mn-mono">{formatBtu(selectedEval.heatCap)}</td>
                            <td>
                              <RatioBulletGauge
                                ratio={selectedEval.heatRatio}
                                label="Heating"
                                warnMax={2.0}
                              />
                            </td>
                          </tr>
                          {selectedEval.partySensLoad && (
                            <tr>
                              <td>Party ({selectedEval.unit.people}p)</td>
                              <td className="mn-num mn-mono">
                                {formatBtu(selectedEval.partySensLoad)}
                              </td>
                              <td className="mn-num mn-mono">{formatBtu(selectedEval.sensCap)}</td>
                              <td>
                                <RatioBulletGauge
                                  ratio={selectedEval.partySensRatio}
                                  label="Party Sensible"
                                />
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>

                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {selectedEval.latSenConvBtu && (
                          <Chip tone="pea">
                            Lat→Sen Conv: {formatBtu(selectedEval.latSenConvBtu)} Btu/h
                          </Chip>
                        )}
                        {selectedEval.heatStripsKw > 0 && (
                          <Chip tone="caution">
                            <Flame size={11} /> Add {selectedEval.heatStripsKw} kW heat strips
                          </Chip>
                        )}
                        {selectedEval.connectedCapRatio !== null && (
                          <Chip>
                            OU Connected: {(selectedEval.connectedCapRatio * 100).toFixed(0)}% (
                            {selectedEval.childTags.join(" + ")})
                          </Chip>
                        )}
                        {selectedEval.unit.miscSensInjectedBtu ? (
                          <Chip tone="pea">
                            <Sparkles size={11} /> +
                            {formatBtu(selectedEval.unit.miscSensInjectedBtu)} weird load
                          </Chip>
                        ) : null}
                      </div>
                    </div>

                    {/* Auditable Overrides Ledger */}
                    <div className="flex flex-col gap-2 border-b border-line pb-2.5">
                      <div className="flex items-center justify-between">
                        <span className="mn-panel-title">
                          <span className="mn-ov-dot" /> Auditable Overrides (
                          {selectedEval.overrideCount})
                        </span>
                      </div>

                      {selectedEval.overrideCount === 0 ? (
                        <div className="text-ink-2 text-[11px]">
                          All loads and conditions derive cleanly from Project + RHVAC +
                          Catalog/DSB.
                        </div>
                      ) : (
                        <div className="flex flex-col gap-1.5">
                          {Object.values(selectedEval.unit.overrides).map((ov) => {
                            if (!ov) return null;
                            return (
                              <div
                                key={ov.field}
                                className="p-2 border border-line rounded-(--radius) mn-ov-cell flex flex-col gap-1"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="mn-mono font-semibold">
                                    {ov.field}: {ov.value.toLocaleString()}
                                  </span>
                                  <div className="flex items-center gap-1">
                                    {ov.stale && (
                                      <Button
                                        kind="quiet"
                                        label="Verify"
                                        onPress={() =>
                                          wb.verifyOverride(selectedEval.unit.tag, ov.field)
                                        }
                                      />
                                    )}
                                    <Button
                                      kind="quiet"
                                      label="Reset"
                                      icon={<Undo2 size={11} />}
                                      onPress={() =>
                                        wb.clearOverride(selectedEval.unit.tag, ov.field)
                                      }
                                    />
                                  </div>
                                </div>
                                <div className="text-[11px] text-ink-2">{ov.reason}</div>
                                <div className="text-[10px] mn-mono text-ink-mute">
                                  {ov.author} · {ov.updatedAt}{" "}
                                  {ov.stale ? "· STALE (re-import shifted baseline)" : ""}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      <div className="flex flex-col gap-1.5 p-2 border border-line bg-(--page) rounded-(--radius)">
                        <span className="text-[10px] uppercase tracking-wider text-ink-2 font-semibold">
                          Record New Auditable Override
                        </span>
                        <div className="grid grid-cols-[1fr_92px] gap-1.5">
                          <select
                            aria-label="Override field"
                            className="mn-select"
                            value={ovField}
                            onChange={(e) => setOvField(e.target.value as OverrideField)}
                          >
                            {OVERRIDE_FIELDS.map((f) => (
                              <option key={f.field} value={f.field}>
                                {f.label} ({f.unit})
                              </option>
                            ))}
                          </select>
                          <input
                            type="number"
                            placeholder="Value"
                            aria-label="Override numeric value"
                            className="mn-input mn-input-mono"
                            value={ovValue}
                            onChange={(e) => setOvValue(e.target.value)}
                          />
                        </div>
                        <div className="flex gap-1.5">
                          <input
                            type="text"
                            placeholder="Engineering reason (required for audit trail)…"
                            aria-label="Override reason"
                            className="mn-input flex-1"
                            value={ovReason}
                            onChange={(e) => setOvReason(e.target.value)}
                          />
                          <Button kind="framed" label="Apply" onPress={handleAddOverride} />
                        </div>
                      </div>
                    </div>

                    {/* Diagnostics & Three-Truth Airflow Peek */}
                    <div className="flex flex-col gap-1.5">
                      <span className="mn-panel-title">
                        <ShieldAlert size={12} /> Diagnostics &amp; Three-Truth Airflow
                      </span>
                      <div className="grid grid-cols-3 gap-1.5">
                        <div className="mn-field-box">
                          <label>RHVAC Design</label>
                          <span className="mn-mono font-semibold">{selectedEval.rhvacCfm} CFM</span>
                        </div>
                        <div className="mn-field-box">
                          <label>
                            {selectedEval.capSource === "dsb" ? "DSB Fan" : "Catalog Fan"}
                          </label>
                          <span className="mn-mono font-semibold">
                            {selectedEval.equipmentFanCfm ?? "—"} CFM
                          </span>
                        </div>
                        <div className="mn-field-box">
                          <label>Revit Terminals</label>
                          <span className="mn-mono font-semibold">
                            {selectedEval.rooms.length > 0
                              ? `${selectedEval.terminalSupplyCfm} CFM`
                              : "—"}
                          </span>
                        </div>
                      </div>

                      {selectedEval.diagnostics.length === 0 ? (
                        <span className="mn-badge" data-tone="done">
                          All Manual S &amp; binding checks passing
                        </span>
                      ) : (
                        selectedEval.diagnostics.map((d) => (
                          <div
                            key={`${d.code}-${d.label}`}
                            className="p-2 border border-line rounded-(--radius) bg-(--page)"
                            data-damage={d.severity === "alarm" ? "" : undefined}
                          >
                            <div className="font-semibold text-[11.5px]" data-tone={d.severity}>
                              {d.label}
                            </div>
                            <div className="text-[11px] text-ink-2">{d.detail}</div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </aside>
              ) : null
            }
          />
        </div>
      </div>
    </>
  );
}

function FragmentRow({
  ev,
  depth,
  childCount,
  isSelected,
  collapsed,
  roomsOpen,
  rowModels,
  sensDisplayLoad,
  sensDisplayRatio,
  netDisplayRatio,
  hasTempOverride,
  hasLoadOverride,
  onSelect,
  onToggleParent,
  onToggleRooms,
  onSwapModel,
}: {
  ev: EvaluatedUnit;
  depth: number;
  childCount: number;
  isSelected: boolean;
  collapsed: boolean;
  roomsOpen: boolean;
  rowModels: Array<{ model: string }>;
  sensDisplayLoad: number;
  sensDisplayRatio: number | null;
  netDisplayRatio: number | null;
  hasTempOverride: boolean;
  hasLoadOverride: boolean;
  onSelect: () => void;
  onToggleParent: () => void;
  onToggleRooms: () => void;
  onSwapModel: (model: string) => void;
}) {
  return (
    <>
      <tr
        data-selected={isSelected ? "true" : undefined}
        data-parent={ev.isParent ? "true" : undefined}
        data-damage={ev.status === "alarm" ? "" : undefined}
        onClick={onSelect}
      >
        <td>
          <div className="mn-tree-cell">
            {depth > 0 && <span className="mn-tree-branch" aria-hidden="true" />}
            {childCount > 0 ? (
              <button
                type="button"
                aria-label={collapsed ? `Expand ${ev.unit.tag}` : `Collapse ${ev.unit.tag}`}
                className="border-0 bg-transparent p-0 cursor-pointer text-ink-2 inline-flex items-center"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleParent();
                }}
              >
                {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              </button>
            ) : ev.rooms.length > 0 ? (
              <button
                type="button"
                aria-label={`Toggle rooms for ${ev.unit.tag}`}
                className="border-0 bg-transparent p-0 cursor-pointer text-ink-2 inline-flex items-center"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleRooms();
                }}
              >
                {roomsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
            ) : (
              <span className="inline-block w-[12px]" />
            )}
            <span className="mn-mono font-semibold">{ev.unit.tag}</span>
            {childCount > 0 && <span className="mn-badge">{childCount} ch</span>}
            {ev.connectedCapRatio !== null && (
              <span className="mn-badge" data-tone="commit">
                {(ev.connectedCapRatio * 100).toFixed(0)}%
              </span>
            )}
            {ev.overrideCount > 0 && (
              <span className="mn-ov-dot" title={`${ev.overrideCount} explicit override(s)`} />
            )}
          </div>
        </td>
        <td onClick={(e) => e.stopPropagation()}>
          <select
            aria-label={`Model for ${ev.unit.tag}`}
            className="mn-select mn-mono max-w-[126px]"
            value={ev.unit.model}
            onChange={(e) => onSwapModel(e.target.value)}
          >
            {rowModels.map((m) => (
              <option key={m.model} value={m.model}>
                {m.model}
              </option>
            ))}
          </select>
        </td>
        <td className="mn-num mn-mono">{ev.unit.qty}</td>
        <td>
          <span className="inline-flex items-center gap-1.5">
            <span>{ev.areaServed}</span>
            {ev.unit.people > 0 && (
              <span className="mn-badge" data-tone="commit">
                {ev.unit.people}p
              </span>
            )}
          </span>
        </td>
        <td className="mn-num mn-mono">
          {ev.rhvacCfm > 0 ? ev.rhvacCfm : "—"}
          {ev.airflowDeltaManJVsEquip !== null &&
            Math.abs(ev.airflowDeltaManJVsEquip) >= 5 &&
            ev.unit.dsb && (
              <span className="ms-1 text-[10px]" data-tone="caution">
                ({ev.airflowDeltaManJVsEquip > 0 ? "+" : ""}
                {ev.airflowDeltaManJVsEquip})
              </span>
            )}
        </td>
        <td className={`mn-mono ${hasTempOverride ? "mn-ov-cell" : ""}`}>
          {ev.coolIdtDb}/{ev.coolIdtWb}
        </td>
        <td className={`mn-num mn-mono ${hasLoadOverride ? "mn-ov-cell" : ""}`}>
          {formatBtu(sensDisplayLoad)}
        </td>
        <td>
          <RatioBulletGauge ratio={sensDisplayRatio} />
        </td>
        <td>
          <RatioBulletGauge ratio={netDisplayRatio} />
        </td>
        <td>
          <RatioBulletGauge ratio={ev.heatRatio} warnMax={2.0} />
        </td>
        <td className="mn-num mn-mono">
          {ev.heatStripsKw > 0 ? (
            <span className="mn-badge" data-tone="caution">
              {ev.heatStripsKw} kW
            </span>
          ) : (
            <span className="text-ink-mute">—</span>
          )}
        </td>
        <td>
          <div className="flex items-center gap-1">
            {ev.diagnostics.length === 0 ? (
              <span className="mn-mono text-[11px]" data-tone="done">
                OK
              </span>
            ) : (
              ev.diagnostics.slice(0, 2).map((d) => (
                <span key={`${d.code}-${d.label}`} className="mn-badge" data-tone={d.severity}>
                  {d.label}
                </span>
              ))
            )}
          </div>
        </td>
      </tr>
      {roomsOpen &&
        ev.rooms.map((r) => {
          const netBalance =
            r.terminalSupplyCfm +
            r.oaSupplyCfm -
            (r.terminalReturnCfm + r.terminalExhaustCfm + r.transferAirCfm);
          return (
            <tr key={r.id} className="bg-(--recess)/45" onClick={onSelect}>
              <td colSpan={3}>
                <div className="mn-tree-cell pl-6 text-ink-2">
                  <span className="mn-tree-branch" aria-hidden="true" />
                  <span className="mn-mono">{r.revitNumber}</span>
                  <span>{r.revitName}</span>
                </div>
              </td>
              <td className="text-ink-2 mn-mono">{r.areaSf} sf</td>
              <td className="mn-num mn-mono text-ink-2">{r.rhvacCfm}</td>
              <td className="mn-mono text-ink-2" colSpan={2}>
                Term Sup {r.terminalSupplyCfm} / Ret {r.terminalReturnCfm}
              </td>
              <td className="mn-mono text-ink-2" colSpan={2}>
                {(r.sensGain / Math.max(1, r.areaSf)).toFixed(1)} Btu/sf ·{" "}
                {(r.rhvacCfm / Math.max(1, r.areaSf)).toFixed(2)} cfm/sf
              </td>
              <td className="mn-mono" colSpan={3}>
                <span
                  className="mn-badge"
                  data-tone={Math.abs(netBalance) > 15 ? "caution" : "done"}
                >
                  Δ {netBalance > 0 ? "+" : ""}
                  {netBalance} CFM
                </span>
              </td>
            </tr>
          );
        })}
    </>
  );
}
