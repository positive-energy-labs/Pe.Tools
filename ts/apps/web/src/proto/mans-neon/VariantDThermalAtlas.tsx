import { useMemo, useState } from "react";
import { Button, Chip, Switcher } from "@pe/ui/write";
import { ArrowDownRight, ArrowUpRight, Compass, GitBranch, Users } from "lucide-react";
import { formatBtu, formatRatio } from "./calc";
import { WorkbenchTopBar, ratioTone } from "./shared";
import { useMansWorkbench } from "./store";

type YAxisMode = "heat" | "net";
type FlowMetric = "btu" | "cfm";

export function VariantDThermalAtlas() {
  const wb = useMansWorkbench();
  const [yAxis, setYAxis] = useState<YAxisMode>("heat");
  const [flowMetric, setFlowMetric] = useState<FlowMetric>("cfm");
  const [showPartyVectors, setShowPartyVectors] = useState(true);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);

  const selectedEval = wb.evalByTag.get(wb.selectedTag) ?? wb.evaluated[0];

  // Plot geometry constants
  const W = 540;
  const H = 370;
  const pad = { top: 24, right: 24, bottom: 40, left: 48 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  const xMin = 0.5;
  const xMax = 2.4;
  const yMin = 0.4;
  const yMax = 2.4;

  const sx = (v: number) =>
    pad.left + ((Math.max(xMin, Math.min(xMax, v)) - xMin) / (xMax - xMin)) * innerW;
  const sy = (v: number) =>
    pad.top + (1 - (Math.max(yMin, Math.min(yMax, v)) - yMin) / (yMax - yMin)) * innerH;

  // Plottable terminal units (those with sensible ratio)
  const plotUnits = useMemo(
    () =>
      wb.evaluated.filter(
        (e) =>
          !e.isParent &&
          e.sensRatio !== null &&
          (yAxis === "heat" ? e.heatRatio !== null : e.netRatio !== null),
      ),
    [wb.evaluated, yAxis],
  );

  // Model size stepping for selected unit
  const sameKindModels = useMemo(() => {
    if (!selectedEval) return [];
    return wb.fixture.catalog
      .filter((m) => m.kind === selectedEval.unit.kind)
      .sort((a, b) => a.nominalBtu - b.nominalBtu);
  }, [wb.fixture.catalog, selectedEval]);

  const currentModelIdx = sameKindModels.findIndex((m) => m.model === selectedEval?.unit.model);

  const stepModel = (dir: -1 | 1) => {
    if (!selectedEval || currentModelIdx === -1) return;
    const next = sameKindModels[currentModelIdx + dir];
    if (next) wb.updateUnitModel(selectedEval.unit.tag, next.model);
  };

  // Topology Sankey / Flow Atlas slice:
  // Show Plants / OUs -> Focused Terminal Units (units with rooms or selected unit) -> Served Rooms
  const topology = useMemo(() => {
    const parents = wb.evaluated
      .filter((e) => e.isParent || e.unit.kind === "plant-boiler")
      .slice(0, 6);
    // Prioritize units that actually have rooms attached + currently selected unit
    const leafCandidates = wb.evaluated.filter(
      (e) => !e.isParent && e.unit.kind !== "plant-boiler",
    );
    const withRooms = leafCandidates.filter(
      (e) => e.rooms.length > 0 || e.unit.tag === wb.selectedTag,
    );
    const unitsShown = (withRooms.length > 0 ? withRooms : leafCandidates).slice(0, 8);
    const shownUnitTags = new Set(unitsShown.map((u) => u.unit.tag));
    const roomsShown = wb.fixture.rooms
      .filter((r) => shownUnitTags.has(r.revitSystemTag))
      .slice(0, 10);
    return { parents, unitsShown, roomsShown };
  }, [wb.evaluated, wb.fixture.rooms, wb.selectedTag]);

  const activeRoom =
    wb.fixture.rooms.find((r) => r.id === activeRoomId) ??
    topology.roomsShown.find((r) => r.revitSystemTag === wb.selectedTag) ??
    topology.roomsShown[0] ??
    null;

  const targetZoneChoices = useMemo(
    () =>
      wb.evaluated.filter(
        (e) => !e.isParent && e.unit.kind !== "plant-boiler" && e.unit.kind !== "unit-heater",
      ),
    [wb.evaluated],
  );

  // Topology SVG layout coordinates
  const TW = 580;
  const TH = 370;
  const colX = { parent: 16, unit: 210, room: 405 };
  const nodeW = { parent: 136, unit: 136, room: 160 };

  const layoutColumn = <T,>(items: T[], topPad = 26, bottomPad = 14) => {
    const count = Math.max(1, items.length);
    const avail = TH - topPad - bottomPad;
    const gap = 8;
    const h = Math.max(22, Math.min(44, (avail - gap * (count - 1)) / count));
    const totalH = count * h + (count - 1) * gap;
    const startY = topPad + Math.max(0, (avail - totalH) / 2);
    return items.map((item, idx) => ({
      item,
      y: startY + idx * (h + gap),
      h,
      cy: startY + idx * (h + gap) + h / 2,
    }));
  };

  const parentNodes = layoutColumn(topology.parents);
  const unitNodes = layoutColumn(topology.unitsShown);
  const roomNodes = layoutColumn(topology.roomsShown);

  const parentPos = new Map(parentNodes.map((n) => [n.item.unit.tag, n]));
  const unitPos = new Map(unitNodes.map((n) => [n.item.unit.tag, n]));

  return (
    <>
      <WorkbenchTopBar subtitle="D · Thermal Sizing Envelope & Live Re-Zoning Topology Atlas" />
      <div className="mn-body">
        <div className="mn-d-grid">
          {/* LEFT: 2D Manual S Sizing Envelope Scatter Plot */}
          <section className="mn-panel">
            <div className="mn-panel-head">
              <h2 className="mn-panel-title">
                <Compass size={13} /> Manual S Sizing Envelope (Sensible vs.{" "}
                {yAxis === "heat" ? "Heating" : "Net"} Ratio)
              </h2>
              <div className="flex items-center gap-2">
                <Switcher<YAxisMode>
                  label="Y Axis Metric"
                  value={yAxis}
                  onChange={setYAxis}
                  options={[
                    { value: "heat", label: "Y: Heat Ratio" },
                    { value: "net", label: "Y: Net Ratio" },
                  ]}
                />
                <Button
                  kind={showPartyVectors ? "commit" : "quiet"}
                  pressed={showPartyVectors}
                  icon={<Users size={12} />}
                  label="Party Vectors"
                  onPress={() => setShowPartyVectors((v) => !v)}
                />
              </div>
            </div>

            <div className="flex-1 min-h-0 p-2 bg-(--page)">
              <svg
                className="mn-svg-canvas"
                viewBox={`0 0 ${W} ${H}`}
                role="img"
                aria-label="Manual S sizing envelope scatter plot"
              >
                <defs>
                  <pattern
                    id="mn-hatch"
                    width="6"
                    height="6"
                    patternUnits="userSpaceOnUse"
                    patternTransform="rotate(45)"
                  >
                    <line
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="6"
                      stroke="var(--done)"
                      strokeOpacity="0.24"
                      strokeWidth="1.2"
                    />
                  </pattern>
                  <marker
                    id="mn-party-arrow"
                    viewBox="0 0 8 8"
                    refX="7"
                    refY="4"
                    markerWidth="5"
                    markerHeight="5"
                    orient="auto"
                  >
                    <path d="M0,1 L7,4 L0,7 Z" fill="var(--commit)" />
                  </marker>
                </defs>

                {/* Danger Under-sized Zone (< 0.95) */}
                <rect
                  x={pad.left}
                  y={pad.top}
                  width={sx(0.95) - pad.left}
                  height={innerH}
                  fill="var(--alarm)"
                  fillOpacity="0.06"
                />
                <rect
                  x={pad.left}
                  y={sy(0.95)}
                  width={innerW}
                  height={pad.top + innerH - sy(0.95)}
                  fill="var(--alarm)"
                  fillOpacity="0.06"
                />

                {/* Manual S Target Box (0.95 - 1.25 both axes) */}
                <rect
                  x={sx(0.95)}
                  y={sy(1.25)}
                  width={sx(1.25) - sx(0.95)}
                  height={sy(0.95) - sy(1.25)}
                  fill="url(#mn-hatch)"
                  stroke="var(--done)"
                  strokeWidth="1.2"
                />
                <text
                  x={sx(0.96)}
                  y={sy(0.98)}
                  textAnchor="start"
                  fontSize="8.5"
                  fill="var(--done)"
                  fontWeight="600"
                >
                  TARGET 0.95–1.25×
                </text>

                {/* Gridlines */}
                {[0.75, 0.95, 1.25, 1.5, 2.0].map((tick) => (
                  <g key={`gx-${tick}`}>
                    <line
                      x1={sx(tick)}
                      y1={pad.top}
                      x2={sx(tick)}
                      y2={pad.top + innerH}
                      stroke="var(--line)"
                      strokeDasharray={tick === 0.95 || tick === 1.25 ? "none" : "3 3"}
                    />
                    <text
                      x={sx(tick)}
                      y={pad.top + innerH + 14}
                      textAnchor="middle"
                      fontSize="10"
                      fill="var(--ink-2)"
                      className="mn-mono"
                    >
                      {tick.toFixed(2)}×
                    </text>
                  </g>
                ))}
                {[0.5, 0.95, 1.25, 1.5, 2.0].map((tick) => (
                  <g key={`gy-${tick}`}>
                    <line
                      x1={pad.left}
                      y1={sy(tick)}
                      x2={pad.left + innerW}
                      y2={sy(tick)}
                      stroke="var(--line)"
                      strokeDasharray={tick === 0.95 || tick === 1.25 ? "none" : "3 3"}
                    />
                    <text
                      x={pad.left - 6}
                      y={sy(tick) + 3}
                      textAnchor="end"
                      fontSize="10"
                      fill="var(--ink-2)"
                      className="mn-mono"
                    >
                      {tick.toFixed(2)}×
                    </text>
                  </g>
                ))}

                {/* Axes Frame */}
                <rect
                  x={pad.left}
                  y={pad.top}
                  width={innerW}
                  height={innerH}
                  fill="none"
                  stroke="var(--line-2)"
                />
                <text
                  x={pad.left + innerW / 2}
                  y={H - 8}
                  textAnchor="middle"
                  fontSize="10.5"
                  fill="var(--ink-2)"
                  fontWeight="600"
                >
                  Sensible Cooling Capacity / Load Ratio →
                </text>
                <text
                  x={13}
                  y={pad.top + innerH / 2}
                  textAnchor="middle"
                  fontSize="10.5"
                  fill="var(--ink-2)"
                  fontWeight="600"
                  transform={`rotate(-90 13 ${pad.top + innerH / 2})`}
                >
                  {yAxis === "heat" ? "Heating Ratio →" : "Net Cooling Ratio →"}
                </text>

                {/* Party Load Displacement Vectors */}
                {showPartyVectors &&
                  plotUnits.map((ev) => {
                    if (!ev.partySensRatio || !ev.sensRatio) return null;
                    const yVal = yAxis === "heat" ? ev.heatRatio! : ev.netRatio!;
                    const yParty =
                      yAxis === "heat" ? ev.heatRatio! : (ev.partyNetRatio ?? ev.netRatio!);
                    return (
                      <line
                        key={`pv-${ev.unit.tag}`}
                        x1={sx(ev.sensRatio)}
                        y1={sy(yVal)}
                        x2={sx(ev.partySensRatio)}
                        y2={sy(yParty)}
                        stroke="var(--commit)"
                        strokeWidth="1.4"
                        strokeDasharray="3 2"
                        markerEnd="url(#mn-party-arrow)"
                      />
                    );
                  })}

                {/* Unit Bubbles */}
                {plotUnits.map((ev) => {
                  const xVal = ev.sensRatio!;
                  const yVal = yAxis === "heat" ? ev.heatRatio! : ev.netRatio!;
                  const cx = sx(xVal);
                  const cy = sy(yVal);
                  const r = Math.max(5.5, Math.min(15, 4 + Math.sqrt(ev.netLoad / 260)));
                  const isSel = ev.unit.tag === selectedEval?.unit.tag;
                  const tone =
                    ev.status === "alarm"
                      ? "var(--alarm)"
                      : ev.overrideCount > 0
                        ? "var(--caution)"
                        : ratioTone(xVal) === "done"
                          ? "var(--done)"
                          : "var(--ink-2)";

                  return (
                    <g
                      key={ev.unit.tag}
                      style={{ cursor: "pointer" }}
                      onClick={() => wb.setSelectedTag(ev.unit.tag)}
                    >
                      {isSel && (
                        <circle
                          cx={cx}
                          cy={cy}
                          r={r + 5}
                          fill="none"
                          stroke="var(--ink)"
                          strokeWidth="1.6"
                        />
                      )}
                      <circle
                        cx={cx}
                        cy={cy}
                        r={r}
                        fill={tone}
                        fillOpacity={isSel ? 0.32 : 0.18}
                        stroke={tone}
                        strokeWidth={isSel ? 2 : 1.4}
                        strokeDasharray={ev.overrideCount > 0 ? "3 2" : undefined}
                      />
                      <text
                        x={cx}
                        y={cy - r - 3}
                        textAnchor="middle"
                        fontSize={isSel ? "10" : "8.5"}
                        fontWeight={isSel ? "700" : "500"}
                        fill={isSel ? "var(--ink)" : "var(--ink-2)"}
                        className="mn-mono"
                      >
                        {ev.unit.tag}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          </section>

          {/* RIGHT: Live Coupled Plant → Unit → Room Flow Topology & Re-Zoning */}
          <section className="mn-panel">
            <div className="mn-panel-head">
              <h2 className="mn-panel-title">
                <GitBranch size={13} /> Coupled Plant → System → Room Flow Topology
              </h2>
              <div className="flex items-center gap-2">
                <Switcher<FlowMetric>
                  label="Ribbon Width Metric"
                  value={flowMetric}
                  onChange={setFlowMetric}
                  options={[
                    { value: "cfm", label: "Flow: CFM" },
                    { value: "btu", label: "Load: Btu/h" },
                  ]}
                />
              </div>
            </div>

            <div className="flex-1 min-h-0 p-2 bg-(--page)">
              <svg
                className="mn-svg-canvas"
                viewBox={`0 0 ${TW} ${TH}`}
                role="img"
                aria-label="Plant to system to room airflow and thermal topology"
              >
                {/* Column Headers */}
                <text x={colX.parent} y={14} fontSize="9.5" fontWeight="600" fill="var(--ink-2)">
                  1 · PLANT / OUTDOOR UNIT
                </text>
                <text x={colX.unit} y={14} fontSize="9.5" fontWeight="600" fill="var(--ink-2)">
                  2 · TERMINAL / INDOOR UNIT
                </text>
                <text x={colX.room} y={14} fontSize="9.5" fontWeight="600" fill="var(--ink-2)">
                  3 · REVIT SPACE (CLICK TO RE-ZONE)
                </text>

                {/* Wires: Parent → Unit */}
                {unitNodes.map((un) => {
                  const pTag = un.item.unit.parentTag;
                  if (!pTag) return null;
                  const pn = parentPos.get(pTag);
                  if (!pn) return null;
                  const active =
                    un.item.unit.tag === selectedEval?.unit.tag || pTag === selectedEval?.unit.tag;
                  const x1 = colX.parent + nodeW.parent;
                  const x2 = colX.unit;
                  const mx = (x1 + x2) / 2;
                  const thickness =
                    flowMetric === "cfm"
                      ? Math.max(1.5, Math.min(8, un.item.rhvacCfm / 180))
                      : Math.max(1.5, Math.min(8, un.item.netLoad / 5500));

                  return (
                    <path
                      key={`pw-${pTag}-${un.item.unit.tag}`}
                      d={`M${x1},${pn.cy} C${mx},${pn.cy} ${mx},${un.cy} ${x2},${un.cy}`}
                      fill="none"
                      stroke={active ? "var(--commit)" : "var(--line-2)"}
                      strokeOpacity={active ? 0.85 : 0.45}
                      strokeWidth={thickness}
                    />
                  );
                })}

                {/* Wires: Unit → Room */}
                {roomNodes.map((rn) => {
                  const un = unitPos.get(rn.item.revitSystemTag);
                  if (!un) return null;
                  const isRoomActive =
                    activeRoom?.id === rn.item.id ||
                    rn.item.revitSystemTag === selectedEval?.unit.tag;
                  const drifted = rn.item.revitSystemTag !== rn.item.rhvacSystemTag;
                  const x1 = colX.unit + nodeW.unit;
                  const x2 = colX.room;
                  const mx = (x1 + x2) / 2;
                  const thickness =
                    flowMetric === "cfm"
                      ? Math.max(1.5, Math.min(7, rn.item.rhvacCfm / 120))
                      : Math.max(1.5, Math.min(7, rn.item.netGain / 3500));

                  return (
                    <path
                      key={`rw-${rn.item.id}`}
                      d={`M${x1},${un.cy} C${mx},${un.cy} ${mx},${rn.cy} ${x2},${rn.cy}`}
                      fill="none"
                      stroke={
                        drifted ? "var(--caution)" : isRoomActive ? "var(--pea)" : "var(--line-2)"
                      }
                      strokeOpacity={isRoomActive || drifted ? 0.85 : 0.45}
                      strokeDasharray={drifted ? "5 3" : undefined}
                      strokeWidth={thickness}
                    />
                  );
                })}

                {/* Parent Nodes */}
                {parentNodes.map(({ item: ev, y, h }) => {
                  const isSel = ev.unit.tag === selectedEval?.unit.tag;
                  const stroke =
                    ev.status === "alarm" ? "var(--alarm)" : isSel ? "var(--ink)" : "var(--line-2)";
                  return (
                    <g
                      key={ev.unit.tag}
                      style={{ cursor: "pointer" }}
                      onClick={() => wb.setSelectedTag(ev.unit.tag)}
                    >
                      <rect
                        x={colX.parent}
                        y={y}
                        width={nodeW.parent}
                        height={h}
                        rx={2}
                        fill={isSel ? "var(--select)" : "var(--artifact)"}
                        stroke={stroke}
                        strokeWidth={isSel || ev.status === "alarm" ? 1.6 : 1}
                      />
                      <text
                        x={colX.parent + 6}
                        y={y + 13}
                        fontSize="10.5"
                        fontWeight="700"
                        fill="var(--ink)"
                        className="mn-mono"
                      >
                        {ev.unit.tag}
                      </text>
                      <text
                        x={colX.parent + 6}
                        y={y + h - 5}
                        fontSize="9"
                        fill="var(--ink-2)"
                        className="mn-mono"
                      >
                        {ev.unit.model} ×{ev.unit.qty}
                      </text>
                    </g>
                  );
                })}

                {/* Unit Nodes */}
                {unitNodes.map(({ item: ev, y, h }) => {
                  const isSel = ev.unit.tag === selectedEval?.unit.tag;
                  const stroke =
                    ev.status === "alarm"
                      ? "var(--alarm)"
                      : ev.overrideCount > 0
                        ? "var(--caution)"
                        : isSel
                          ? "var(--ink)"
                          : "var(--line-2)";
                  return (
                    <g
                      key={ev.unit.tag}
                      style={{ cursor: "pointer" }}
                      onClick={() => wb.setSelectedTag(ev.unit.tag)}
                    >
                      <rect
                        x={colX.unit}
                        y={y}
                        width={nodeW.unit}
                        height={h}
                        rx={2}
                        fill={isSel ? "var(--select)" : "var(--page)"}
                        stroke={stroke}
                        strokeWidth={isSel || ev.status === "alarm" ? 1.6 : 1}
                      />
                      <text
                        x={colX.unit + 6}
                        y={y + 13}
                        fontSize="10.5"
                        fontWeight="700"
                        fill="var(--ink)"
                        className="mn-mono"
                      >
                        {ev.unit.tag}
                      </text>
                      <text
                        x={colX.unit + nodeW.unit - 6}
                        y={y + 13}
                        textAnchor="end"
                        fontSize="9.5"
                        fill="var(--ink-2)"
                        className="mn-mono"
                      >
                        {formatRatio(ev.sensRatio)}
                      </text>
                      <text
                        x={colX.unit + 6}
                        y={y + h - 5}
                        fontSize="9"
                        fill="var(--ink-2)"
                        className="mn-mono"
                      >
                        {ev.rhvacCfm} cfm · {formatBtu(ev.netLoad)}
                      </text>
                    </g>
                  );
                })}

                {/* Room Nodes */}
                {roomNodes.map(({ item: rm, y, h }) => {
                  const isActive = activeRoom?.id === rm.id;
                  const drifted = rm.revitSystemTag !== rm.rhvacSystemTag;
                  const bal =
                    rm.terminalSupplyCfm +
                    rm.oaSupplyCfm -
                    (rm.terminalReturnCfm + rm.terminalExhaustCfm + rm.transferAirCfm);
                  const stroke = drifted
                    ? "var(--caution)"
                    : Math.abs(bal) > 25
                      ? "var(--alarm)"
                      : isActive
                        ? "var(--ink)"
                        : "var(--line-2)";
                  return (
                    <g
                      key={rm.id}
                      style={{ cursor: "pointer" }}
                      onClick={() => {
                        setActiveRoomId(rm.id);
                        wb.setSelectedTag(rm.revitSystemTag);
                      }}
                    >
                      <rect
                        x={colX.room}
                        y={y}
                        width={nodeW.room}
                        height={h}
                        rx={2}
                        fill={isActive ? "var(--select)" : "var(--artifact)"}
                        stroke={stroke}
                        strokeWidth={isActive ? 1.6 : 1}
                      />
                      <text
                        x={colX.room + 6}
                        y={y + 12}
                        fontSize="9.5"
                        fontWeight="600"
                        fill="var(--ink)"
                      >
                        {rm.revitNumber} {rm.revitName.slice(0, 17)}
                      </text>
                      <text
                        x={colX.room + 6}
                        y={y + h - 4}
                        fontSize="8.5"
                        fill="var(--ink-2)"
                        className="mn-mono"
                      >
                        {rm.rhvacCfm} cfm · Δ{bal > 0 ? "+" : ""}
                        {bal} {drifted ? "· DRIFT" : ""}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          </section>

          {/* BOTTOM DOCK: Interactive Model Stepper + Direct Room Re-Zoning Bar */}
          <footer className="mn-d-telemetry">
            {selectedEval && (
              <div className="flex flex-wrap items-center gap-2.5">
                <div>
                  <span className="text-[10px] uppercase tracking-wider text-ink-2 block">
                    Selected Subject
                  </span>
                  <strong className="mn-mono text-[13px]">
                    {selectedEval.unit.tag} · {selectedEval.areaServed}
                  </strong>
                </div>
                <Chip>{selectedEval.unit.model}</Chip>
                <Chip tone={ratioTone(selectedEval.sensRatio)}>
                  Sens {formatRatio(selectedEval.sensRatio)}
                </Chip>
                <Chip tone={ratioTone(selectedEval.netRatio)}>
                  Net {formatRatio(selectedEval.netRatio)}
                </Chip>
                <Chip tone={ratioTone(selectedEval.heatRatio, 0.95, 2.0)}>
                  Heat {formatRatio(selectedEval.heatRatio)}
                </Chip>
                <div className="flex items-center gap-1">
                  <Button
                    kind="framed"
                    label="Size Down"
                    icon={<ArrowDownRight size={13} />}
                    refusal={currentModelIdx <= 0 ? "Already smallest compatible model" : null}
                    onPress={() => stepModel(-1)}
                  />
                  <Button
                    kind="framed"
                    label="Size Up"
                    icon={<ArrowUpRight size={13} />}
                    refusal={
                      currentModelIdx === -1 || currentModelIdx >= sameKindModels.length - 1
                        ? "Already largest compatible model"
                        : null
                    }
                    onPress={() => stepModel(1)}
                  />
                </div>
              </div>
            )}

            {activeRoom && (
              <div className="ms-auto flex flex-wrap items-center gap-2 border-s border-line-2 ps-3">
                <div>
                  <span className="text-[10px] uppercase tracking-wider text-ink-2 block">
                    Live Room Re-Zoning (Recalculates Both Systems)
                  </span>
                  <span className="mn-mono font-semibold text-[12px]">
                    {activeRoom.revitNumber} {activeRoom.revitName} (
                    {formatBtu(activeRoom.sensGain)} Btu/h · {activeRoom.rhvacCfm} CFM)
                  </span>
                </div>
                <label className="text-[11px] text-ink-2" htmlFor="d-rezone-select">
                  Assign to:
                </label>
                <select
                  id="d-rezone-select"
                  className="mn-select mn-mono"
                  value={activeRoom.revitSystemTag}
                  onChange={(e) => {
                    const nextTag = e.target.value;
                    wb.rezoneRoom(activeRoom.id, nextTag);
                    wb.setSelectedTag(nextTag);
                  }}
                >
                  {targetZoneChoices.map((u) => (
                    <option key={u.unit.tag} value={u.unit.tag}>
                      {u.unit.tag} — {u.areaServed}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </footer>
        </div>
      </div>
    </>
  );
}
