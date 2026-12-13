/**
 * Variant C — Cut-Sheet Desk (PDF-First Submittal Extraction & Provenance Workbench)
 *
 * Structural thesis: For MEP engineers, the manufacturer submittal PDF is the source of truth
 * and Revit is the downstream compiler. The annotated submittal (`page-6.jpg`, `page-7.jpg` with
 * real LlamaParse bboxes + Letter Collision Guard) stays permanently open on the left half like a
 * drafting desk, while the right half drives Pea's Extraction Audit Queue, bidirectional linked
 * parameter grid, `look`/`loadTest` build verification, and project fleet rollout.
 */
import { useMemo, useState } from "react";
import { JsonEditor } from "@pe/ui/editor";
import { Grid, type GridColumn } from "@pe/ui/grid";
import { Pane, Section, Split } from "@pe/ui/pane";
import { Button, Chip, Switcher, ValueDiff } from "@pe/ui/write";
import { CutSheetViewer } from "../components/cut-sheet-viewer.tsx";
import { ArmedPlanButton, ProvenanceMark } from "../components/shared-marks.tsx";
import { VerifyPanel } from "../components/verify-panel.tsx";
import { FAMILY_JSON_SCHEMA, HCB_CITATIONS, MIGRATOR_PRESETS } from "../fixtures/data.ts";
import type { FoundryState } from "../state.ts";
import type { FamilyParamDef, MigratorPresetId } from "../types.ts";

type DeskTab = "audit" | "matrix" | "verify" | "fleet";

