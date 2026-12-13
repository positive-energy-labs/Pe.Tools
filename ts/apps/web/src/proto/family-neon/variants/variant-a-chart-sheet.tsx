/**
 * Variant A — Chart & Sheet (Unified Scope-Adaptive Workbench)
 *
 * Structural thesis: One unified Family Foundry route whose scope bar shifts seamlessly between
 * `One Family (.rfa)` and `Project Fleet (56 loaded)`. Table-is-the-product (`@pe/ui/grid`) holds
 * the primary left/center pane; a collapsible right rail holds Cut-Sheet PDF OCR/bboxes, live
 * Anatomy schematic, Verification (`look` + `loadTest`), and schema-validated `JsonEditor` — or
 * the Batch Migrator patch inspector when scoped to Project Fleet.
 */
import { useMemo, useState } from "react";
import { JsonEditor } from "@pe/ui/editor";
import { Grid, type GridBand, type GridColumn } from "@pe/ui/grid";
import { Pane, Section, Split } from "@pe/ui/pane";
import { Button, Chip, Empty, Switcher } from "@pe/ui/write";
import { AnatomySchematic } from "../components/anatomy-schematic.tsx";
import { CutSheetViewer } from "../components/cut-sheet-viewer.tsx";
import {
  ArmedPlanButton,
  FamilyToggleControls,
  ProvenanceMark,
} from "../components/shared-marks.tsx";
import { VerifyPanel } from "../components/verify-panel.tsx";
import { FAMILY_JSON_SCHEMA, MIGRATOR_PRESETS } from "../fixtures/data.ts";
import type { FoundryState } from "../state.ts";
import type {
  FamilyId,
  FamilyParamDef,
  LoadedFamilyRow,
  MigratorPresetId,
  ParamRole,
} from "../types.ts";

type ScopeMode = "single" | "fleet";
type RightTab = "pdf" | "anatomy" | "verify" | "json";

const ROLE_FILTERS: readonly { id: "all" | ParamRole; label: string }[] = [
  { id: "all", label: "All" },
  { id: "dimensions", label: "Dims" },
  { id: "connectors", label: "Conn" },
  { id: "electrical", label: "Elec" },
  { id: "toggles", label: "Toggles" },
  { id: "clearances", label: "Clear" },
  { id: "mechanical", label: "Mech" },
];

