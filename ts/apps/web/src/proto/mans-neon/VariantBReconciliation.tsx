import { useMemo, useState } from "react";
import { Button, Chip } from "@pe/ui/write";
import { ArrowLeftRight, CheckCircle2, ClipboardPaste, RefreshCw, Scale, Wind } from "lucide-react";
import { formatBtu } from "./calc";
import { WorkbenchTopBar } from "./shared";
import { useMansWorkbench } from "./store";

export function VariantBReconciliation() {
  const wb = useMansWorkbench();
  const [selectedSystemFilter, setSelectedSystemFilter] = useState<string>("ALL");
  const [pasteExpanded, setPasteExpanded] = useState(false);

  const systemTags = useMemo(
    () => Array.from(new Set(wb.fixture.rooms.map((r) => r.revitSystemTag))),
    [wb.fixture.rooms],
  );

  const filteredRooms = useMemo(
    () =>
      selectedSystemFilter === "ALL"
        ? wb.fixture.rooms
        : wb.fixture.rooms.filter(
            (r) =>
              r.revitSystemTag === selectedSystemFilter ||
              r.rhvacSystemTag === selectedSystemFilter,
          ),
    [wb.fixture.rooms, selectedSystemFilter],
  );

  // Four-rule contract audit metrics
  const ruleStats = useMemo(() => {
    const revitUnits = wb.evaluated.filter((e) => !e.isParent && e.unit.kind !== "plant-boiler");
    const rule1Ok = revitUnits.every((e) => e.unit.revitMark === e.unit.tag);
    const rule2Missing = revitUnits.filter((e) => !e.unit.inRhvac).length;
    const rule3Drifted = wb.fixture.rooms.filter(
      (r) => r.revitSystemTag !== r.rhvacSystemTag,
    ).length;
    const dsbCfmDrifts = wb.evaluated.filter(
      (e) =>
        e.airflowDeltaManJVsEquip !== null &&
        Math.abs(e.airflowDeltaManJVsEquip) >= 5 &&
        e.unit.dsb,
    ).length;
    return { rule1Ok, rule2Missing, rule3Drifted, dsbCfmDrifts };
  }, [wb.evaluated, wb.fixture.rooms]);

  const threeTruthTotals = useMemo(() => {
    const rhvacSum = filteredRooms.reduce((s, r) => s + r.rhvacCfm, 0);
    const supplySum = filteredRooms.reduce((s, r) => s + r.terminalSupplyCfm, 0);
    const returnSum = filteredRooms.reduce((s, r) => s + r.terminalReturnCfm, 0);
    const exhaustSum = filteredRooms.reduce((s, r) => s + r.terminalExhaustCfm, 0);
    const oaSum = filteredRooms.reduce((s, r) => s + r.oaSupplyCfm, 0);
    const transferSum = filteredRooms.reduce((s, r) => s + r.transferAirCfm, 0);
    const selectedEval =
      selectedSystemFilter !== "ALL" ? wb.evalByTag.get(selectedSystemFilter) : null;
    const equipFanCfm = selectedEval?.equipmentFanCfm ?? null;
    return { rhvacSum, supplySum, returnSum, exhaustSum, oaSum, transferSum, equipFanCfm };
  }, [filteredRooms, selectedSystemFilter, wb.evalByTag]);

  const parsedSystemCount = wb.parsedRhvac.filter((r) => r.kind === "system").length;
  const parsedRoomCount = wb.parsedRhvac.filter((r) => r.kind === "room").length;

  return (
    <>
      <WorkbenchTopBar subtitle="B · Four-Truth Reconciliation & Airflow Balance Workbench" />
      <div className="mn-body">
        {/* Four-Truth Contract Health Strip */}
        <div className="mn-kpi-grid">
          <div className="mn-kpi">
            <span className="mn-kpi-label">1 · Revit Identity (Marks)</span>
            <span className="mn-kpi-val" data-tone={ruleStats.rule1Ok ? "done" : "alarm"}>
              {wb.evaluated.filter((e) => e.unit.inRevit).length} Marks
            </span>
            <span className="mn-kpi-sub">Rule 1: Revit Mark = Canonical Tag</span>
          </div>
          <div className="mn-kpi">
            <span className="mn-kpi-label">2 · RHVAC Load Preview</span>
            <span className="mn-kpi-val" data-tone={ruleStats.rule2Missing > 0 ? "alarm" : "done"}>
              {parsedSystemCount} sys · {parsedRoomCount} rms
            </span>
            <span className="mn-kpi-sub">
              {ruleStats.rule2Missing > 0
                ? `${ruleStats.rule2Missing} Revit tag missing in RHVAC`
                : "Rule 2: Whole-word tag match clean"}
            </span>
          </div>
          <div className="mn-kpi">
            <span className="mn-kpi-label">3 · DSB / Fan Curve CFM</span>
            <span
              className="mn-kpi-val"
              data-tone={ruleStats.dsbCfmDrifts > 0 ? "caution" : "done"}
            >
              {ruleStats.dsbCfmDrifts > 0 ? `${ruleStats.dsbCfmDrifts} ManJ ≠ DSB` : "Aligned"}
            </span>
            <span className="mn-kpi-sub">Flags &ldquo;Update ManJ Airflows&rdquo; live</span>
          </div>
          <div className="mn-kpi">
            <span className="mn-kpi-label">4 · Placed Air Terminals</span>
            <span
              className="mn-kpi-val"
              data-tone={
                Math.abs(threeTruthTotals.supplySum - threeTruthTotals.rhvacSum) > 35
                  ? "caution"
                  : "done"
              }
            >
              {threeTruthTotals.supplySum.toLocaleString()} /{" "}
              {threeTruthTotals.rhvacSum.toLocaleString()} CFM
            </span>
            <span className="mn-kpi-sub">
              {ruleStats.rule3Drifted > 0
                ? `${ruleStats.rule3Drifted} room zoning drift(s)`
                : "Room→Zone membership synced"}
            </span>
          </div>
        </div>

        <div className="mn-b-grid">
          {/* LEFT PANE: Live RHVAC Load Preview Parser & Knot Diff */}
          <section className="mn-panel">
            <div className="mn-panel-head">
              <h2 className="mn-panel-title">
                <ArrowLeftRight size={13} /> Untying the Knot · RHVAC ↔ Revit ↔ DSB Diff (
                {wb.diffs.length})
              </h2>
              <div className="flex items-center gap-1.5">
                <Button
                  kind="framed"
                  label="Simulate Rev B RHVAC"
                  icon={<RefreshCw size={12} />}
                  onPress={wb.loadRevBRhvac}
                />
                <Button
                  kind={pasteExpanded ? "commit" : "quiet"}
                  label={pasteExpanded ? "Hide Paste Deck" : "Paste RHVAC"}
                  icon={<ClipboardPaste size={12} />}
                  onPress={() => setPasteExpanded((v) => !v)}
                />
              </div>
            </div>

            {pasteExpanded && (
              <div className="p-2.5 border-b border-line bg-(--artifact) flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-ink-2">
                    Live RHVAC Load Preview Parser (TSV clipboard — parses Building / System /
                    Ventilation / Misc. Return / Rooms)
                  </span>
                  <span className="mn-badge" data-tone="pea">
                    {wb.parsedRhvac.length} rows parsed live
                  </span>
                </div>
                <textarea
                  aria-label="RHVAC Load Preview paste input"
                  rows={7}
                  className="mn-textarea"
                  value={wb.rhvacText}
                  onChange={(e) => wb.setRhvacText(e.target.value)}
                />
              </div>
            )}

            <div
              className="mn-table-wrap"
              tabIndex={0}
              role="region"
              aria-label="Four-truth reconciliation diff table"
            >
              <table className="mn-table">
                <thead>
                  <tr>
                    <th>Subject</th>
                    <th>Disagreement</th>
                    <th>Before → After</th>
                    <th>Resolution</th>
                  </tr>
                </thead>
                <tbody>
                  {wb.diffs.length === 0 ? (
                    <tr>
                      <td colSpan={4}>
                        <div className="p-4 text-center text-ink-2 flex items-center justify-center gap-2">
                          <CheckCircle2 size={15} data-tone="done" />
                          <span>
                            Zero disagreements between Revit Identity, RHVAC Load Preview, and DSB
                            Airflows.
                          </span>
                        </div>
                      </td>
                    </tr>
                  ) : (
                    wb.diffs.map((d) => (
                      <tr key={d.id} data-damage={d.severity === "alarm" ? "" : undefined}>
                        <td className="mn-mono font-semibold">{d.subject}</td>
                        <td>
                          <span className="mn-badge" data-tone={d.severity}>
                            {d.field}
                          </span>
                        </td>
                        <td className="mn-mono text-[11px]">
                          <span className="text-ink-2">{d.before}</span> →{" "}
                          <strong>{d.after}</strong>
                        </td>
                        <td>
                          {d.resolvableAction ? (
                            <Button
                              kind="framed"
                              label={d.resolvableAction.label}
                              onPress={() => {
                                const act = d.resolvableAction!;
                                if (
                                  act.kind === "sync-manj-cfm" &&
                                  act.numericValue !== undefined
                                ) {
                                  wb.syncManjCfmToEquip(act.targetTag, act.numericValue);
                                } else if (act.kind === "adopt-revit-zone" && act.roomId) {
                                  wb.adoptRevitZoneForRoom(act.roomId);
                                } else if (act.kind === "verify-override" && act.overrideField) {
                                  wb.verifyOverride(act.targetTag, act.overrideField);
                                } else if (act.kind === "apply-rhvac-loads") {
                                  wb.applyRhvacLoadToUnit(act.targetTag);
                                }
                              }}
                            />
                          ) : (
                            <span className="text-ink-2 text-[11px]">Inspect in Revit</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {/* Parsed RHVAC System Summary Strip */}
            <div className="border-t border-line bg-(--artifact) p-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="text-ink-2">
                Parsed from RHVAC Paste:{" "}
                <strong className="mn-mono text-ink">{parsedSystemCount} systems</strong> ·{" "}
                <strong className="mn-mono text-ink">{parsedRoomCount} rooms</strong>
              </span>
              <span className="mn-mono text-ink-2">
                Tags matched:{" "}
                {wb.parsedRhvac
                  .filter((r) => r.kind === "system")
                  .flatMap((r) => r.extractedTags)
                  .slice(0, 6)
                  .join(", ")}
                {parsedSystemCount > 6 ? "…" : ""}
              </span>
            </div>
          </section>

          {/* RIGHT PANE: Three-Truth Airflow & Room Pressure Balance */}
          <section className="mn-panel">
            <div className="mn-panel-head">
              <h2 className="mn-panel-title">
                <Wind size={13} /> Three-Truth Airflow &amp; Room Pressure Balance
              </h2>
              <div className="flex items-center gap-2">
                <label className="text-[11px] text-ink-2" htmlFor="b-sys-filter">
                  System:
                </label>
                <select
                  id="b-sys-filter"
                  className="mn-select mn-mono"
                  value={selectedSystemFilter}
                  onChange={(e) => setSelectedSystemFilter(e.target.value)}
                >
                  <option value="ALL">All Systems ({wb.fixture.rooms.length} rooms)</option>
                  {systemTags.map((tag) => (
                    <option key={tag} value={tag}>
                      {tag} — {wb.evalByTag.get(tag)?.areaServed ?? ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* System Three-Truth Comparison Banner */}
            <div className="mn-filterbar justify-between">
              <div className="flex flex-wrap items-center gap-2">
                <Chip>RHVAC: {threeTruthTotals.rhvacSum} CFM</Chip>
                {threeTruthTotals.equipFanCfm !== null && (
                  <Chip
                    tone={
                      Math.abs(threeTruthTotals.equipFanCfm - threeTruthTotals.rhvacSum) >= 10
                        ? "caution"
                        : "done"
                    }
                  >
                    Equip Fan: {threeTruthTotals.equipFanCfm} CFM
                  </Chip>
                )}
                <Chip
                  tone={
                    Math.abs(threeTruthTotals.supplySum - threeTruthTotals.rhvacSum) > 25
                      ? "caution"
                      : "done"
                  }
                >
                  Terminals Sup: {threeTruthTotals.supplySum} CFM
                </Chip>
                <Chip>Ret+Exh: {threeTruthTotals.returnSum + threeTruthTotals.exhaustSum} CFM</Chip>
                <Chip tone="pea">OA: +{threeTruthTotals.oaSum} CFM</Chip>
              </div>
              <span className="text-[11px] text-ink-2 flex items-center gap-1">
                <Scale size={12} /> Target: Supply + OA ≈ Return + Exhaust + Transfer
              </span>
            </div>

            <div
              className="mn-table-wrap"
              tabIndex={0}
              role="region"
              aria-label="Room airflow balance table"
            >
              <table className="mn-table">
                <thead>
                  <tr>
                    <th>Room (Revit)</th>
                    <th>Zone</th>
                    <th className="mn-num">ManJ CFM</th>
                    <th className="mn-num">Placed Sup</th>
                    <th className="mn-num">Ret CFM</th>
                    <th className="mn-num">Exh / OA</th>
                    <th className="mn-num">Transfer</th>
                    <th>Pressure Balance</th>
                    <th className="mn-num">cfm/sf · Btu/sf</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRooms.map((room) => {
                    const airIn = room.terminalSupplyCfm + room.oaSupplyCfm;
                    const airOut =
                      room.terminalReturnCfm + room.terminalExhaustCfm + room.transferAirCfm;
                    const netDelta = airIn - airOut;
                    const supVsManj = room.terminalSupplyCfm - room.rhvacCfm;
                    const zoneDrifted = room.revitSystemTag !== room.rhvacSystemTag;
                    const barPct = Math.min(100, Math.abs(netDelta) * 1.5);
                    const pressureTone =
                      netDelta < -25
                        ? "alarm"
                        : Math.abs(netDelta) > 15 || Math.abs(supVsManj) > 20
                          ? "caution"
                          : "done";

                    return (
                      <tr key={room.id} data-damage={netDelta < -30 ? "" : undefined}>
                        <td>
                          <div className="flex flex-col">
                            <span className="font-medium">
                              <span className="mn-mono text-ink-2 me-1">{room.revitNumber}</span>
                              {room.revitName}
                            </span>
                            <span className="text-[10px] mn-mono text-ink-mute">
                              {room.rhvacRoomName}
                            </span>
                          </div>
                        </td>
                        <td>
                          <span
                            className="mn-badge"
                            data-tone={zoneDrifted ? "caution" : undefined}
                          >
                            {room.revitSystemTag}
                            {zoneDrifted ? ` ≠ ${room.rhvacSystemTag}` : ""}
                          </span>
                        </td>
                        <td className="mn-num mn-mono font-semibold">{room.rhvacCfm}</td>
                        <td className="mn-num">
                          <input
                            type="number"
                            aria-label={`Placed supply CFM for ${room.revitName}`}
                            className="mn-input mn-input-mono w-[62px] text-right"
                            value={room.terminalSupplyCfm}
                            onChange={(e) =>
                              wb.updateRoomAirflow(room.id, {
                                terminalSupplyCfm: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                          />
                        </td>
                        <td className="mn-num">
                          <input
                            type="number"
                            aria-label={`Return CFM for ${room.revitName}`}
                            className="mn-input mn-input-mono w-[62px] text-right"
                            value={room.terminalReturnCfm}
                            onChange={(e) =>
                              wb.updateRoomAirflow(room.id, {
                                terminalReturnCfm: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                          />
                        </td>
                        <td className="mn-num mn-mono text-[11px]">
                          <span className="text-ink-2">-{room.terminalExhaustCfm}</span> /{" "}
                          <span data-tone="pea">+{room.oaSupplyCfm}</span>
                        </td>
                        <td className="mn-num">
                          <input
                            type="number"
                            aria-label={`Transfer CFM for ${room.revitName}`}
                            className="mn-input mn-input-mono w-[56px] text-right"
                            value={room.transferAirCfm}
                            onChange={(e) =>
                              wb.updateRoomAirflow(room.id, {
                                transferAirCfm: Number(e.target.value) || 0,
                              })
                            }
                          />
                        </td>
                        <td>
                          <div className="inline-flex items-center gap-2">
                            <div
                              className="mn-pressure-bar"
                              title={`In ${airIn} vs Out ${airOut} (Net ${netDelta > 0 ? "+" : ""}${netDelta} CFM)`}
                            >
                              <div className="mn-pressure-left">
                                {netDelta < 0 && (
                                  <div
                                    style={{
                                      width: `${barPct}%`,
                                      backgroundColor:
                                        netDelta < -25 ? "var(--alarm)" : "var(--caution)",
                                    }}
                                  />
                                )}
                              </div>
                              <div className="mn-pressure-center" />
                              <div className="mn-pressure-right">
                                {netDelta > 0 && (
                                  <div
                                    style={{
                                      width: `${barPct}%`,
                                      backgroundColor:
                                        netDelta > 20 ? "var(--caution)" : "var(--done)",
                                    }}
                                  />
                                )}
                              </div>
                            </div>
                            <span className="mn-mono text-[11px]" data-tone={pressureTone}>
                              {netDelta > 0 ? "+" : ""}
                              {netDelta}
                            </span>
                          </div>
                        </td>
                        <td className="mn-num mn-mono text-[11px] text-ink-2">
                          {(room.rhvacCfm / Math.max(1, room.areaSf)).toFixed(2)} ·{" "}
                          {formatBtu(room.sensGain / Math.max(1, room.areaSf))}
                        </td>
                        <td>
                          <Button
                            kind="quiet"
                            label="Balance"
                            onPress={() => wb.snapRoomTerminalsToRhvac(room.id)}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
