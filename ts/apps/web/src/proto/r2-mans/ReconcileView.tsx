import { useMemo } from "react";
import { Button, Chip, Textarea } from "@pe/ui/write";
import {
  AlertTriangle,
  ArrowLeftRight,
  Boxes,
  CheckCircle2,
  ClipboardPaste,
  GitFork,
  RefreshCw,
  RotateCcw,
  Wind,
} from "lucide-react";
import { fmtNum } from "./domain";
import { useR2Mans } from "./store";

export function ReconcileView() {
  const wb = useR2Mans();

  const revitCount = wb.evaluated.filter((e) => e.unit.inRevit).length;
  const missingInRhvac = wb.evaluated.filter(
    (e) => !e.unit.inRhvac && !e.isParent && e.unit.kind !== "plant-boiler",
  ).length;
  const parsedSystems = wb.parsedRhvac.filter((r) => r.kind === "system").length;
  const parsedRooms = wb.parsedRhvac.filter((r) => r.kind === "room").length;
  const dsbUnits = wb.evaluated.filter((e) => Boolean(e.unit.dsb)).length;
  const comboAlerts = wb.evaluated.filter((e) => e.combination?.invalidated && e.isParent).length;
  const cfmDrifts = wb.evaluated.filter(
    (e) => e.airflowDeltaManJVsEquip !== null && Math.abs(e.airflowDeltaManJVsEquip) >= 5,
  ).length;
  const staleOverrides = wb.evaluated.reduce((s, e) => s + e.staleOverrideCount, 0);

  const totalTermSup = wb.fixture.rooms.reduce((s, r) => s + r.terminalSupplyCfm, 0);
  const totalManjSup = wb.fixture.rooms.reduce((s, r) => s + r.rhvacCfm, 0);

  const latestImport = wb.fixture.importHistory[0];

  // Highlight rooms where Thermal Demand vs Service Roles diverge (e.g. Suite #2 Bedroom drawing OA from ERV & returning via Hall)
  const roleSeparationRooms = useMemo(() => wb.fixture.rooms.slice(0, 10), [wb.fixture.rooms]);

  return (
    <div className="r2m-reconcile-layout" data-view-panel="reconcile">
      {/* TOP: Astra B's 4-Truth Source Strip */}
      <div className="r2m-four-truths">
        <section className="r2m-truth-card" data-ground="page">
          <div className="r2m-truth-head">
            <Boxes size={14} />
            <span>1 · Revit · modeled</span>
          </div>
          <div className="r2m-truth-val r2m-mono">{revitCount} Marks</div>
          <div className="r2m-muted">
            Revit owns placed facts: Mark, parent plant, PE_Scope, and MEP Spaces.
          </div>
          {missingInRhvac > 0 && <Chip tone="alarm">{missingInRhvac} Mark missing in RHVAC</Chip>}
        </section>

        <section className="r2m-truth-card" data-ground="page">
          <div className="r2m-truth-head">
            <ClipboardPaste size={14} />
            <span>2 · RHVAC · Manual J TSV</span>
          </div>
          <div className="r2m-truth-val r2m-mono">
            {parsedSystems} sys · {parsedRooms} rms
          </div>
          <div className="r2m-muted">
            Rev {latestImport?.revision ?? 1} ·{" "}
            <span className="r2m-mono">{latestImport?.hash ?? "seed"}</span> ·{" "}
            {wb.retainedTags.length} retained outside paste
          </div>
        </section>

        <section className="r2m-truth-card" data-ground="page">
          <div className="r2m-truth-head">
            <ArrowLeftRight size={14} />
            <span>3 · DSB · condition-corrected</span>
          </div>
          <div
            className="r2m-truth-val r2m-mono"
            data-tone={comboAlerts > 0 ? "alarm" : cfmDrifts > 0 ? "caution" : "done"}
          >
            {comboAlerts > 0
              ? `${comboAlerts} combo invalid`
              : dsbUnits > 0
                ? `${dsbUnits} DSB · ${cfmDrifts} fan Δ`
                : `${wb.fixture.catalog.length} catalog pts`}
          </div>
          <div className="r2m-muted">
            Prefers corrected DSB, then catalog. Never joins RHVAC ↔ DSB by ordinal alone.
          </div>
        </section>

        <section className="r2m-truth-card" data-ground="page">
          <div className="r2m-truth-head">
            <Wind size={14} />
            <span>4 · Air terminals · simulated</span>
          </div>
          <div
            className="r2m-truth-val r2m-mono"
            data-tone={Math.abs(totalTermSup - totalManjSup) > 40 ? "caution" : "done"}
          >
            {fmtNum(totalTermSup)} / {fmtNum(totalManjSup)} CFM
          </div>
          <div className="r2m-muted">
            {staleOverrides > 0
              ? `${staleOverrides} stale override(s) awaiting basis confirmation`
              : `${wb.fixture.rooms.length} modeled Spaces tracked by role`}
          </div>
        </section>
      </div>

      {/* Cleremont System 1 Ordinal Mismatch Proof Banner */}
      {wb.fixture.ordinalMismatch && (
        <div className="r2m-banner" data-tone="alarm" data-ordinal-mismatch="true">
          <AlertTriangle size={16} />
          <div className="r2m-banner-body">
            <strong>Ordinal-only join refused ({wb.fixture.ordinalMismatch.systemOrdinal})</strong>
            <p>
              RHVAC names <strong>{wb.fixture.ordinalMismatch.rhvacLabel}</strong> (
              {wb.fixture.ordinalMismatch.rhvacCfm} CFM), whereas hidden DSB names{" "}
              <strong>{wb.fixture.ordinalMismatch.dsbRoomName}</strong> (
              {wb.fixture.ordinalMismatch.dsbModel}, {wb.fixture.ordinalMismatch.dsbFanCfm} CFM).{" "}
              {wb.fixture.ordinalMismatch.reason}
            </p>
          </div>
        </div>
      )}

      {/* BOTTOM: Two-Column Untying-the-Knot Diff Ledger + Role Separation + TSV Import */}
      <div className="r2m-reconcile-body">
        {/* LEFT: Diff Ledger + Live RHVAC TSV Paste Deck */}
        <section className="r2m-card">
          <div className="r2m-card-head">
            <span className="r2m-kicker">
              <ArrowLeftRight size={13} /> Untying-the-Knot Diff Ledger ({wb.diffs.length})
            </span>
            <div className="r2m-row">
              <Button
                kind="framed"
                icon={<RefreshCw size={12} />}
                label="Simulate Rev B RHVAC"
                onPress={wb.loadRevBRhvac}
              />
              <Button
                kind="quiet"
                icon={<RotateCcw size={12} />}
                label="Rev A"
                onPress={wb.restoreRevARhvac}
              />
              <Button
                kind="commit"
                label={`Apply ${wb.matchedTags.length} matched`}
                refusal={wb.matchedTags.length === 0 ? "Paste at least one matched Mark" : null}
                onPress={wb.applyMatchedRhvacImport}
              />
            </div>
          </div>

          <div className="r2m-paste-deck">
            <div className="r2m-row-between">
              <span className="r2m-tiny r2m-muted">
                RHVAC Load Preview TSV clipboard (12-col or 7-col) · partial pastes preserve all
                other systems intact
              </span>
              <span className="r2m-mono r2m-tiny">
                {wb.matchedTags.length} matched · {wb.retainedTags.length} retained
              </span>
            </div>
            <Textarea
              aria-label="RHVAC Load Preview TSV paste"
              spellCheck={false}
              rows={5}
              value={wb.rhvacText}
              onChange={(e) => wb.setRhvacText(e.target.value)}
            />
          </div>

          <div
            className="r2m-table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Reconciliation discrepancy ledger"
          >
            <table className="r2m-table">
              <thead>
                <tr>
                  <th>Subject</th>
                  <th>Discrepancy</th>
                  <th>Before → After</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {wb.diffs.length === 0 ? (
                  <tr>
                    <td colSpan={4}>
                      <div className="r2m-pad r2m-row" data-tone="done">
                        <CheckCircle2 size={15} />
                        <span>
                          Zero unresolved discrepancies across Revit, RHVAC, and DSB for this paste.
                        </span>
                      </div>
                    </td>
                  </tr>
                ) : (
                  wb.diffs.map((d) => (
                    <tr key={d.id} data-diff-kind={d.kind}>
                      <td className="r2m-mono">
                        <strong>{d.subject}</strong>
                      </td>
                      <td>
                        <span className="r2m-tag-pill" data-tone={d.severity}>
                          {d.field}
                        </span>
                      </td>
                      <td>
                        <div className="r2m-cell-stack">
                          <span className="r2m-mono r2m-tiny">
                            {d.before} → <strong>{d.after}</strong>
                          </span>
                          <span className="r2m-tiny r2m-muted">{d.detail}</span>
                        </div>
                      </td>
                      <td>
                        {d.resolvableAction ? (
                          <Button
                            kind="framed"
                            label={d.resolvableAction.label}
                            onPress={() => {
                              const act = d.resolvableAction!;
                              if (act.kind === "apply-rhvac-loads") {
                                wb.applySingleRhvacLoad(act.targetTag);
                              } else if (
                                act.kind === "sync-manj-cfm" &&
                                act.numericValue !== undefined
                              ) {
                                wb.syncManjCfmToEquip(act.targetTag, act.numericValue);
                              } else if (act.kind === "verify-override" && act.overrideField) {
                                wb.verifyOverride(act.targetTag, act.overrideField);
                              } else if (act.kind === "stage-zoning-proposal" && act.roomId) {
                                wb.proposeRoomRezone(act.roomId, act.targetTag);
                                wb.setView("balance");
                              } else if (act.kind === "inspect-unit") {
                                wb.setSelectedTag(act.targetTag);
                                wb.setView("select");
                              }
                            }}
                          />
                        ) : (
                          <span className="r2m-tiny r2m-muted">Manual mapping req.</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Retained Systems Outside Partial Paste */}
          <div className="r2m-card-foot r2m-row-between">
            <span>
              <strong>
                {wb.retainedTags.length} systems outside partial paste · retained intact
              </strong>
              {wb.retainedTags.length > 0 && (
                <span className="r2m-mono r2m-muted">
                  {" "}
                  ({wb.retainedTags.slice(0, 8).join(", ")}
                  {wb.retainedTags.length > 8 ? ` +${wb.retainedTags.length - 8} more` : ""})
                </span>
              )}
            </span>
          </div>
        </section>

        {/* RIGHT: Separating Thermal Demand vs. Service Roles + Import History */}
        <section className="r2m-card">
          <div className="r2m-card-head">
            <span className="r2m-kicker">
              <GitFork size={13} /> Thermal Demand vs. Service Roles
            </span>
            <span className="r2m-tiny r2m-muted">
              A bedroom can draw supply from one unit, OA from an ERV, and return through a hall
            </span>
          </div>

          <div
            className="r2m-table-wrap r2m-table-wrap-cells"
            tabIndex={0}
            role="region"
            aria-label="Thermal demand versus service role separation table"
          >
            <table className="r2m-table">
              <thead>
                <tr>
                  <th>Space</th>
                  <th>Demand Zone</th>
                  <th>Supply</th>
                  <th>Outdoor Air</th>
                  <th>Return / Exhaust Path</th>
                </tr>
              </thead>
              <tbody>
                {roleSeparationRooms.map((r) => {
                  const multiSource =
                    r.oaSourceTag.toLowerCase().includes("erv") ||
                    r.returnPathTag.toLowerCase().includes("hall") ||
                    r.returnPathTag.toLowerCase().includes("transfer");
                  return (
                    <tr
                      key={r.id}
                      onClick={() => {
                        wb.setBalanceSystemTag(r.revitSystemTag);
                        wb.setSelectedRoomId(r.id);
                        wb.setView("balance");
                      }}
                    >
                      <td>
                        <strong className="r2m-mono">{r.revitNumber}</strong> {r.revitName}
                      </td>
                      <td className="r2m-mono">
                        <span>{r.revitSystemTag}</span>
                        {r.revitSystemTag !== r.rhvacSystemTag && (
                          <span data-tone="caution"> ↔ {r.rhvacSystemTag}</span>
                        )}
                      </td>
                      <td className="r2m-mono">
                        {r.supplySourceTag} ({r.terminalSupplyCfm})
                      </td>
                      <td>
                        <span
                          className={multiSource ? "r2m-tag-pill" : undefined}
                          data-tone={multiSource ? "pea" : undefined}
                        >
                          {r.oaSourceTag}
                          {r.oaSupplyCfm > 0 ? ` · ${r.oaSupplyCfm}` : ""}
                        </span>
                      </td>
                      <td className="r2m-muted">{r.returnPathTag}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="r2m-import-log">
            <div className="r2m-kicker">Import Lineage (Hashed Load Previews)</div>
            {wb.fixture.importHistory.map((h) => (
              <div key={`${h.revision}-${h.hash}`} className="r2m-row-between r2m-tiny">
                <span className="r2m-mono">
                  <strong>Rev {h.revision}</strong> · {h.hash} · {h.parserVersion}
                </span>
                <span className="r2m-muted">{h.summary}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
