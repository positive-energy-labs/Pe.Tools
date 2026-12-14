import { useMemo, useState } from "react";
import { Button, Chip, Input, ValueDiff } from "@pe/ui/write";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Factory,
  FileText,
  Flame,
  Gauge,
  Printer,
  Send,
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
  fmtNum,
  fmtRatio,
} from "./domain";
import { lookupIrcVentCfm } from "./domain";
import { FactLine, RatioRuler } from "./primitives";
import { useR2Mans } from "./store";
import type { VentStrategy } from "./types";

const VENT_STRATEGIES: VentStrategy[] = [
  "Continuous, Balanced",
  "Continuous, Positive",
  "Continuous, Negative",
  "Intermittent, Balanced",
  "Intermittent, Positive",
  "Intermittent, Negative",
];

export function IssueView() {
  const wb = useR2Mans();
  const [copiedBod, setCopiedBod] = useState(false);

  const { conditions, scopes, areaResolution, sauna, avCloset, ashrae621 } = wb.fixture;
  const primaryScope = scopes[0]!;
  const irc = lookupIrcVentCfm(
    primaryScope.areaSf,
    primaryScope.bedrooms,
    primaryScope.ventStrategy,
  );
  const ash622Cfm = calcAshrae622Cfm(primaryScope.areaSf, primaryScope.occupants);
  const governingVentCfm = Math.max(irc.requiredCfm, ash622Cfm);
  const ventCompliant = primaryScope.ervSupplyCfm >= governingVentCfm;

  const totalVentLatGain = useMemo(
    () => wb.fixture.units.reduce((s, u) => s + u.rhvacVentLatGain, 0),
    [wb.fixture.units],
  );
  const miscRetLatCredit = calcMiscReturnLatentCredit(totalVentLatGain);

  const saunaRes = calcSaunaLoad(sauna);
  const avRes = calcAvCloset(avCloset);

  const boilerUnit = wb.evalByTag.get("B-1-2");
  const wwhpUnit = wb.evalByTag.get("WWHP-1-4");
  const boilerModels = useMemo(
    () => wb.fixture.catalog.filter((m) => m.kind === "plant-boiler"),
    [wb.fixture.catalog],
  );
  const ou3 = wb.evalByTag.get("OU-3");

  const areaGuardBlocked = areaResolution.required && areaResolution.resolvedChoice === null;

  // Non-standby leaf totals for Basis of Design
  const leafUnits = useMemo(
    () =>
      wb.evaluated.filter(
        (e) =>
          !e.isParent &&
          !e.unit.standbyOnly &&
          e.unit.kind !== "plant-boiler" &&
          e.unit.kind !== "unit-heater" &&
          e.unit.kind !== "wine",
      ),
    [wb.evaluated],
  );
  const totalNetCool = leafUnits.reduce((s, e) => s + e.netLoad, 0);
  const totalHeat = leafUnits.reduce((s, e) => s + e.heatLoad, 0);
  const cfm50 = calcBlowerDoorCfm50(primaryScope.volumeCf, primaryScope.ach50);

  const handleCopyBod = () => {
    const lines = [
      `${conditions.projectName} — Basis of Design (${primaryScope.name})`,
      `Station: ${conditions.station} · Climate Zone ${conditions.climateZone}`,
      `Summer: ${conditions.coolOdtDb}°F DB → ${conditions.coolIdtDb}/${conditions.coolIdtWb}°F`,
      `Winter: ${conditions.heatOdtDb}°F DB${conditions.heatOdtWb !== null ? ` (${conditions.heatOdtWb}°F WB)` : ""} → ${conditions.heatIdt}°F`,
      `Governing Area / Bedrooms: ${fmtNum(primaryScope.areaSf)} sf · ${primaryScope.bedrooms} bd · ${primaryScope.occupants} occ`,
      `Envelope: ${fmtNum(primaryScope.volumeCf)} cf · ${primaryScope.ach50} ACH50 → ${fmtNum(cfm50)} CFM50 max`,
      `Ventilation: ${primaryScope.ventStrategy} · IRC ${irc.requiredCfm} / ASHRAE 62.2 ${ash622Cfm.toFixed(2)} / ERV ${primaryScope.ervSupplyCfm} CFM`,
      `Peak Loads (${leafUnits.length} active systems): ${fmtNum(totalNetCool)} Btu/h Net Cool · ${fmtNum(totalHeat)} Btu/h Heating`,
    ];
    void navigator.clipboard?.writeText(lines.join("\n")).catch(() => {});
    setCopiedBod(true);
    setTimeout(() => setCopiedBod(false), 1800);
  };

  return (
    <div className="r2m-issue-layout" data-view-panel="issue">
      {/* LEFT MAIN BINDER: Plant Matrix, Osuri Guard, Ventilation, Weird Loads */}
      <main className="r2m-issue-main r2m-scroll" data-scroll="">
        {/* OSURI 3-WAY AREA PUBLICATION GUARD */}
        {areaResolution.required && (
          <section
            className="r2m-card r2m-guard-card"
            data-osuri-guard={areaGuardBlocked ? "blocked" : "resolved"}
          >
            <div className="r2m-card-head">
              <span className="r2m-kicker" data-tone={areaGuardBlocked ? "alarm" : "done"}>
                {areaGuardBlocked ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
                Osuri Publication Guard · 3-Way Area &amp; Bedroom Discrepancy
              </span>
              <Chip tone={areaGuardBlocked ? "alarm" : "done"}>
                {areaGuardBlocked
                  ? "Choose governing area to unlock BoD issue"
                  : `Resolved: ${areaResolution.resolvedChoice?.toUpperCase()}`}
              </Chip>
            </div>
            <div className="r2m-card-body">
              <p className="r2m-muted">
                Osuri source files disagree on dwelling area and bedrooms. Unrelated equipment
                selections remain fully editable; pick the governing area below to issue the Basis
                of Design and ventilation schedule.
              </p>
              <div className="r2m-candidate-grid">
                {areaResolution.candidates.map((cand) => {
                  const chosen = areaResolution.resolvedChoice === cand.id;
                  const candIrc = lookupIrcVentCfm(
                    cand.areaSf,
                    cand.bedrooms,
                    primaryScope.ventStrategy,
                  );
                  const cand622 = calcAshrae622Cfm(cand.areaSf, cand.occupants);
                  return (
                    <button
                      key={cand.id}
                      type="button"
                      className="r2m-candidate-btn"
                      aria-pressed={chosen}
                      data-osuri-choice={cand.id}
                      onClick={() => wb.resolveOsuriArea(cand.id)}
                    >
                      <div className="r2m-row-between">
                        <strong>{cand.sourceLabel}</strong>
                        {chosen && <Chip tone="done">Active</Chip>}
                      </div>
                      <div className="r2m-mono r2m-candidate-stat">
                        {fmtNum(cand.areaSf)} sf · {cand.bedrooms} bd · {cand.occupants} occ
                      </div>
                      <div className="r2m-mono r2m-tiny">
                        IRC {candIrc.requiredCfm} · 62.2 {cand622.toFixed(2)} CFM
                      </div>
                      <div className="r2m-tiny r2m-muted">{cand.note}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
        )}

        {/* 1 · ASTRA C's BOILER PLANT SCENARIO MATRIX (or Osuri Multi-Head OU Matrix) */}
        <section className="r2m-card">
          <div className="r2m-card-head">
            <span className="r2m-kicker">
              <Factory size={13} />{" "}
              {boilerUnit
                ? "Boiler Plant Scenario Matrix · Snowmelt (B-1-2)"
                : ou3
                  ? "Multi-Head Outdoor Unit Scenarios (OU-3)"
                  : "Plant Summary"}
            </span>
            {boilerUnit && (
              <span
                className="r2m-mono"
                data-tone={boilerUnit.heatRatio && boilerUnit.heatRatio < 1 ? "alarm" : "done"}
              >
                Active: {boilerUnit.unit.qty} × {boilerUnit.unit.model} (
                {fmtRatio(boilerUnit.heatRatio)})
              </span>
            )}
          </div>

          <div className="r2m-card-body">
            {boilerUnit && boilerModels.length > 0 ? (
              <>
                <div className="r2m-row-between r2m-tiny r2m-muted">
                  <span>
                    Snowmelt peak load:{" "}
                    <strong className="r2m-mono">{fmtNum(boilerUnit.heatLoad)} Btu/h</strong>{" "}
                    (separate hydronic slab calc)
                  </span>
                  {wwhpUnit && (
                    <span className="r2m-mono">
                      Combined WWHP ({fmtNum(wwhpUnit.heatCap)}) + Boiler (
                      {fmtNum(boilerUnit.heatCap)}) ÷ Peak (
                      {fmtNum(wwhpUnit.heatLoad + boilerUnit.heatLoad)}) ={" "}
                      <strong>
                        {fmtRatio(
                          ((wwhpUnit.heatCap ?? 0) + (boilerUnit.heatCap ?? 0)) /
                            (wwhpUnit.heatLoad + boilerUnit.heatLoad),
                        )}
                      </strong>
                    </span>
                  )}
                </div>

                <div className="r2m-boiler-matrix">
                  <div className="r2m-kicker">Model</div>
                  {[1, 2, 3, 4].map((q) => (
                    <div key={q} className="r2m-kicker r2m-right">
                      {q} × units
                    </div>
                  ))}

                  {boilerModels.map((bm) => (
                    <div key={bm.model} className="r2m-contents">
                      <div className="r2m-boiler-model">
                        <strong className="r2m-mono">{bm.model}</strong>
                        <span className="r2m-tiny r2m-muted r2m-mono">
                          {fmtNum(bm.heatCap)} Btu/h ea
                        </span>
                      </div>
                      {[1, 2, 3, 4].map((qty) => {
                        const cap = (bm.heatCap ?? 0) * qty;
                        const rVal = boilerUnit.heatLoad > 0 ? cap / boilerUnit.heatLoad : null;
                        const isActive =
                          boilerUnit.unit.model === bm.model && boilerUnit.unit.qty === qty;
                        return (
                          <button
                            key={qty}
                            type="button"
                            className="r2m-scenario-cell"
                            aria-pressed={isActive}
                            data-boiler-scenario={`${bm.model}x${qty}`}
                            onClick={() => wb.promoteBoilerSelection(bm.model, qty)}
                          >
                            <div className="r2m-row-between">
                              <strong
                                className="r2m-mono"
                                data-tone={rVal === null ? undefined : rVal < 1 ? "alarm" : "done"}
                              >
                                {fmtRatio(rVal)}
                              </strong>
                              <span className="r2m-tiny r2m-muted">
                                {isActive ? "Live" : "Promote"}
                              </span>
                            </div>
                            <RatioRuler value={rVal} low={1.0} high={1.25} max={1.6} />
                            <div className="r2m-mono r2m-tiny">{fmtNum(cap)} Btu/h</div>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </>
            ) : ou3 ? (
              <div className="r2m-stack-sm">
                <div className="r2m-muted">
                  Compare multi-head outdoor unit sizing for <strong>OU-3</strong> (Primary Suite
                  IU-3A + Office IU-3B, 36,000 Btu/h nominal indoor connected):
                </div>
                <div className="r2m-candidate-grid">
                  {["MXZ-SM48NAM2-U1", "MXZ-SM60NAM2-U1"].map((modelName) => {
                    const entry = wb.fixture.catalog.find((c) => c.model === modelName);
                    if (!entry) return null;
                    const isActive = ou3.unit.model === modelName;
                    const connPct = Math.round((36000 / entry.nominalBtu) * 100);
                    const netR = entry.netCap ? entry.netCap / ou3.netLoad : null;
                    return (
                      <button
                        key={modelName}
                        type="button"
                        className="r2m-scenario-cell"
                        aria-pressed={isActive}
                        onClick={() => wb.promoteOutdoorUnitModel("OU-3", modelName)}
                      >
                        <div className="r2m-row-between">
                          <strong className="r2m-mono">{modelName}</strong>
                          <span className="r2m-tiny">{isActive ? "Active" : "Promote"}</span>
                        </div>
                        <div className="r2m-mono r2m-tiny">
                          {connPct}% nominal connected · {fmtNum(entry.netCap)} cool /{" "}
                          {fmtNum(entry.heatCap)} heat
                        </div>
                        <RatioRuler value={netR} low={0.95} high={1.25} max={2.5} />
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="r2m-muted">
                All {wb.evaluated.length} heat pumps operate as standalone water-to-air loops.
              </div>
            )}
          </div>
        </section>

        {/* 2 · NEON C's INTERACTIVE 2021 IRC TABLE + ASHRAE 62.2 + ASHRAE 62.1 */}
        <section className="r2m-card">
          <div className="r2m-card-head">
            <span className="r2m-kicker">
              <Wind size={13} /> Ventilation Compliance · 2021 IRC M1505.4.3(1) · ASHRAE 62.2-2016 ·
              ASHRAE 62.1
            </span>
            <Chip tone={ventCompliant ? "done" : "alarm"}>
              {ventCompliant
                ? `PASS · ${primaryScope.ervSupplyCfm} ≥ ${governingVentCfm.toFixed(2)} CFM`
                : `SHORT · Need ${Math.ceil(governingVentCfm - primaryScope.ervSupplyCfm)} CFM`}
            </Chip>
          </div>

          <div className="r2m-card-body r2m-stack-md">
            <div className="r2m-two-col">
              {/* Interactive 2021 IRC Table */}
              <div className="r2m-subcard">
                <div className="r2m-row-between">
                  <span className="r2m-kicker">2021 IRC Table M1505.4.3(1)</span>
                  <span className="r2m-mono">
                    <strong>{irc.requiredCfm} CFM</strong>{" "}
                    {irc.isIntermittent ? "(2× Interm.)" : "(Cont.)"}
                  </span>
                </div>
                <table className="r2m-irc-table">
                  <thead>
                    <tr>
                      <th>Area (sf)</th>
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
                              className={active ? "r2m-irc-active" : undefined}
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

              {/* ASHRAE 62.2-2016 & ERV Supply */}
              <div className="r2m-subcard">
                <div className="r2m-row-between">
                  <span className="r2m-kicker">ASHRAE 62.2-2016 · {primaryScope.name}</span>
                  <select
                    aria-label="Ventilation strategy"
                    className="r2m-select"
                    value={primaryScope.ventStrategy}
                    onChange={(e) =>
                      wb.updateScope(primaryScope.id, {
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
                </div>

                <div className="r2m-inline-fields">
                  <label className="r2m-field">
                    <span>Area (sf)</span>
                    <Input
                      type="number"
                      aria-label="Dwelling floor area sf"
                      value={primaryScope.areaSf}
                      onChange={(e) =>
                        wb.updateScope(primaryScope.id, {
                          areaSf: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                    />
                  </label>
                  <label className="r2m-field">
                    <span>Bedrooms</span>
                    <Input
                      type="number"
                      aria-label="Bedrooms"
                      value={primaryScope.bedrooms}
                      onChange={(e) =>
                        wb.updateScope(primaryScope.id, {
                          bedrooms: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                    />
                  </label>
                  <label className="r2m-field">
                    <span>Occupants</span>
                    <Input
                      type="number"
                      aria-label="Occupants"
                      value={primaryScope.occupants}
                      onChange={(e) =>
                        wb.updateScope(primaryScope.id, {
                          occupants: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                    />
                  </label>
                  <label className="r2m-field">
                    <span>ERV Supply</span>
                    <Input
                      type="number"
                      aria-label="ERV supply CFM"
                      value={primaryScope.ervSupplyCfm}
                      onChange={(e) =>
                        wb.updateScope(primaryScope.id, {
                          ervSupplyCfm: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                    />
                  </label>
                </div>

                <div>
                  <FactLine label="2021 IRC Minimum">{irc.requiredCfm} CFM</FactLine>
                  <FactLine label="ASHRAE 62.2 (0.03A + 7.5P)">{ash622Cfm.toFixed(2)} CFM</FactLine>
                  <FactLine
                    label="Design ERV / System 1 OA"
                    tone={ventCompliant ? "done" : "alarm"}
                  >
                    {primaryScope.ervSupplyCfm} CFM
                  </FactLine>
                  <FactLine label="RHVAC Misc. Ret. Lat. Credit (Lat × −0.5)" tone="pea">
                    {fmtNum(miscRetLatCredit)} Btu/h
                  </FactLine>
                </div>
              </div>
            </div>

            {/* ASHRAE 62.1 Per-Room Commercial Ventilation (Cleremont Bar 343.02 vs 350 CFM!) */}
            <div>
              <div className="r2m-kicker r2m-mb-xs">
                ASHRAE 62.1 Per-Room Ventilation · (Rp × People + Ra × Area) ÷ Ez
              </div>
              <div
                className="r2m-table-wrap"
                tabIndex={0}
                role="region"
                aria-label="ASHRAE 62.1 table"
              >
                <table className="r2m-table">
                  <thead>
                    <tr>
                      <th>Room / Space</th>
                      <th className="r2m-right">Area (sf)</th>
                      <th className="r2m-right">People</th>
                      <th className="r2m-right">Rp</th>
                      <th className="r2m-right">Ra</th>
                      <th className="r2m-right">Ez</th>
                      <th className="r2m-right">Req OA</th>
                      <th className="r2m-right">Designed</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ashrae621.map((row) => {
                      const res = evaluateAshrae621Row(row);
                      return (
                        <tr key={row.id} data-ashrae621-row={row.id}>
                          <td>
                            <div className="r2m-cell-stack">
                              <strong>{row.roomName}</strong>
                              <span className="r2m-tiny r2m-muted">{row.projectNote}</span>
                            </div>
                          </td>
                          <td className="r2m-right r2m-mono">{fmtNum(row.areaSf)}</td>
                          <td className="r2m-right">
                            <Input
                              type="number"
                              aria-label={`People ${row.roomName}`}
                              className="r2m-num-in"
                              value={row.occupancy}
                              onChange={(e) =>
                                wb.updateAshrae621(row.id, {
                                  occupancy: Math.max(0, Number(e.target.value) || 0),
                                })
                              }
                            />
                          </td>
                          <td className="r2m-right r2m-mono">{row.rpCfmPerPerson}</td>
                          <td className="r2m-right r2m-mono">{row.raCfmPerSf}</td>
                          <td className="r2m-right r2m-mono">{row.ez.toFixed(1)}</td>
                          <td className="r2m-right r2m-mono">
                            <strong>{res.actualOaReqCfm.toFixed(2)}</strong>
                          </td>
                          <td className="r2m-right">
                            <Input
                              type="number"
                              aria-label={`Designed CFM ${row.roomName}`}
                              className="r2m-num-in"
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
                              className="r2m-tag-pill"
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
            </div>
          </div>
        </section>

        {/* 3 · SAUNA & AV CLOSET WEIRD-LOAD PROPOSALS (Routed via RHVAC so NEVER double-counted!) */}
        <section className="r2m-card">
          <div className="r2m-card-head">
            <span className="r2m-kicker">
              <Sparkles size={13} /> Specialty Loads · Routed Through RHVAC Proposals (Single-Count
              Guard)
            </span>
            <span className="r2m-tiny r2m-muted">
              Workbook rules treated as attributed examples · counted once on reimport
            </span>
          </div>
          <div className="r2m-card-body r2m-two-col">
            {/* Sauna */}
            <div className="r2m-subcard">
              <div className="r2m-row-between">
                <span className="r2m-kicker">
                  <Flame size={12} /> Sauna ({sauna.roomName})
                </span>
                <span
                  className="r2m-tag-pill"
                  data-tone={
                    sauna.status === "reimported"
                      ? "done"
                      : sauna.status === "routed-to-rhvac"
                        ? "pea"
                        : undefined
                  }
                >
                  {sauna.status === "reimported"
                    ? `Counted once in ${sauna.targetUnitTag}`
                    : sauna.status === "routed-to-rhvac"
                      ? `Staged for RHVAC → ${sauna.targetUnitTag}`
                      : "Draft proposal"}
                </span>
              </div>
              <div className="r2m-inline-fields">
                <label className="r2m-field">
                  <span>Heater (kW)</span>
                  <Input
                    type="number"
                    step={0.5}
                    aria-label="Sauna heater kW"
                    value={sauna.inputKw}
                    onChange={(e) =>
                      wb.updateSauna({ inputKw: Math.max(0, Number(e.target.value) || 0) })
                    }
                  />
                </label>
                <label className="r2m-field">
                  <span>Space fraction</span>
                  <Input
                    type="number"
                    step={0.05}
                    aria-label="Sauna space heat fraction"
                    value={sauna.spaceFraction}
                    onChange={(e) =>
                      wb.updateSauna({
                        spaceFraction: Math.max(0.05, Number(e.target.value) || 0.15),
                      })
                    }
                  />
                </label>
              </div>
              <div className="r2m-mono r2m-tiny">
                {sauna.inputKw} kW × 3,412.14 × {Math.round(sauna.spaceFraction * 100)}% ={" "}
                <strong>{fmtNum(saunaRes.spaceSensibleBtu, 1)} Btu/h</strong> Misc. Return Sensible
              </div>
              <div className="r2m-row">
                {sauna.status === "draft" && (
                  <Button
                    kind="framed"
                    icon={<Send size={12} />}
                    label={`Route RHVAC proposal → ${sauna.targetUnitTag}`}
                    onPress={wb.routeSaunaToRhvac}
                  />
                )}
                {sauna.status === "routed-to-rhvac" && (
                  <Button
                    kind="commit"
                    label="Simulate RHVAC reimport (count once)"
                    onPress={wb.reimportSaunaFromRhvac}
                  />
                )}
                {sauna.status === "reimported" && (
                  <span className="r2m-tiny" data-tone="done">
                    Imported into {sauna.targetUnitTag} — locked against double-counting on next
                    paste.
                  </span>
                )}
              </div>
            </div>

            {/* AV Closet */}
            <div className="r2m-subcard">
              <div className="r2m-row-between">
                <span className="r2m-kicker">
                  <Gauge size={12} /> AV Closet ({avCloset.roomName})
                </span>
                <Button
                  kind="quiet"
                  label={avCloset.mode === "solve-load" ? "Solve Load" : "Solve CFM"}
                  onPress={() =>
                    wb.updateAvCloset({
                      mode: avCloset.mode === "solve-load" ? "solve-cfm" : "solve-load",
                    })
                  }
                />
              </div>
              <div className="r2m-inline-fields">
                <label className="r2m-field">
                  <span>Max Temp °F</span>
                  <Input
                    type="number"
                    aria-label="AV max equip temp"
                    value={avCloset.maxEquipTempF}
                    onChange={(e) =>
                      wb.updateAvCloset({ maxEquipTempF: Number(e.target.value) || 85 })
                    }
                  />
                </label>
                <label className="r2m-field">
                  <span>Room °F</span>
                  <Input
                    type="number"
                    aria-label="AV room temp"
                    value={avCloset.roomSetpointF}
                    onChange={(e) =>
                      wb.updateAvCloset({ roomSetpointF: Number(e.target.value) || 70 })
                    }
                  />
                </label>
                {avCloset.mode === "solve-load" ? (
                  <label className="r2m-field">
                    <span>CFM</span>
                    <Input
                      type="number"
                      aria-label="AV assumed CFM"
                      value={avCloset.assumedCfm}
                      onChange={(e) =>
                        wb.updateAvCloset({ assumedCfm: Math.max(0, Number(e.target.value) || 0) })
                      }
                    />
                  </label>
                ) : (
                  <label className="r2m-field">
                    <span>Heat Btu/h</span>
                    <Input
                      type="number"
                      aria-label="AV equip heat Btu/h"
                      value={avCloset.equipHeatBtu}
                      onChange={(e) =>
                        wb.updateAvCloset({
                          equipHeatBtu: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                    />
                  </label>
                )}
              </div>
              <div className="r2m-mono r2m-tiny">
                1.08 × {fmtNum(avRes.requiredCfm, 1)} CFM × {avRes.deltaT}°F ={" "}
                <strong>{fmtNum(avRes.heatBtu, 1)} Btu/h</strong>
              </div>
              <div className="r2m-row">
                {avCloset.status === "draft" && (
                  <Button
                    kind="framed"
                    icon={<Send size={12} />}
                    label={`Route RHVAC proposal → ${avCloset.targetUnitTag}`}
                    onPress={wb.routeAvClosetToRhvac}
                  />
                )}
                {avCloset.status === "routed-to-rhvac" && (
                  <Button
                    kind="commit"
                    label="Simulate RHVAC reimport (count once)"
                    onPress={wb.reimportAvClosetFromRhvac}
                  />
                )}
                {avCloset.status === "reimported" && (
                  <span className="r2m-tiny" data-tone="done">
                    Imported into {avCloset.targetUnitTag} — single-counted.
                  </span>
                )}
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* RIGHT RAIL: Printable Basis of Design + Staged Revit Parameter Write-Back Diff */}
      <aside className="r2m-issue-rail r2m-scroll" data-ground="artifact" data-scroll="">
        {/* Printable Basis of Design Sheet */}
        <section className="r2m-paper" data-ground="page">
          <div className="r2m-row-between">
            <div>
              <div className="r2m-kicker">
                <FileText size={12} /> Basis of Design · {conditions.shortLabel}
              </div>
              <h2 className="r2m-serif-title">{primaryScope.name}</h2>
            </div>
            <div className="r2m-row">
              <Button
                kind="commit"
                icon={<Printer size={12} />}
                label={copiedBod ? "Copied BoD" : "Issue / Copy BoD"}
                refusal={areaGuardBlocked ? "Resolve the 3-way Osuri area discrepancy first" : null}
                onPress={handleCopyBod}
              />
            </div>
          </div>

          {areaGuardBlocked && (
            <div className="r2m-banner" data-tone="alarm">
              <AlertTriangle size={14} />
              <div className="r2m-banner-body">
                <strong>BoD issue held:</strong> choose governing area (8,600 vs 7,596 vs 7,605 sf)
                before issuing. Equipment selections remain editable.
              </div>
            </div>
          )}

          <div className="r2m-stack-xs">
            <FactLine label="Weather station">
              {conditions.station} · {conditions.climateZone}
            </FactLine>
            <FactLine label="Summer DB → IDT">
              {conditions.coolOdtDb}°F → {conditions.coolIdtDb}/{conditions.coolIdtWb}°F
            </FactLine>
            <FactLine label="Winter → IDT">
              {conditions.heatOdtDb}°F
              {conditions.heatOdtWb !== null ? ` (${conditions.heatOdtWb}°F WB)` : ""} →{" "}
              {conditions.heatIdt}°F
            </FactLine>
            <FactLine label="Governing area / beds" tone={areaGuardBlocked ? "alarm" : undefined}>
              {fmtNum(primaryScope.areaSf)} sf · {primaryScope.bedrooms} bd
            </FactLine>
            <FactLine label="Volume / ACH50 → CFM50">
              {fmtNum(primaryScope.volumeCf)} cf · {primaryScope.ach50} → {fmtNum(cfm50)}
            </FactLine>
            <FactLine label="Ventilation governing" tone={ventCompliant ? "done" : "alarm"}>
              {governingVentCfm.toFixed(2)} req / {primaryScope.ervSupplyCfm} ERV CFM
            </FactLine>
            <FactLine label={`Peak Cool (${leafUnits.length} systems)`}>
              {fmtNum(totalNetCool)} Btu/h ({(totalNetCool / 12000).toFixed(2)} t)
            </FactLine>
            <FactLine label="Peak Heating">{fmtNum(totalHeat)} Btu/h</FactLine>
          </div>
          <p className="r2m-tiny r2m-muted">{primaryScope.envelopeSummary}</p>
        </section>

        {/* Staged Revit Parameter Write-Back Diff */}
        <section className="r2m-card">
          <div className="r2m-card-head">
            <span className="r2m-kicker">
              <ClipboardCheck size={13} /> Staged Revit Write-Back Diff ({wb.syncPlan.length})
            </span>
            <Button
              kind="commit"
              label={`Stage ${wb.syncPlan.length} diffs`}
              onPress={() => wb.commitRevitSync(wb.syncPlan.length)}
            />
          </div>
          <div className="r2m-card-body r2m-stack-sm">
            <div className="r2m-banner" data-tone="caution">
              <div className="r2m-banner-body">
                <strong>Simulated document · live Revit API proof owed</strong>
                <p>
                  <code>Space.DesignCoolingLoad</code>, <code>Space.DesignHeatingLoad</code>,{" "}
                  <code>Space.DesignSupplyAirflow</code> writability, units, grouped quantities,
                  rollback &amp; schedule readback require controlled Revit dev-session proof before
                  retiring Schedule XL ranges.
                </p>
              </div>
            </div>

            {wb.lastCommitReceipt && (
              <div className="r2m-banner" data-tone="done">
                <CheckCircle2 size={14} />
                <div className="r2m-banner-body r2m-mono">{wb.lastCommitReceipt}</div>
              </div>
            )}

            <div className="r2m-diff-list">
              {wb.syncPlan.slice(0, 12).map((row) => (
                <div key={row.id} className="r2m-diff-item">
                  <div className="r2m-row-between">
                    <span className="r2m-mono">
                      <strong>{row.elementTag}</strong> · {row.parameterName}
                    </span>
                    <span className="r2m-tag-pill">{row.targetCategory}</span>
                  </div>
                  <div className="r2m-mono r2m-tiny">
                    <ValueDiff
                      from={`${row.currentValue}${row.unit ? ` ${row.unit}` : ""}`}
                      to={`${row.stagedValue}${row.unit ? ` ${row.unit}` : ""}`}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </aside>
    </div>
  );
}