export function VariantCCutSheetDesk({ state }: { readonly state: FoundryState }) {
  const [tab, setTab] = useState<DeskTab>("audit");
  const [showJsonInVerify, setShowJsonInVerify] = useState(false);
  const [landedCell, setLandedCell] = useState<{ rowId: string; columnKey: string } | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  // Variant C centers on MagicAire HCB because its real submittal pages (p.6 & p.7) are loaded.
  const hcb = state.activeFamilyId === "magic-aire-hcb" ? state.family : state.family;
  const isHcb = state.activeFamilyId === "magic-aire-hcb";

  // Provenance telemetry counts across parameters
  const telemetry = useMemo(() => {
    let cited = 0;
    let derived = 0;
    let estimated = 0;
    let ungrounded = 0;
    for (const p of hcb.params) {
      const k = state.getProvenanceKind(hcb.id, p.name);
      if (k === "cited") cited++;
      else if (k === "derived") derived++;
      else if (k === "estimated") estimated++;
      else ungrounded++;
    }
    const pendingPea = state.proposals.filter((pr) => pr.status === "pending").length;
    return { cited, derived, estimated, ungrounded, pendingPea };
  }, [hcb.id, hcb.params, state]);

  const matrixCols = useMemo<readonly GridColumn<FamilyParamDef>[]>(
    () => [
      { key: "__param", label: "Parameter", width: 205, pinned: true, editable: false },
      { key: "__source", label: "PDF Ref", width: 120, pinned: true, editable: false },
      ...hcb.types.map((t) => ({
        key: t,
        label: t,
        width: 88,
        kind: "number" as const,
        editable: true,
      })),
    ],
    [hcb.types],
  );

  const acceptAllCited = () => {
    for (const pr of state.proposals) {
      if (pr.status === "pending" && pr.confidence === "high") {
        state.resolveProposal(pr.id, "accepted");
      }
    }
    setBanner("Accepted all high-confidence PDF-cited Pea proposals into staged Work.");
  };

  const activePreset = MIGRATOR_PRESETS[state.activeMigratorPreset];
  const fleetSubset = useMemo(
    () =>
      state.activeMigratorPreset === "BASE"
        ? state.fleetRows
        : state.fleetRows.filter((r) => r.presetIds.includes(state.activeMigratorPreset)),
    [state.activeMigratorPreset, state.fleetRows],
  );

  return (
    <div className="proto-family-root">
      {/* Top Situation & Provenance Telemetry Strip */}
      <header className="proto-strip justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-strong">Cut-Sheet Provenance Desk</span>
          <span className="text-ink-mute">›</span>
          <span className="font-mono">{hcb.shortName}</span>
          {!isHcb && (
            <Button
              kind="framed"
              label="Switch to MagicAire HCB (PDF mounted)"
              onPress={() => state.setActiveFamilyId("magic-aire-hcb")}
            />
          )}
          <span className="ml-1 inline-flex items-center gap-1.5 font-mono text-small">
            <Chip tone="done">{telemetry.cited} cited</Chip>
            <Chip>{telemetry.derived} ƒx</Chip>
            <Chip tone="caution" dashed>
              {telemetry.estimated} est
            </Chip>
            <Chip tone={telemetry.ungrounded > 0 ? "alarm" : undefined}>
              {telemetry.ungrounded} ungrounded
            </Chip>
            <Chip tone="pea">{telemetry.pendingPea} pea pending</Chip>
          </span>
        </div>

        <div className="flex items-center gap-2">
          {banner && (
            <span className="font-mono text-small" data-tone="done">
              {banner}
            </span>
          )}
          <ArmedPlanButton
            state={state}
            mode={tab === "fleet" ? "fleet-batch" : "single"}
            onApplied={(rcpt) => setBanner(rcpt.summary)}
          />
        </div>
      </header>

      {/* Permanent 50/50 Split: Cut-Sheet Evidence (Left) <-> Audit/Matrix/Verify/Fleet (Right) */}
      <Split
        id="proto-family-c-desk"
        axis="row"
        sized={{ side: "start", px: 640, max: 900 }}
        startSide={{ floor: 380, fold: "Submittal PDF" }}
        endSide={{ floor: 420 }}
        start={
          <Pane
            id="c-pdf-desk"
            title="Submittal Evidence · HCB-Submittal.pdf (LlamaParse OCR)"
            body="flush"
            scroll="clip"
          >
            <CutSheetViewer
              page={state.activePdfPage}
              onPageChange={state.setActivePdfPage}
              selectedCitationId={state.selectedCitationId}
              showCollisionBar
              onSelectCitation={(cit) => {
                state.setSelectedCitationId(cit.id);
                const hit = hcb.params.find((p) => p.provenance.citationId === cit.id);
                if (hit) {
                  state.setSelectedParam(hit.name);
                  setLandedCell({ rowId: hit.name, columnKey: "HCB 30" });
                }
              }}
            />
          </Pane>
        }
        end={
          <Pane
            id="c-workbench"
            title={
              tab === "audit"
                ? "Pea Extraction Audit Queue"
                : tab === "matrix"
                  ? `Linked Type Matrix · ${hcb.shortName}`
                  : tab === "verify"
                    ? "Build, Look & Spec JSON"
                    : `Project Fleet Rollout · ${activePreset.fileName}`
            }
            body={tab === "matrix" ? "flush" : "inset"}
            scroll={tab === "matrix" ? "clip" : "auto"}
            actions={
              <Switcher
                label="Desk mode"
                value={tab}
                options={[
                  { value: "audit", label: `Audit (${telemetry.pendingPea})` },
                  { value: "matrix", label: "Matrix" },
                  { value: "verify", label: "Build & Look" },
                  { value: "fleet", label: "Fleet" },
                ]}
                onChange={(v) => setTab(v as DeskTab)}
              />
            }
          >
            {/* MODE 1: Pea Extraction Audit Queue */}
            {tab === "audit" && (
              <div className="grid gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border border-line bg-(--artifact) px-2.5 py-1.5">
                  <div className="text-small">
                    <span data-tone="pea" className="font-mono font-strong">
                      pea
                    </span>{" "}
                    parsed 13 pages (97 LlamaParse blocks) and staged 5 dimensional corrections for{" "}
                    <span className="font-mono font-strong">HCB 30</span>. Click any item to
                    spotlight its PDF region on the left.
                  </div>
                  <Button
                    kind="commit"
                    label="Accept Cited Proposals"
                    refusal={
                      state.proposals.some((p) => p.status === "pending" && p.confidence === "high")
                        ? null
                        : "All cited proposals already resolved"
                    }
                    onPress={acceptAllCited}
                  />
                </div>

                <div className="divide-y divide-line border border-line bg-(--page)">
                  {state.proposals.map((prop) => {
                    const isFocused = state.selectedCitationId === prop.citationId;
                    const cit = HCB_CITATIONS.find((c) => c.id === prop.citationId);
                    return (
                      <div
                        key={prop.id}
                        aria-selected={isFocused}
                        onClick={() => {
                          if (prop.citationId) {
                            state.jumpToParamAndCitation(prop.paramName, prop.citationId);
                          }
                        }}
                        className="grid cursor-pointer gap-1.5 p-2.5 hover:bg-(--hover)"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-strong">{prop.paramName}</span>
                            <span className="font-mono text-small text-ink-2">
                              [{prop.typeName}]
                            </span>
                            <ProvenanceMark
                              kind={
                                prop.status === "flagged-estimated"
                                  ? "estimated"
                                  : prop.provenanceKind
                              }
                              label={
                                cit
                                  ? `p.${cit.page}${cit.letter ? `·${cit.letter}` : ""}`
                                  : prop.provenanceKind.toUpperCase()
                              }
                            />
                          </div>
                          <div className="font-mono text-small">
                            <ValueDiff from={prop.currentValue} to={prop.proposedValue} />
                          </div>
                        </div>

                        <p className="text-small text-ink-2">{prop.rationale}</p>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                          <span className="font-mono text-small">
                            Status:{" "}
                            <span
                              data-tone={
                                prop.status === "accepted"
                                  ? "done"
                                  : prop.status === "flagged-estimated"
                                    ? "caution"
                                    : prop.status === "pending"
                                      ? "pea"
                                      : undefined
                              }
                            >
                              {prop.status}
                            </span>
                          </span>
                          <div
                            className="flex items-center gap-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Button
                              kind={prop.status === "accepted" ? "framed" : "commit"}
                              label="Accept"
                              onPress={() => state.resolveProposal(prop.id, "accepted")}
                            />
                            <Button
                              kind="framed"
                              label="Flag Estimated"
                              onPress={() => state.resolveProposal(prop.id, "flagged-estimated")}
                            />
                            <Button
                              kind="quiet"
                              label="Dismiss"
                              onPress={() => state.resolveProposal(prop.id, "dismissed")}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Ungrounded Parameters Watchlist */}
                <Section label="Ungrounded / Missing Submittal Values">
                  <div className="divide-y divide-line border border-line bg-(--page)">
                    {hcb.params
                      .filter((p) => state.getProvenanceKind(hcb.id, p.name) === "ungrounded")
                      .slice(0, 6)
                      .map((p) => (
                        <div
                          key={p.name}
                          data-damage=""
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                        >
                          <div>
                            <span className="font-mono font-strong">{p.name}</span>
                            <span className="ml-2 text-small text-ink-2">
                              {p.provenance.summary}
                            </span>
                          </div>
                          <Button
                            kind="quiet"
                            label="Edit in Matrix →"
                            onPress={() => {
                              setLandedCell({ rowId: p.name, columnKey: "HCB 30" });
                              setTab("matrix");
                            }}
                          />
                        </div>
                      ))}
                  </div>
                </Section>
              </div>
            )}

            {/* MODE 2: Bidirectional Linked Parameter Matrix */}
            {tab === "matrix" && (
              <Grid
                columns={matrixCols}
                rows={hcb.params}
                getRowId={(r) => r.name}
                landed={landedCell}
                refusal={state.gridRefusal}
                height="100%"
                ariaLabel="Cut-sheet linked family parameter grid"
                onCommit={(edits) => state.commitFamilyGridEdits(edits, false)}
                onActiveCellChange={(active) => {
                  if (!active) return;
                  state.jumpToParamAndCitation(active.row.name);
                  if (active.column.key !== "__param" && active.column.key !== "__source") {
                    state.setActiveType(active.column.key);
                  }
                }}
                getCell={(row, col) => {
                  if (col.key === "__param") {
                    return {
                      value: row.name,
                      editable: false,
                      hint: row.formula ?? row.tooltip,
                    };
                  }
                  if (col.key === "__source") {
                    const kind = state.getProvenanceKind(hcb.id, row.name);
                    return {
                      value: "",
                      editable: false,
                      trail: (
                        <ProvenanceMark
                          kind={kind}
                          label={row.provenance.summary.slice(0, 15)}
                          onClick={
                            row.provenance.citationId
                              ? () =>
                                  state.jumpToParamAndCitation(row.name, row.provenance.citationId)
                              : undefined
                          }
                        />
                      ),
                    };
                  }
                  const val = state.getEffectiveValue(hcb.id, row.name, col.key);
                  const staged = state.getStagedEdit(hcb.id, row.name, col.key);
                  const drift = state.getDrift(hcb.id, row.name, col.key);
                  return {
                    value: row.formula && !val ? "ƒx" : val,
                    stagedBy: staged?.stagedBy,
                    drift: drift ? { value: drift.revitValue, holder: drift.holder } : null,
                    editable: true,
                  };
                }}
              />
            )}

            {/* MODE 3: Build, Look & Spec JSON */}
            {tab === "verify" && (
              <div className="grid gap-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-small text-ink-2">
                    Plan hash {state.currentPlanHash}
                  </span>
                  <Button
                    kind="framed"
                    label={showJsonInVerify ? "Show Verification Views" : "Inspect family.json"}
                    onPress={() => setShowJsonInVerify((v) => !v)}
                  />
                </div>
                {showJsonInVerify ? (
                  <div className="h-[520px] border border-line bg-(--page)">
                    <JsonEditor
                      value={state.specJsonDraft}
                      onChange={state.setSpecJsonDraft}
                      schema={FAMILY_JSON_SCHEMA}
                      aria-label="Family JSON spec"
                      className="h-full"
                    />
                  </div>
                ) : (
                  <VerifyPanel state={state} />
                )}
              </div>
            )}

            {/* MODE 4: Project Fleet Rollout */}
            {tab === "fleet" && (
              <div className="grid gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Switcher
                    label="Migrator batch"
                    value={state.activeMigratorPreset}
                    options={[
                      { value: "HP", label: "HP.json (42)" },
                      { value: "Fan", label: "Fan.json (12)" },
                      { value: "BASE", label: "All Loaded (56)" },
                    ]}
                    onChange={(v) => state.selectPresetScope(v as MigratorPresetId)}
                  />
                  <span className="font-mono text-small text-ink-2">
                    {fleetSubset.filter((r) => r.patchPlan.status === "ready").length} ready ·{" "}
                    {fleetSubset.filter((r) => r.patchPlan.status === "converged").length} converged
                  </span>
                </div>
                <div className="divide-y divide-line border border-line bg-(--page)">
                  {fleetSubset.slice(0, 18).map((r) => (
                    <div
                      key={r.id}
                      data-damage={r.patchPlan.status === "refused" ? "" : undefined}
                      className="flex items-center justify-between gap-2 px-2 py-1.5"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono font-strong">{r.name}</div>
                        <div className="text-small text-ink-2">
                          {r.typeCount} types · {r.sharedParamCoverage}% PE_* · {r.diskDrift}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {r.patchPlan.status === "drift-blocked" && (
                          <Button
                            kind="quiet"
                            label="Re-plan"
                            onPress={() => state.rePlanDriftedFamily(r.id)}
                          />
                        )}
                        <Chip
                          tone={
                            r.patchPlan.status === "converged"
                              ? "done"
                              : r.patchPlan.status === "refused"
                                ? "alarm"
                                : r.patchPlan.status === "drift-blocked"
                                  ? "caution"
                                  : undefined
                          }
                        >
                          {r.patchPlan.status}
                        </Chip>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Pane>
        }
      />
    </div>
  );
}
