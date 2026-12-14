import { useMemo, useState } from "react";
import { Button, Chip, ValueDiff } from "@pe/ui/write";
import {
  CheckCircle2,
  ClipboardCheck,
  Factory,
  FileSpreadsheet,
  Flame,
  Gauge,
  RefreshCw,
  Sliders,
  Sparkles,
  Wind,
} from "lucide-react";
import {
  IRC_AREA_BANDS,
  IRC_BEDROOM_BANDS,
  IRC_TABLE_CFM,
  calcAshrae622Cfm,
  calcAvCloset,
  calcBlowerDoorCfm50,
  calcMiscReturnLatentCredit,
  calcSaunaLoad,
  evaluateAshrae621Row,
  formatBtu,
  formatRatio,
  lookupIrcVentCfm,
} from "./calc";
import { RatioBulletGauge, WorkbenchTopBar } from "./shared";
import { useMansWorkbench } from "./store";
import type { VentStrategy } from "./types";

type StageId = "conditions" | "import" | "plant" | "ventilation" | "bod";

const VENT_STRATEGIES: VentStrategy[] = [
  "Continuous, Balanced",
  "Continuous, Positive",
  "Continuous, Negative",
  "Intermittent, Balanced",
  "Intermittent, Positive",
  "Intermittent, Negative",
];