export function VariantAChartSheet({ state }: { readonly state: FoundryState }) {
  const [scope, setScope] = useState<ScopeMode>("single");
  const [rightTab, setRightTab] = useState<RightTab>("pdf");
  const [roleFilter, setRoleFilter] = useState<"all" | ParamRole>("all");
  const [search, setSearch] = useState("");
  const [landedCell, setLandedCell] = useState<{ rowId: string; columnKey: string } | null>(null);
  const [fleetSearch, setFleetSearch] = useState("");
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const { family } = state;

  // Filtered parameters for single-family matrix
  const visibleParams = useMemo(() => {
    const q = search.trim().toLowerCase();
    return family.params.filter((p) => {
      if (roleFilter !== "all" && p.role !== roleFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.tooltip?.toLowerCase().includes(q) ?? false) ||
        p.provenance.summary.toLowerCase().includes(q)
      );
    });
  }, [family.params, roleFilter, search]);

  // Single-family @pe/ui/grid columns: pinned Parameter + Provenance + Types
  const singleColumns = useMemo<readonly GridColumn<FamilyParamDef>[]>(() => {
    const pinned: GridColumn<FamilyParamDef>[] = [
      {
        key: "__param",
        label: `Parameter (${visibleParams.length})`,
        width: 224,
        pinned: true,
        editable: false,
      },
      {
        key: "__prov",
        label: "Source / Wiring",
        width: 148,
        pinned: true,
        editable: false,
      },
    ];
    const typeCols: GridColumn<FamilyParamDef>[] = family.types.map((t) => ({
      key: t,
      label: t,
      width: family.id === "cap-ahu-horizontal" ? 136 : 96,
      kind: "number",
      editable: true,
    }));
    return [...pinned, ...typeCols];
  }, [family.id, family.types, visibleParams.length]);

  const singleBands = useMemo<readonly GridBand[]>(() => {
    return [
      {
        key: "band-types",
        from: 2,
        to: singleColumns.length - 1,
        node: (
          <span className="caps text-ink-2">
            {family.shortName} · {family.types.length} Family Types (click cell or type to stage ·
            Arrow/Tab/Ctrl+C/V)
          </span>
        ),
      },
    ];
  }, [family.shortName, family.types.length, singleColumns.length]);

  // Filtered fleet rows
  const visibleFleetRows = useMemo(() => {
    const q = fleetSearch.trim().toLowerCase();
    return state.fleetRows.filter((r) => {
      if (
        !r.presetIds.includes(state.activeMigratorPreset) &&
        state.activeMigratorPreset !== "BASE"
      ) {
        // Always include all when BASE is selected, else filter to preset cohort
        return false;
      }
      if (!q) return true;
      return r.name.toLowerCase().includes(q) || r.vendor.toLowerCase().includes(q);
    });
  }, [fleetSearch, state.activeMigratorPreset, state.fleetRows]);

  const fleetColumns = useMemo<readonly GridColumn<LoadedFamilyRow>[]>(
    () => [
      {
        key: "__family",
        label: `Loaded Family (${visibleFleetRows.length})`,
        width: 256,
        pinned: true,
        editable: false,
      },
      { key: "__status", label: "Plan / Disk", width: 136, pinned: true, editable: false },
      { key: "PE_G___TagInstance", label: "Tag", width: 78, editable: true },
      { key: "PE_E___Voltage", label: "Voltage", width: 84, kind: "number", editable: true },
      { key: "PE_E___MCA", label: "MCA", width: 82, kind: "number", editable: true },
      {
        key: "PE_E___NumberOfPoles",
        label: "Poles (ƒx)",
        width: 86,
        kind: "number",
        editable: true,
      },
      {
        key: "PE_E___ApparentPower",
        label: "Apparent VA (ƒx)",
        width: 112,
        kind: "number",
        editable: true,
      },
      { key: "PE_M_Fan_AirFlow", label: "AirFlow", width: 96, kind: "number", editable: true },
    ],
    [visibleFleetRows.length],
  );

  const fleetBands = useMemo<readonly GridBand[]>(
    () => [
      {
        key: "fleet-elec",
        from: 2,
        to: 7,
        node: (
          <span className="caps text-ink-2">
            Surgical Project Parameter Values (Loaded in .rvt)
          </span>
        ),
      },
    ],
    [],
  );

  const activePreset = MIGRATOR_PRESETS[state.activeMigratorPreset];
  const fleetRefused = visibleFleetRows.filter(
    (r) => r.patchPlan.status === "refused" || r.patchPlan.status === "drift-blocked",
  );

  return (
    <div className="proto-family-root">
      {/* Situation Rail (Doctrine P2: one place for scope + armed actions) */}
      <header className="proto-strip justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Switcher
            label="Foundry scope"
            value={scope}
            options={[
              { value: "single", label: "One Family (.rfa)" },
              { value: "fleet", label: `Project Fleet (${state.fleetRows.length})` },
            ]}
            onChange={setScope}
          />
          {scope === "single" ? (
            <Switcher
              label="Active family"
              value={state.activeFamilyId}
              options={[
                { value: "magic-aire-hcb", label: "MagicAire HCB (8 types)" },
                { value: "cap-ahu-horizontal", label: "CAP Horizontal AHU (13 types)" },
              ]}
              onChange={(v) => {
                state.setActiveFamilyId(v as FamilyId);
                if (v === "cap-ahu-horizontal" && rightTab === "pdf") setRightTab("anatomy");
              }}
            />
          ) : (
            <Switcher
              label="Migrator preset"
              value={state.activeMigratorPreset}
              options={[
                { value: "HP", label: "HP.json · 42 Heat Pumps" },
                { value: "Fan", label: "Fan.json · 12 Fans" },
                { value: "BASE", label: "BASE.json · All 56" },
              ]}
              onChange={(v) => state.selectPresetScope(v as MigratorPresetId)}
            />
          )}
          <span className="font-mono text-small text-ink-2">
            {scope === "single"
              ? `${family.params.length} params · ${family.connectors.length} conn · ${family.forms.length} forms`
              : `${visibleFleetRows.length} in cohort · ${fleetRefused.length} held`}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {statusNote && (
            <span className="font-mono text-small" data-tone="done">
              {statusNote}
            </span>
          )}
          {scope === "single" && state.driftForActiveFamily.length > 0 && (
            <Chip tone="alarm">{state.driftForActiveFamily.length} Revit drift</Chip>
          )}
          <ArmedPlanButton
            state={state}
            mode={scope === "single" ? "single" : "fleet-batch"}
            onApplied={(rcpt) => setStatusNote(rcpt.summary)}
          />
        </div>
      </header>

      {/* Main Split: Primary Grid Sheet (start) + Collapsible Evidence/Foundry Rail (end) */}
      <Split
        id="proto-family-a-split"
        axis="row"
        sized={{ side: "end", px: 470, max: 680 }}
        startSide={{ floor: 420 }}
        endSide={{ floor: 320, fold: scope === "single" ? "Evidence & Anatomy" : "Migrator Patch" }}
        start={
          scope === "single" ? (
            <Pane
              id="a-single-grid"
              title={`${family.name}`}
              body="flush"
              scroll="clip"
              actions={
                <div className="flex items-center gap-1.5">
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter params…"
                    aria-label="Filter family parameters"
                    data-control
                    className="w-36"
                  />
                  {ROLE_FILTERS.map((rf) => (
                    <button
                      key={rf.id}
                      type="button"
                      aria-pressed={roleFilter === rf.id}
                      onClick={() => setRoleFilter(rf.id)}
                      className="cursor-pointer rounded-(--radius) border border-line px-1.5 py-0.5 text-small hover:bg-(--hover)"
                    >
                      {rf.label}
                    </button>
                  ))}
                </div>
              }
            >
              <Grid
                columns={singleColumns}
                bands={singleBands}
                rows={visibleParams}
                getRowId={(r) => r.name}
                refusal={state.gridRefusal}
                landed={landedCell}
                height="100%"
                ariaLabel={`${family.name} parameter matrix`}
                onCommit={(edits) => state.commitFamilyGridEdits(edits, false)}
                onActiveCellChange={(active) => {
                  if (!active) return;
                  state.jumpToParamAndCitation(active.row.name);
                  if (active.column.key !== "__param" && active.column.key !== "__prov") {
                    state.setActiveType(active.column.key);
                  }
                }}
                getCell={(row, col) => {
                  if (col.key === "__param") {
                    return {
                      value: row.name,
                      editable: false,
                      hint: [
                        row.shared ? `Shared (${row.sharedGuid?.slice(0, 8)}…)` : "Family param",
                        row.isInstance ? "Instance" : "Type",
                        row.formula ? `ƒx: ${row.formula}` : null,
                        row.tooltip,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                      trail: (
                        <span className="inline-flex items-center gap-1">
                          {row.formula && <Chip>ƒx</Chip>}
                          {row.isInstance && <Chip>inst</Chip>}
                          {row.drivesConnectors.length > 0 && (
                            <Chip tone="pea" hint={`Drives: ${row.drivesConnectors.join(", ")}`}>
                              ⚡{row.drivesConnectors.length}
                            </Chip>
                          )}
                        </span>
                      ),
                    };
                  }
                  if (col.key === "__prov") {
                    const kind = state.getProvenanceKind(family.id, row.name);
                    return {
                      value: "",
                      editable: false,
                      trail: (
                        <ProvenanceMark
                          kind={kind}
                          label={row.provenance.summary.slice(0, 18)}
                          hint={
                            row.provenance.estimateReason ??
                            row.provenance.formulaSource ??
                            row.provenance.summary
                          }
                          onClick={
                            row.provenance.citationId
                              ? () => {
                                  state.jumpToParamAndCitation(row.name, row.provenance.citationId);
                                  setRightTab("pdf");
                                }
                              : undefined
                          }
                        />
                      ),
                    };
                  }
                  const val = state.getEffectiveValue(family.id, row.name, col.key);
                  const staged = state.getStagedEdit(family.id, row.name, col.key);
                  const drift = state.getDrift(family.id, row.name, col.key);
                  return {
                    value: row.formula && !val ? `= ${row.formula.slice(0, 14)}…` : val,
                    editable: true,
                    stagedBy: staged?.stagedBy,
                    drift: drift ? { value: drift.revitValue, holder: drift.holder } : null,
                    hint: staged?.note ?? row.formula ?? row.provenance.summary,
                  };
                }}
                empty={
                  <Empty story="filter" exit="Clear the search box or switch role back to All.">
                    No parameters match “{search || roleFilter}”.
                  </Empty>
                }
              />
            </Pane>
          ) : (
            <Pane
              id="a-fleet-grid"
              title={`Project Loaded Families · ${activePreset.fileName}`}
              body="flush"
              scroll="clip"
              actions={
                <input
                  type="search"
                  value={fleetSearch}
                  onChange={(e) => setFleetSearch(e.target.value)}
                  placeholder="Filter loaded families…"
                  aria-label="Filter loaded families"
                  data-control
                  className="w-48"
                />
              }
            >
              <Grid
                columns={fleetColumns}
                bands={fleetBands}
                rows={visibleFleetRows}
                getRowId={(r) => r.id}
                refusal={state.fleetRefusal}
                height="100%"
                ariaLabel="Project loaded families surgical parameter grid"
                onCommit={(edits) => state.commitFleetGridEdits(edits)}
                getCell={(row, col) => {
                  if (col.key === "__family") {
                    return {
                      value: row.name,
                      editable: false,
                      hint: `${row.vendor} · ${row.typeCount} types · ${row.placedCount} placed`,
                      trail: row.linkedFoundryId ? (
                        <button
                          type="button"
                          onClick={() => {
                            state.setActiveFamilyId(row.linkedFoundryId!);
                            setScope("single");
                          }}
                          className="cursor-pointer font-mono text-small underline"
                        >
                          open ↗
                        </button>
                      ) : undefined,
                    };
                  }
                  if (col.key === "__status") {
                    const st = row.patchPlan.status;
                    return {
                      value: "",
                      editable: false,
                      trail: (
                        <span className="inline-flex items-center gap-1">
                          <Chip
                            tone={
                              st === "converged"
                                ? "done"
                                : st === "refused"
                                  ? "alarm"
                                  : st === "drift-blocked"
                                    ? "caution"
                                    : undefined
                            }
                            hint={row.patchPlan.refusalReason}
                          >
                            {st === "ready" ? `+${row.patchPlan.addParams}p` : st}
                          </Chip>
                          {row.diskDrift !== "synced" && (
                            <Chip
                              dashed
                              tone="caution"
                              hint="Loaded family in .rvt differs from .rfa on disk"
                            >
                              {row.diskDrift === "project-override" ? "≠disk" : "no .rfa"}
                            </Chip>
                          )}
                        </span>
                      ),
                    };
                  }
                  const key = `${row.id}::${col.key}`;
                  const staged = state.fleetStagedEdits[key];
                  const baseVal = row.values[col.key as keyof LoadedFamilyRow["values"]];
                  return {
                    value: staged?.value ?? baseVal,
                    stagedBy: staged?.stagedBy,
                    editable: true,
                    drift:
                      row.patchPlan.status === "drift-blocked" && col.key === "PE_E___MCA"
                        ? { value: "42.0 A", holder: "Revit (.rvt)" }
                        : null,
                  };
                }}
              />
            </Pane>
          )
        }
        end={
          scope === "single" ? (
            <Pane
              id="a-evidence"
              title="Inspector"
              body={rightTab === "pdf" || rightTab === "json" ? "flush" : "inset"}
              scroll={rightTab === "pdf" || rightTab === "json" ? "clip" : "auto"}
              actions={
                <Switcher
                  label="Evidence panel"
                  value={rightTab}
                  options={[
                    { value: "pdf", label: "Cut-Sheet" },
                    { value: "anatomy", label: "Anatomy" },
                    { value: "verify", label: "Verify" },
                    { value: "json", label: "Spec JSON" },
                  ]}
                  onChange={(v) => setRightTab(v as RightTab)}
                />
              }
            >
              {rightTab === "pdf" &&
                (family.hasPdfImages ? (
                  <CutSheetViewer
                    page={state.activePdfPage}
                    onPageChange={state.setActivePdfPage}
                    selectedCitationId={state.selectedCitationId}
                    compact
                    onSelectCitation={(cit) => {
                      state.setSelectedCitationId(cit.id);
                      const matchingParam = family.params.find(
                        (p) => p.provenance.citationId === cit.id,
                      );
                      if (matchingParam) {
                        state.setSelectedParam(matchingParam.name);
                        setLandedCell({ rowId: matchingParam.name, columnKey: state.activeType });
                      }
                    }}
                  />
                ) : (
                  <div className="p-gutter">
                    <Section label="Submittal Citations · CAP 3230 R-1">
                      <p className="mb-2 text-ink-2">
                        PDF renders are mounted for MagicAire HCB (`page-6.jpg`, `page-7.jpg`). For
                        CAP Horizontal AHU, all 12 modular discharge ratios are documented from
                        `ESTIMATES.md` vs `3230 p.12`:
                      </p>
                      <div className="divide-y divide-line border border-line bg-(--page)">
                        {family.params
                          .filter(
                            (p) =>
                              p.provenance.kind === "estimated" || p.provenance.kind === "cited",
                          )
                          .slice(0, 14)
                          .map((p) => (
                            <div
                              key={p.name}
                              className="flex items-center justify-between gap-2 px-2 py-1"
                            >
                              <button
                                type="button"
                                className="min-w-0 truncate text-start font-mono hover:underline"
                                onClick={() =>
                                  setLandedCell({ rowId: p.name, columnKey: state.activeType })
                                }
                              >
                                {p.name}
                              </button>
                              <ProvenanceMark
                                kind={state.getProvenanceKind(family.id, p.name)}
                                label={
                                  p.provenance.kind === "estimated" ? "ESTIMATED" : "3230 p.12"
                                }
                              />
                            </div>
                          ))}
                      </div>
                    </Section>
                  </div>
                ))}

              {rightTab === "anatomy" && (
                <div className="grid gap-3">
                  <div className="border border-line bg-(--artifact) p-2">
                    <FamilyToggleControls state={state} />
                  </div>
                  <AnatomySchematic
                    family={family}
                    activeType={state.activeType}
                    getValue={(p) => state.getEffectiveValue(family.id, p, state.activeType)}
                    toggles={state.toggles}
                    selection={state.anatomySelection}
                    onSelect={(sel) => {
                      state.setAnatomySelection(sel);
                      if (sel.relatedParams[0]) {
                        setLandedCell({
                          rowId: sel.relatedParams[0],
                          columnKey: state.activeType,
                        });
                      }
                    }}
                    viewMode="compact"
                  />
                  <Section
                    label={`MEP Connectors (${family.connectors.length})`}
                    aside={<span className="font-mono text-ink-2">click to land</span>}
                  >
                    <div className="divide-y divide-line border border-line bg-(--page)">
                      {family.connectors.map((c) => (
                        <div
                          key={c.id}
                          data-damage={c.hazard ? "" : undefined}
                          className="grid gap-0.5 px-2 py-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-strong">{c.id}</span>
                            <span className="font-mono text-ink-2">
                              {c.domain} · {c.systemType}
                            </span>
                          </div>
                          <div className="text-ink-2">
                            Host: <span className="font-mono">{c.hostPlane}</span>
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {Object.entries(c.wiredParams).map(([slot, param]) => (
                              <button
                                key={slot}
                                type="button"
                                onClick={() =>
                                  setLandedCell({ rowId: param, columnKey: state.activeType })
                                }
                                className="cursor-pointer rounded-(--radius) border border-line px-1 font-mono text-small hover:bg-(--hover)"
                              >
                                {slot}→{param}
                              </button>
                            ))}
                          </div>
                          {c.hazard && (
                            <p className="text-small" data-tone="alarm">
                              {c.hazard}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </Section>
                </div>
              )}

              {rightTab === "verify" && <VerifyPanel state={state} />}

              {rightTab === "json" && (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div
                    data-ground="recess"
                    className="flex items-center justify-between border-b border-line px-gutter py-1 font-mono text-small text-ink-2"
                  >
                    <span>family.json · Schema-validated (Ajv + CM6)</span>
                    <span>{state.currentPlanHash}</span>
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto p-1">
                    <JsonEditor
                      value={state.specJsonDraft}
                      onChange={state.setSpecJsonDraft}
                      schema={FAMILY_JSON_SCHEMA}
                      aria-label="Family Foundry spec JSON editor"
                      className="h-full"
                    />
                  </div>
                </div>
              )}
            </Pane>
          ) : (
            <Pane id="a-migrator" title={`Batch Patch · ${activePreset.fileName}`}>
              <div className="grid gap-3">
                <p className="text-ink-2">{activePreset.description}</p>
                <Section label="Pipeline Stages">
                  <div className="divide-y divide-line border border-line bg-(--page)">
                    {activePreset.steps.map((st) => (
                      <div key={st.id} className="flex items-start justify-between gap-2 px-2 py-1">
                        <div className="min-w-0">
                          <span className="font-mono font-strong">{st.stage}</span>{" "}
                          <span>{st.summary}</span>
                          <div className="text-ink-2">{st.detail}</div>
                        </div>
                        <Chip tone={st.enabled ? "done" : undefined}>
                          {st.enabled ? "ON" : "OFF"}
                        </Chip>
                      </div>
                    ))}
                  </div>
                </Section>

                {fleetRefused.length > 0 && (
                  <Section label={`Blocked / Refused (${fleetRefused.length})`}>
                    <div className="divide-y divide-line border border-line bg-(--page)">
                      {fleetRefused.map((r) => (
                        <div
                          key={r.id}
                          data-damage={r.patchPlan.status === "refused" ? "" : undefined}
                          className="grid gap-1 px-2 py-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-strong">{r.name}</span>
                            {r.patchPlan.status === "drift-blocked" ? (
                              <Button
                                kind="framed"
                                label="Re-plan"
                                onPress={() => state.rePlanDriftedFamily(r.id)}
                              />
                            ) : (
                              <Chip tone="alarm">REFUSED</Chip>
                            )}
                          </div>
                          <p className="text-ink-2">{r.patchPlan.refusalReason}</p>
                        </div>
                      ))}
                    </div>
                  </Section>
                )}

                <Section label="Recent Batch Receipts">
                  <div className="divide-y divide-line border border-line bg-(--page)">
                    {state.receipts.slice(0, 4).map((r) => (
                      <div key={r.id} className="px-2 py-1">
                        <div className="flex justify-between font-mono text-small text-ink-2">
                          <span>{r.timestamp}</span>
                          <span>{r.planHash}</span>
                        </div>
                        <div>{r.summary}</div>
                      </div>
                    ))}
                  </div>
                </Section>
              </div>
            </Pane>
          )
        }
      />
    </div>
  );
}