export function VariantCEngineeringFlow() {
  const wb = useMansWorkbench();
  const [stage, setStage] = useState<StageId>("ventilation");
  const [deselectedWriteIds, setDeselectedWriteIds] = useState<Record<string, boolean>>({});
  const [copiedBodScope, setCopiedBodScope] = useState<string | null>(null);

  const { conditions, scopes, sauna, avCloset, ashrae621, plantScenarios } = wb.fixture;
  const primaryScope = scopes[0]!;
  const irc = lookupIrcVentCfm(
    primaryScope.areaSf,
    primaryScope.bedrooms,
    primaryScope.ventStrategy,
  );
  const ash622Cfm = calcAshrae622Cfm(primaryScope.areaSf, primaryScope.bedrooms);
  const ventCompliant = primaryScope.ervSupplyCfm >= Math.max(irc.requiredCfm, ash622Cfm);

  const saunaRes = calcSaunaLoad(sauna);
  const avRes = calcAvCloset(avCloset);

  const totalVentLatGain = useMemo(
    () => wb.fixture.units.reduce((s, u) => s + u.rhvacVentLatGain, 0),
    [wb.fixture.units],
  );
  const totalMiscLatCredit = calcMiscReturnLatentCredit(totalVentLatGain);

  const leafUnits = useMemo(
    () =>
      wb.evaluated.filter(
        (e) => !e.isParent && e.unit.kind !== "wine" && e.unit.kind !== "unit-heater",
      ),
    [wb.evaluated],
  );
  const totalCoolingBtu = leafUnits.reduce((s, e) => s + e.netLoad, 0);
  const totalHeatingBtu = leafUnits.reduce((s, e) => s + e.heatLoad, 0);

  const selectedSyncRows = wb.syncPlan.filter((r) => !deselectedWriteIds[r.id]);

  const stages: Array<{
    id: StageId;
    num: string;
    label: string;
    badge: string;
    tone?: "alarm" | "caution" | "done";
  }> = [
    {
      id: "conditions",
      num: "1",
      label: "Conditions & Scopes",
      badge: `${conditions.climateZone} · ${scopes.length} scopes`,
      tone: "done",
    },
    {
      id: "import",
      num: "2",
      label: "RHVAC Import & Diff",
      badge: `${wb.diffs.length} diffs`,
      tone: wb.diffs.some((d) => d.severity === "alarm")
        ? "alarm"
        : wb.diffs.length > 0
          ? "caution"
          : "done",
    },
    {
      id: "plant",
      num: "3",
      label: "Plant & What-If Scenarios",
      badge: `${plantScenarios.length} options`,
      tone: wb.evaluated.some((e) => e.isParent && e.status === "alarm") ? "alarm" : "done",
    },
    {
      id: "ventilation",
      num: "4",
      label: "Ventilation & Weird Loads",
      badge: ventCompliant ? "IRC/62.2 PASS" : "VENT SHORT",
      tone: ventCompliant ? "done" : "alarm",
    },
    {
      id: "bod",
      num: "5",
      label: "BoD & Revit Sync",
      badge: `${selectedSyncRows.length} writes`,
      tone: wb.lastCommitReceipt ? "done" : "caution",
    },
  ];

  const handleCopyBod = (scopeName: string, text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedBodScope(scopeName);
    setTimeout(() => setCopiedBodScope((prev) => (prev === scopeName ? null : prev)), 1800);
  };

  return (
    <>
      <WorkbenchTopBar subtitle="C · Staged Project Engineering Flow (Conditions → Plant → Ventilation → BoD)" />
      <div className="mn-body">
        {/* Stage Address Rail */}
        <nav className="mn-stage-rail" aria-label="Engineering workflow stages">
          {stages.map((st) => (
            <button
              key={st.id}
              type="button"
              role="tab"
              aria-selected={stage === st.id}
              className="mn-stage-tab"
              onClick={() => setStage(st.id)}
            >
              <span className="mn-mono text-ink-2">{st.num}</span>
              <span>{st.label}</span>
              <span className="mn-badge" data-tone={st.tone}>
                {st.badge}
              </span>
            </button>
          ))}
        </nav>

        <div className="mn-c-layout">
          {/* MAIN STAGE BINDER */}
          <section className="mn-panel">
            {stage === "conditions" && (
              <>
                <div className="mn-panel-head">
                  <h2 className="mn-panel-title">
                    <Sliders size={13} /> 1 · Project Design Conditions, Firm Constants &amp; Scopes
                  </h2>
                  <span className="text-[11px] text-ink-2">
                    Single source of truth — propagates to all ratios, BoD &amp; Revit
                  </span>
                </div>
                <div className="mn-scroll p-3 flex flex-col gap-4">
                  <div>
                    <div className="mn-panel-title mb-2">
                      Outdoor &amp; Indoor Design Temperatures
                    </div>
                    <div className="mn-form-grid">
                      <div className="mn-field-box">
                        <label htmlFor="c-station">Weather Station</label>
                        <input
                          id="c-station"
                          className="mn-input"
                          value={conditions.station}
                          onChange={(e) => wb.updateConditions({ station: e.target.value })}
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="c-cz">Climate Zone</label>
                        <input
                          id="c-cz"
                          className="mn-input mn-input-mono"
                          value={conditions.climateZone}
                          onChange={(e) => wb.updateConditions({ climateZone: e.target.value })}
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="c-cool-odt">Cool ODT DB (°F)</label>
                        <input
                          id="c-cool-odt"
                          type="number"
                          step="0.1"
                          className="mn-input mn-input-mono"
                          value={conditions.coolOdtDb}
                          onChange={(e) =>
                            wb.updateConditions({ coolOdtDb: Number(e.target.value) || 0 })
                          }
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="c-heat-odt">Heat ODT DB (°F)</label>
                        <input
                          id="c-heat-odt"
                          type="number"
                          step="0.1"
                          className="mn-input mn-input-mono"
                          value={conditions.heatOdtDb}
                          onChange={(e) =>
                            wb.updateConditions({ heatOdtDb: Number(e.target.value) || 0 })
                          }
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="c-idt-db">Cool IDT DB (°F)</label>
                        <input
                          id="c-idt-db"
                          type="number"
                          step="0.1"
                          className="mn-input mn-input-mono"
                          value={conditions.coolIdtDb}
                          onChange={(e) =>
                            wb.updateConditions({ coolIdtDb: Number(e.target.value) || 0 })
                          }
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="c-idt-wb">Cool IDT WB (°F)</label>
                        <input
                          id="c-idt-wb"
                          type="number"
                          step="0.1"
                          className="mn-input mn-input-mono"
                          value={conditions.coolIdtWb}
                          onChange={(e) =>
                            wb.updateConditions({ coolIdtWb: Number(e.target.value) || 0 })
                          }
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="c-heat-idt">Heat IDT (°F)</label>
                        <input
                          id="c-heat-idt"
                          type="number"
                          step="0.1"
                          className="mn-input mn-input-mono"
                          value={conditions.heatIdt}
                          onChange={(e) =>
                            wb.updateConditions({ heatIdt: Number(e.target.value) || 0 })
                          }
                        />
                      </div>
                    </div>
                  </div>

                  <div>
                    <div className="mn-panel-title mb-2">
                      Firm Engineering Constants (One Global Record)
                    </div>
                    <div className="mn-form-grid">
                      <div className="mn-field-box">
                        <label htmlFor="k-psens">Party Sensible (Btu/h/p)</label>
                        <input
                          id="k-psens"
                          type="number"
                          className="mn-input mn-input-mono"
                          value={conditions.constants.partySensPerPerson}
                          onChange={(e) =>
                            wb.updateConstants({
                              partySensPerPerson: Number(e.target.value) || 250,
                            })
                          }
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="k-pnet">Party Net (Btu/h/p)</label>
                        <input
                          id="k-pnet"
                          type="number"
                          className="mn-input mn-input-mono"
                          value={conditions.constants.partyNetPerPerson}
                          onChange={(e) =>
                            wb.updateConstants({ partyNetPerPerson: Number(e.target.value) || 500 })
                          }
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="k-strip">Heat Strip Threshold (Btu/h)</label>
                        <input
                          id="k-strip"
                          type="number"
                          className="mn-input mn-input-mono"
                          value={conditions.constants.stripThresholdBtu}
                          onChange={(e) =>
                            wb.updateConstants({
                              stripThresholdBtu: Number(e.target.value) || 1000,
                            })
                          }
                        />
                      </div>
                      <div className="mn-field-box">
                        <label htmlFor="k-kw">Btu/h per kW</label>
                        <input
                          id="k-kw"
                          type="number"
                          className="mn-input mn-input-mono"
                          value={conditions.constants.btuPerKw}
                          onChange={(e) =>
                            wb.updateConstants({ btuPerKw: Number(e.target.value) || 3412 })
                          }
                        />
                      </div>
                    </div>
                  </div>

                  <div>
                    <div className="mn-panel-title mb-2">
                      Building Scopes (PE Scope) &amp; Blower Door Tightness
                    </div>
                    <table className="mn-table">
                      <thead>
                        <tr>
                          <th>Scope Name</th>
                          <th className="mn-num">Floor Area (sf)</th>
                          <th className="mn-num">Volume (cf)</th>
                          <th className="mn-num">Bedrooms</th>
                          <th className="mn-num">ACH50</th>
                          <th className="mn-num">Max CFM50</th>
                          <th>Ventilation Strategy</th>
                        </tr>
                      </thead>
                      <tbody>
                        {scopes.map((sc) => {
                          const cfm50 = calcBlowerDoorCfm50(sc.volumeCf, sc.ach50);
                          return (
                            <tr key={sc.id}>
                              <td className="font-semibold">{sc.name}</td>
                              <td className="mn-num">
                                <input
                                  type="number"
                                  aria-label={`Area for ${sc.name}`}
                                  className="mn-input mn-input-mono w-[82px] text-right"
                                  value={sc.areaSf}
                                  onChange={(e) =>
                                    wb.updateScope(sc.id, {
                                      areaSf: Math.max(0, Number(e.target.value) || 0),
                                    })
                                  }
                                />
                              </td>
                              <td className="mn-num">
                                <input
                                  type="number"
                                  aria-label={`Volume for ${sc.name}`}
                                  className="mn-input mn-input-mono w-[96px] text-right"
                                  value={sc.volumeCf}
                                  onChange={(e) =>
                                    wb.updateScope(sc.id, {
                                      volumeCf: Math.max(0, Number(e.target.value) || 0),
                                    })
                                  }
                                />
                              </td>
                              <td className="mn-num">
                                <input
                                  type="number"
                                  aria-label={`Bedrooms for ${sc.name}`}
                                  className="mn-input mn-input-mono w-[52px] text-right"
                                  value={sc.bedrooms}
                                  onChange={(e) =>
                                    wb.updateScope(sc.id, {
                                      bedrooms: Math.max(0, Number(e.target.value) || 0),
                                    })
                                  }
                                />
                              </td>
                              <td className="mn-num">
                                <input
                                  type="number"
                                  step="0.25"
                                  aria-label={`ACH50 for ${sc.name}`}
                                  className="mn-input mn-input-mono w-[58px] text-right"
                                  value={sc.ach50}
                                  onChange={(e) =>
                                    wb.updateScope(sc.id, {
                                      ach50: Math.max(0.1, Number(e.target.value) || 0.1),
                                    })
                                  }
                                />
                              </td>
                              <td className="mn-num mn-mono font-semibold">
                                {cfm50.toLocaleString()}
                              </td>
                              <td>
                                <select
                                  aria-label={`Ventilation strategy for ${sc.name}`}
                                  className="mn-select"
                                  value={sc.ventStrategy}
                                  onChange={(e) =>
                                    wb.updateScope(sc.id, {
                                      ventStrategy: e.target.value as VentStrategy,
                                    })
                                  }
                                >
                                  {VENT_STRATEGIES.map((vs) => (
                                    <option key={vs} value={vs}>
                                      {vs}
                                    </option>
                                  ))}
                                </select>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}

            {stage === "import" && (
              <>
                <div className="mn-panel-head">
                  <h2 className="mn-panel-title">
                    <FileSpreadsheet size={13} /> 2 · RHVAC Load Preview Import &amp; Diff
                  </h2>
                  <div className="flex items-center gap-2">
                    <Button
                      kind="framed"
                      label="Load Rev B RHVAC Update"
                      icon={<RefreshCw size={12} />}
                      onPress={wb.loadRevBRhvac}
                    />
                  </div>
                </div>
                <div className="mn-scroll p-3 flex flex-col gap-3">
                  <textarea
                    aria-label="RHVAC paste input"
                    rows={7}
                    className="mn-textarea"
                    value={wb.rhvacText}
                    onChange={(e) => wb.setRhvacText(e.target.value)}
                  />
                  <div className="mn-panel-title">
                    Detected Diffs Against Revit Identity &amp; DSB ({wb.diffs.length})
                  </div>
                  <table className="mn-table">
                    <thead>
                      <tr>
                        <th>Subject</th>
                        <th>Kind</th>
                        <th>Before → After</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {wb.diffs.map((d) => (
                        <tr key={d.id} data-damage={d.severity === "alarm" ? "" : undefined}>
                          <td className="mn-mono font-semibold">{d.subject}</td>
                          <td>
                            <span className="mn-badge" data-tone={d.severity}>
                              {d.field}
                            </span>
                          </td>
                          <td className="mn-mono">
                            <ValueDiff from={d.before} to={d.after} />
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
                              <span className="text-ink-2 text-[11px]">Revit action</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {stage === "plant" && (
              <>
                <div className="mn-panel-head">
                  <h2 className="mn-panel-title">
                    <Factory size={13} /> 3 · Equipment Plant Rollups &amp; Interactive What-If
                    Scenarios
                  </h2>
                  <span className="text-[11px] text-ink-2">
                    Promote any scenario to update live plant selection &amp; recalculate total
                    ratios
                  </span>
                </div>
                <div className="mn-scroll p-3 flex flex-col gap-4">
                  {/* Current Live Plants / Outdoor Units */}
                  <div>
                    <div className="mn-panel-title mb-2">
                      Live Central Plants &amp; Multi-Head Outdoor Units
                    </div>
                    <table className="mn-table">
                      <thead>
                        <tr>
                          <th>Plant / OU Tag</th>
                          <th>Active Model</th>
                          <th className="mn-num">Qty</th>
                          <th className="mn-num">Cool Load</th>
                          <th className="mn-num">Cool Cap</th>
                          <th>Cool Ratio</th>
                          <th className="mn-num">Heat Load</th>
                          <th className="mn-num">Heat Cap</th>
                          <th>Heat Ratio</th>
                        </tr>
                      </thead>
                      <tbody>
                        {wb.evaluated
                          .filter(
                            (e) =>
                              e.isParent ||
                              e.unit.kind === "plant-boiler" ||
                              e.unit.kind === "plant-wwhp",
                          )
                          .map((ev) => (
                            <tr
                              key={ev.unit.tag}
                              data-damage={ev.status === "alarm" ? "" : undefined}
                            >
                              <td className="mn-mono font-semibold">
                                {ev.unit.tag}{" "}
                                {ev.connectedCapRatio !== null && (
                                  <span className="mn-badge" data-tone="commit">
                                    {(ev.connectedCapRatio * 100).toFixed(0)}%
                                  </span>
                                )}
                              </td>
                              <td className="mn-mono">{ev.unit.model}</td>
                              <td className="mn-num mn-mono">{ev.unit.qty}</td>
                              <td className="mn-num mn-mono">{formatBtu(ev.netLoad)}</td>
                              <td className="mn-num mn-mono">{formatBtu(ev.netCap)}</td>
                              <td>
                                <RatioBulletGauge ratio={ev.netRatio} />
                              </td>
                              <td
                                className={`mn-num mn-mono ${ev.unit.overrides.heatLoad ? "mn-ov-cell" : ""}`}
                              >
                                {formatBtu(ev.heatLoad)}
                              </td>
                              <td className="mn-num mn-mono">{formatBtu(ev.heatCap)}</td>
                              <td>
                                <RatioBulletGauge ratio={ev.heatRatio} warnMax={1.6} />
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Interactive Plant What-If Comparison Matrix */}
                  <div>
                    <div className="mn-panel-title mb-2">
                      What-If Plant Scenario Matrix (Direct From FOM Total Plant)
                    </div>
                    <table className="mn-table">
                      <thead>
                        <tr>
                          <th>Scenario</th>
                          <th>Target</th>
                          <th className="mn-num">Unit Cap</th>
                          <th className="mn-num">Qty</th>
                          <th className="mn-num">Total Heat Cap</th>
                          <th>Target Heat Ratio</th>
                          <th>Combined Building + Snowmelt</th>
                          <th>Apply</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plantScenarios.map((sc) => {
                          const targetEv = wb.evalByTag.get(sc.targetPlantTag);
                          const isActive =
                            targetEv?.unit.model === sc.model && targetEv?.unit.qty === sc.qty;
                          const totalCap = sc.perUnitHeatCap * sc.qty;
                          const targetRatio =
                            targetEv && targetEv.heatLoad > 0 ? totalCap / targetEv.heatLoad : null;
                          const wwhpEv = wb.evalByTag.get("WWHP-1-4");
                          const combinedRatio =
                            sc.targetPlantTag === "B-1-2" && wwhpEv && targetEv
                              ? ((wwhpEv.heatCap ?? 0) + totalCap) /
                                (wwhpEv.heatLoad + targetEv.heatLoad)
                              : null;

                          return (
                            <tr key={sc.id} data-selected={isActive ? "true" : undefined}>
                              <td>
                                <div className="font-semibold">{sc.label}</div>
                                <div className="text-[11px] text-ink-2">{sc.conditionNote}</div>
                              </td>
                              <td className="mn-mono">{sc.targetPlantTag}</td>
                              <td className="mn-num mn-mono">{formatBtu(sc.perUnitHeatCap)}</td>
                              <td className="mn-num mn-mono">{sc.qty}</td>
                              <td className="mn-num mn-mono font-semibold">
                                {formatBtu(totalCap)}
                              </td>
                              <td>
                                <RatioBulletGauge ratio={targetRatio} warnMax={1.6} />
                              </td>
                              <td>
                                {combinedRatio !== null ? (
                                  <RatioBulletGauge ratio={combinedRatio} warnMax={1.5} />
                                ) : (
                                  <span className="text-ink-mute mn-mono">—</span>
                                )}
                              </td>
                              <td>
                                <Button
                                  kind={isActive ? "quiet" : "framed"}
                                  label={isActive ? "Active" : "Promote"}
                                  onPress={() => wb.promotePlantScenario(sc)}
                                />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}

            {stage === "ventilation" && (
              <>
                <div className="mn-panel-head">
                  <h2 className="mn-panel-title">
                    <Wind size={13} /> 4 · Ventilation Compliance (IRC M1505.4.3 · ASHRAE 62.2 ·
                    62.1) &amp; Weird Loads
                  </h2>
                  <Chip tone={ventCompliant ? "done" : "alarm"}>
                    {ventCompliant
                      ? `PASS · ${primaryScope.ervSupplyCfm} CFM ≥ max(${irc.requiredCfm}, ${ash622Cfm})`
                      : `SHORT · Need ${Math.ceil(Math.max(irc.requiredCfm, ash622Cfm) - primaryScope.ervSupplyCfm)} CFM`}
                  </Chip>
                </div>

                <div className="mn-scroll p-3 flex flex-col gap-4">
                  {/* Residential Whole-House IRC + 62.2 Side-by-Side */}
                  <div className="mn-divider-row">
                    <div className="p-2.5 border border-line rounded-(--radius) bg-(--artifact) flex flex-col gap-2">
                      <div className="flex items-center justify-between">
                        <span className="mn-panel-title">2021 IRC Table M1505.4.3(1)</span>
                        <span className="mn-badge" data-tone="commit">
                          {irc.requiredCfm} CFM{" "}
                          {irc.isIntermittent ? "(2× Interm.)" : "(Continuous)"}
                        </span>
                      </div>
                      <table className="mn-irc-table">
                        <thead>
                          <tr>
                            <th>Floor Area (sf)</th>
                            {IRC_BEDROOM_BANDS.map((b) => (
                              <th key={b.id}>{b.label} bd</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {IRC_AREA_BANDS.map((band, rIdx) => (
                            <tr key={band.id}>
                              <th>{band.label}</th>
                              {IRC_TABLE_CFM[rIdx]!.map((cfm, cIdx) => {
                                const active = rIdx === irc.rowIdx && cIdx === irc.colIdx;
                                return (
                                  <td
                                    key={IRC_BEDROOM_BANDS[cIdx]!.id}
                                    className={active ? "mn-irc-active" : undefined}
                                  >
                                    {irc.isIntermittent ? cfm * 2 : cfm}
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    <div className="p-2.5 border border-line rounded-(--radius) bg-(--artifact) flex flex-col gap-2">
                      <span className="mn-panel-title">
                        ASHRAE 62.2-2016 &amp; ERV Supply Check ({primaryScope.name})
                      </span>
                      <div className="mn-form-grid">
                        <div className="mn-field-box">
                          <label htmlFor="v-area">Floor Area (sf)</label>
                          <input
                            id="v-area"
                            type="number"
                            className="mn-input mn-input-mono"
                            value={primaryScope.areaSf}
                            onChange={(e) =>
                              wb.updateScope(primaryScope.id, {
                                areaSf: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                          />
                        </div>
                        <div className="mn-field-box">
                          <label htmlFor="v-bed">Bedrooms</label>
                          <input
                            id="v-bed"
                            type="number"
                            className="mn-input mn-input-mono"
                            value={primaryScope.bedrooms}
                            onChange={(e) =>
                              wb.updateScope(primaryScope.id, {
                                bedrooms: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                          />
                        </div>
                        <div className="mn-field-box">
                          <label htmlFor="v-erv">ERV / Sys 1 Supply (CFM)</label>
                          <input
                            id="v-erv"
                            type="number"
                            className="mn-input mn-input-mono"
                            value={primaryScope.ervSupplyCfm}
                            onChange={(e) =>
                              wb.updateScope(primaryScope.id, {
                                ervSupplyCfm: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                          />
                        </div>
                      </div>
                      <div className="p-2 border border-line bg-(--page) rounded-(--radius) flex flex-col gap-1 text-[11.5px]">
                        <div className="flex justify-between">
                          <span className="text-ink-2">2021 IRC Minimum:</span>
                          <strong className="mn-mono">{irc.requiredCfm} CFM</strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-ink-2">ASHRAE 62.2 (0.03×sf + 7.5×(bd+1)):</span>
                          <strong className="mn-mono">{ash622Cfm.toFixed(2)} CFM</strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-ink-2">Design ERV / System 1 OA Supply:</span>
                          <strong className="mn-mono" data-tone={ventCompliant ? "done" : "alarm"}>
                            {primaryScope.ervSupplyCfm} CFM
                          </strong>
                        </div>
                        <div className="flex justify-between border-t border-line pt-1 mt-1">
                          <span className="text-ink-2">
                            RHVAC Misc. Ret. Lat. Credit (Lat × −0.5):
                          </span>
                          <strong className="mn-mono" data-tone="pea">
                            {totalMiscLatCredit.toLocaleString()} Btu/h
                          </strong>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* ASHRAE 62.1 Commercial / Specialty Spaces */}
                  <div>
                    <div className="mn-panel-title mb-2">
                      ASHRAE 62.1 Per-Room Commercial Ventilation
                    </div>
                    <table className="mn-table">
                      <thead>
                        <tr>
                          <th>Room / Specialty Space</th>
                          <th className="mn-num">Area (sf)</th>
                          <th className="mn-num">People</th>
                          <th className="mn-num">Rp (cfm/p)</th>
                          <th className="mn-num">Ra (cfm/sf)</th>
                          <th className="mn-num">Ez</th>
                          <th className="mn-num">Req OA (CFM)</th>
                          <th className="mn-num">Design Vent</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {ashrae621.map((row) => {
                          const res = evaluateAshrae621Row(row);
                          return (
                            <tr key={row.id} data-damage={!res.compliant ? "" : undefined}>
                              <td className="font-semibold">{row.roomName}</td>
                              <td className="mn-num mn-mono">{row.areaSf}</td>
                              <td className="mn-num">
                                <input
                                  type="number"
                                  aria-label={`Occupancy for ${row.roomName}`}
                                  className="mn-input mn-input-mono w-[56px] text-right"
                                  value={row.occupancy}
                                  onChange={(e) =>
                                    wb.updateAshrae621(row.id, {
                                      occupancy: Math.max(0, Number(e.target.value) || 0),
                                    })
                                  }
                                />
                              </td>
                              <td className="mn-num mn-mono">{row.rpCfmPerPerson}</td>
                              <td className="mn-num mn-mono">{row.raCfmPerSf}</td>
                              <td className="mn-num">
                                <input
                                  type="number"
                                  step="0.1"
                                  min="0.5"
                                  max="1.2"
                                  aria-label={`Ez for ${row.roomName}`}
                                  className="mn-input mn-input-mono w-[54px] text-right"
                                  value={row.ez}
                                  onChange={(e) =>
                                    wb.updateAshrae621(row.id, {
                                      ez: Math.max(0.5, Number(e.target.value) || 1),
                                    })
                                  }
                                />
                              </td>
                              <td className="mn-num mn-mono font-semibold">
                                {res.actualOaReqCfm.toFixed(2)}
                              </td>
                              <td className="mn-num">
                                <input
                                  type="number"
                                  aria-label={`Design Vent CFM for ${row.roomName}`}
                                  className="mn-input mn-input-mono w-[68px] text-right"
                                  value={row.designVentCfm}
                                  onChange={(e) =>
                                    wb.updateAshrae621(row.id, {
                                      designVentCfm: Math.max(0, Number(e.target.value) || 0),
                                    })
                                  }
                                />
                              </td>
                              <td>
                                <span
                                  className="mn-badge"
                                  data-tone={res.compliant ? "done" : "alarm"}
                                >
                                  {res.compliant ? "PASS" : "SHORT"}
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* Weird Loads Lab: Sauna + AV Closet */}
                  <div className="mn-divider-row">
                    {/* Sauna */}
                    <div className="p-2.5 border border-line rounded-(--radius) bg-(--artifact) flex flex-col gap-2">
                      <div className="flex items-center justify-between">
                        <span className="mn-panel-title">
                          <Flame size={12} /> Weird Load · Sauna ({sauna.roomName})
                        </span>
                        <span className="mn-badge" data-tone={sauna.applied ? "pea" : undefined}>
                          {sauna.applied ? `Injected → ${sauna.targetUnitTag}` : "Not injected"}
                        </span>
                      </div>
                      <div className="mn-form-grid">
                        <div className="mn-field-box">
                          <label htmlFor="wl-sauna-kw">Heater Input (kW)</label>
                          <input
                            id="wl-sauna-kw"
                            type="number"
                            step="0.5"
                            className="mn-input mn-input-mono"
                            value={sauna.inputKw}
                            onChange={(e) =>
                              wb.updateSauna({ inputKw: Math.max(0, Number(e.target.value) || 0) })
                            }
                          />
                        </div>
                        <div className="mn-field-box">
                          <label htmlFor="wl-sauna-frac">Heat-to-Space Fraction</label>
                          <input
                            id="wl-sauna-frac"
                            type="number"
                            step="0.05"
                            min="0.05"
                            max="0.5"
                            className="mn-input mn-input-mono"
                            value={sauna.spaceFraction}
                            onChange={(e) =>
                              wb.updateSauna({
                                spaceFraction: Math.max(0.05, Number(e.target.value) || 0.15),
                              })
                            }
                          />
                        </div>
                      </div>
                      <div className="flex items-center justify-between text-[11.5px] p-2 bg-(--page) border border-line rounded-(--radius)">
                        <div>
                          <div className="text-ink-2">
                            {sauna.inputKw} kW × 3,412.14 ={" "}
                            <span className="mn-mono">
                              {formatBtu(saunaRes.totalInputBtu)} Btu/h
                            </span>
                          </div>
                          <div>
                            Space Sensible ({Math.round(sauna.spaceFraction * 100)}%):{" "}
                            <strong className="mn-mono">
                              {formatBtu(saunaRes.spaceSensibleBtu)} Btu/h
                            </strong>
                          </div>
                        </div>
                        <Button
                          kind={sauna.applied ? "quiet" : "commit"}
                          icon={<Sparkles size={12} />}
                          label={
                            sauna.applied
                              ? `Remove from ${sauna.targetUnitTag}`
                              : `Inject → ${sauna.targetUnitTag}`
                          }
                          onPress={wb.toggleApplySauna}
                        />
                      </div>
                    </div>

                    {/* AV Closet */}
                    <div className="p-2.5 border border-line rounded-(--radius) bg-(--artifact) flex flex-col gap-2">
                      <div className="flex items-center justify-between">
                        <span className="mn-panel-title">
                          <Gauge size={12} /> Weird Load · AV Closet ({avCloset.roomName})
                        </span>
                        <Button
                          kind="quiet"
                          label={
                            avCloset.mode === "solve-load" ? "Mode: Solve Load" : "Mode: Solve CFM"
                          }
                          onPress={() =>
                            wb.updateAvCloset({
                              mode: avCloset.mode === "solve-load" ? "solve-cfm" : "solve-load",
                            })
                          }
                        />
                      </div>
                      <div className="mn-form-grid">
                        <div className="mn-field-box">
                          <label htmlFor="wl-av-tmax">Max Equip Temp (°F)</label>
                          <input
                            id="wl-av-tmax"
                            type="number"
                            className="mn-input mn-input-mono"
                            value={avCloset.maxEquipTempF}
                            onChange={(e) =>
                              wb.updateAvCloset({ maxEquipTempF: Number(e.target.value) || 85 })
                            }
                          />
                        </div>
                        <div className="mn-field-box">
                          <label htmlFor="wl-av-troom">Room Setpoint (°F)</label>
                          <input
                            id="wl-av-troom"
                            type="number"
                            className="mn-input mn-input-mono"
                            value={avCloset.roomSetpointF}
                            onChange={(e) =>
                              wb.updateAvCloset({ roomSetpointF: Number(e.target.value) || 70 })
                            }
                          />
                        </div>
                        {avCloset.mode === "solve-load" ? (
                          <div className="mn-field-box">
                            <label htmlFor="wl-av-cfm">Assumed Airflow (CFM)</label>
                            <input
                              id="wl-av-cfm"
                              type="number"
                              className="mn-input mn-input-mono"
                              value={avCloset.assumedCfm}
                              onChange={(e) =>
                                wb.updateAvCloset({
                                  assumedCfm: Math.max(0, Number(e.target.value) || 0),
                                })
                              }
                            />
                          </div>
                        ) : (
                          <div className="mn-field-box">
                            <label htmlFor="wl-av-btu">AV Rack Heat (Btu/h)</label>
                            <input
                              id="wl-av-btu"
                              type="number"
                              className="mn-input mn-input-mono"
                              value={avCloset.equipHeatBtu}
                              onChange={(e) =>
                                wb.updateAvCloset({
                                  equipHeatBtu: Math.max(0, Number(e.target.value) || 0),
                                })
                              }
                            />
                          </div>
                        )}
                      </div>
                      <div className="flex items-center justify-between text-[11.5px] p-2 bg-(--page) border border-line rounded-(--radius)">
                        <div>
                          <div className="text-ink-2">Q = 1.08 × CFM × ΔT ({avRes.deltaT}°F)</div>
                          <div>
                            <strong className="mn-mono">{formatBtu(avRes.heatBtu)} Btu/h</strong> ↔{" "}
                            <strong className="mn-mono">{avRes.requiredCfm} CFM</strong> required
                          </div>
                        </div>
                        <Button
                          kind={avCloset.applied ? "quiet" : "commit"}
                          icon={<Sparkles size={12} />}
                          label={
                            avCloset.applied
                              ? `Remove from ${avCloset.targetUnitTag}`
                              : `Inject → ${avCloset.targetUnitTag}`
                          }
                          onPress={wb.toggleApplyAvCloset}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}

            {stage === "bod" && (
              <>
                <div className="mn-panel-head">
                  <h2 className="mn-panel-title">
                    <ClipboardCheck size={13} /> 5 · Live Basis of Design (BoD) &amp; Revit
                    Parameter Sync Preview
                  </h2>
                  <div className="flex items-center gap-2">
                    <Button
                      kind="commit"
                      label={`Commit ${selectedSyncRows.length} Staged Writes to Revit`}
                      onPress={() => wb.commitRevitSync(selectedSyncRows.map((r) => r.id))}
                    />
                  </div>
                </div>
                <div className="mn-scroll p-3 flex flex-col gap-4">
                  {wb.lastCommitReceipt && (
                    <div
                      className="p-2.5 border border-line rounded-(--radius) flex items-center gap-2"
                      data-tone="done"
                      data-wash=""
                    >
                      <CheckCircle2 size={15} />
                      <span className="mn-mono text-[12px]">{wb.lastCommitReceipt}</span>
                    </div>
                  )}

                  {/* Basis of Design Blocks per Scope */}
                  <div className="mn-divider-row">
                    {scopes.map((sc) => {
                      const scopeIrc = lookupIrcVentCfm(sc.areaSf, sc.bedrooms, sc.ventStrategy);
                      const scopeCfm50 = calcBlowerDoorCfm50(sc.volumeCf, sc.ach50);
                      const scopeUnits = wb.evaluated.filter(
                        (e) => e.unit.scopeId === sc.id && !e.isParent,
                      );
                      const scopeCool = scopeUnits.reduce((s, e) => s + e.netLoad, 0);
                      const scopeHeat = scopeUnits.reduce((s, e) => s + e.heatLoad, 0);
                      const bodLines = [
                        `${sc.name} — Basis of Design (${conditions.projectName})`,
                        `Weather Station: ${conditions.station} · Climate Zone ${conditions.climateZone}`,
                        `Summer Design: ${conditions.coolOdtDb}°F ODT → ${conditions.coolIdtDb}°F DB / ${conditions.coolIdtWb}°F WB`,
                        `Winter Design: ${conditions.heatOdtWb ?? conditions.heatOdtDb}°F → ${conditions.heatIdt}°F`,
                        `Area / Volume: ${sc.areaSf.toLocaleString()} sf · ${sc.volumeCf.toLocaleString()} cf · ${sc.bedrooms} bd`,
                        `Airtightness: ${sc.ach50} ACH50 (Max ${scopeCfm50.toLocaleString()} CFM50)`,
                        `Ventilation: ${sc.ventStrategy} · IRC Min ${scopeIrc.requiredCfm} CFM · Design ${sc.ervSupplyCfm} CFM`,
                        `Scope Peak Loads: ${formatBtu(scopeCool)} Btu/h Net Cool · ${formatBtu(scopeHeat)} Btu/h Heat`,
                      ];

                      return (
                        <div key={sc.id} className="mn-bod-sheet">
                          <div className="flex items-center justify-between border-b border-line-2 pb-1.5">
                            <strong className="mn-serif text-[14px]">BoD · {sc.name}</strong>
                            <Button
                              kind="quiet"
                              label={copiedBodScope === sc.name ? "Copied!" : "Copy BoD"}
                              onPress={() => handleCopyBod(sc.name, bodLines.join("\n"))}
                            />
                          </div>
                          <div className="mn-bod-row">
                            <span className="text-ink-2">Weather Station / Zone</span>
                            <span className="mn-mono">
                              {conditions.station} · Zone {conditions.climateZone}
                            </span>
                          </div>
                          <div className="mn-bod-row">
                            <span className="text-ink-2">Outdoor / Indoor Summer</span>
                            <span className="mn-mono">
                              {conditions.coolOdtDb}°F DB → {conditions.coolIdtDb}°F /{" "}
                              {conditions.coolIdtWb}°F
                            </span>
                          </div>
                          <div className="mn-bod-row">
                            <span className="text-ink-2">Outdoor / Indoor Winter</span>
                            <span className="mn-mono">
                              {conditions.heatOdtDb}°F DB
                              {conditions.heatOdtWb ? ` (${conditions.heatOdtWb}°F WB)` : ""} →{" "}
                              {conditions.heatIdt}°F
                            </span>
                          </div>
                          <div className="mn-bod-row">
                            <span className="text-ink-2">Envelope / Blower Door</span>
                            <span className="mn-mono">
                              {sc.ach50} ACH50 · Max {scopeCfm50.toLocaleString()} CFM50
                            </span>
                          </div>
                          <div className="mn-bod-row">
                            <span className="text-ink-2">Ventilation Strategy</span>
                            <span className="mn-mono">
                              {sc.ventStrategy} · IRC {scopeIrc.requiredCfm} / Design{" "}
                              {sc.ervSupplyCfm} CFM
                            </span>
                          </div>
                          <div className="mn-bod-row">
                            <span className="text-ink-2">Summed Scope Loads</span>
                            <span className="mn-mono">
                              {formatBtu(scopeCool)} cool · {formatBtu(scopeHeat)} heat (
                              {scopeUnits.length} units)
                            </span>
                          </div>
                          <div className="text-[11px] text-ink-2 pt-1">{sc.envelopeSummary}</div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Native Revit Parameter Sync Table (Replacing Schedule XL) */}
                  <div>
                    <div className="mn-panel-title mb-2">
                      Native Revit Parameter Write-Back Staging (Replaces CTC Schedule XL Ranges)
                    </div>
                    <table className="mn-table">
                      <thead>
                        <tr>
                          <th style={{ width: 28 }}>Sync</th>
                          <th>Category</th>
                          <th>Element</th>
                          <th>Revit Parameter</th>
                          <th>Revit Current → Staged Value</th>
                        </tr>
                      </thead>
                      <tbody>
                        {wb.syncPlan.map((row) => {
                          const checked = !deselectedWriteIds[row.id];
                          return (
                            <tr key={row.id}>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`Stage ${row.elementTag} ${row.parameterName}`}
                                  checked={checked}
                                  onChange={() =>
                                    setDeselectedWriteIds((prev) => ({
                                      ...prev,
                                      [row.id]: !prev[row.id],
                                    }))
                                  }
                                />
                              </td>
                              <td>
                                <span className="mn-badge">{row.targetCategory}</span>
                              </td>
                              <td className="mn-mono font-semibold">{row.elementTag}</td>
                              <td className="mn-mono text-ink-2">{row.parameterName}</td>
                              <td className="mn-mono">
                                <ValueDiff
                                  from={`${row.currentValue}${row.unit ? ` ${row.unit}` : ""}`}
                                  to={`${row.stagedValue}${row.unit ? ` ${row.unit}` : ""}`}
                                />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </section>

          {/* PERSISTENT RIGHT-HAND PROJECT PULSE LEDGER */}
          <aside className="mn-panel" data-ground="artifact">
            <div className="mn-panel-head">
              <h2 className="mn-panel-title">Live Project Pulse</h2>
              <span className="mn-mono text-ink-2">{conditions.designDate}</span>
            </div>
            <div className="mn-scroll p-3 flex flex-col gap-3">
              <div className="mn-field-box">
                <label>Peak Building Tonnage</label>
                <span className="mn-mono text-[15px] font-semibold">
                  {(totalCoolingBtu / 12000).toFixed(2)} tons ({formatBtu(totalCoolingBtu)} Btu/h)
                </span>
                <span className="text-[11px] text-ink-2 mn-mono">
                  Heating: {formatBtu(totalHeatingBtu)} Btu/h
                </span>
              </div>

              <div className="mn-field-box">
                <label>Whole-House Ventilation</label>
                <span
                  className="mn-mono font-semibold"
                  data-tone={ventCompliant ? "done" : "alarm"}
                >
                  {primaryScope.ervSupplyCfm} CFM {ventCompliant ? "PASS" : "SHORT"}
                </span>
                <span className="text-[11px] text-ink-2 mn-mono">
                  IRC: {irc.requiredCfm} · 62.2: {ash622Cfm} CFM
                </span>
              </div>

              <div className="mn-field-box">
                <label>Plant Headroom</label>
                {wb.evaluated
                  .filter((e) => e.isParent || e.unit.kind === "plant-boiler")
                  .slice(0, 4)
                  .map((p) => (
                    <div
                      key={p.unit.tag}
                      className="flex items-center justify-between text-[11px] py-0.5"
                    >
                      <span className="mn-mono font-semibold">{p.unit.tag}</span>
                      <span
                        className="mn-mono"
                        data-tone={
                          p.status === "alarm"
                            ? "alarm"
                            : p.status === "caution"
                              ? "caution"
                              : "done"
                        }
                      >
                        {p.netRatio ? `C ${formatRatio(p.netRatio)}` : ""}{" "}
                        {p.heatRatio ? `H ${formatRatio(p.heatRatio)}` : ""}
                      </span>
                    </div>
                  ))}
              </div>

              <div className="mn-field-box">
                <label>Weird Loads Active</label>
                <div className="flex justify-between text-[11px]">
                  <span>Sauna ({sauna.targetUnitTag})</span>
                  <span className="mn-mono" data-tone={sauna.applied ? "pea" : undefined}>
                    {sauna.applied ? `+${formatBtu(saunaRes.spaceSensibleBtu)}` : "off"}
                  </span>
                </div>
                <div className="flex justify-between text-[11px]">
                  <span>AV Closet ({avCloset.targetUnitTag})</span>
                  <span className="mn-mono" data-tone={avCloset.applied ? "pea" : undefined}>
                    {avCloset.applied ? `+${formatBtu(avRes.heatBtu)}` : "off"}
                  </span>
                </div>
              </div>

              <div className="mn-field-box">
                <label>Downstream Links</label>
                <div className="flex flex-wrap gap-1 pt-0.5">
                  <span className="mn-badge">Schedules</span>
                  <span className="mn-badge">Family Foundry</span>
                  <span className="mn-badge">/rooms</span>
                  <span className="mn-badge">/ducts</span>
                  <span className="mn-badge">/fans</span>
                </div>
              </div>
            </div>
          </aside>
        </div>
      </div>
    </>
  );
}
