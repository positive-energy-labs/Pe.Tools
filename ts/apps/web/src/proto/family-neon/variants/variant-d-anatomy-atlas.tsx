/**
 * Variant D — Anatomy Atlas (Bold / Boundary-Pushing Concept)
 *
 * Structural thesis: Non-BIM-managers fear Revit families because Revit hides the *causal graph*
 * between physical equipment parts, reference planes, formulas, toggles, and 86 flat parameters.
 * Anatomy Atlas flips the hierarchy:
 * - **Altitude 1 (Family Blueprint):** A live parametric orthographic engineering blueprint is the
 *   primary navigation surface. Edit any dimension and the blueprint resizes live; toggle Mixing Box
 *   or CAP Discharge (K–P) and watch the hinge/nozzle move across cabinet faces with CITED (solid)
 *   vs ESTIMATED (dashed) callouts. Clicking ANY physical component slices the right-hand inspector
 *   down to the exact parameters, formulas, connectors, and PDF bboxes governing that part.
 * - **Altitude 2 (Project Fleet Atlas):** Zoom out one altitude to a railway-timetable compliance
 *   matrix across all 56 loaded `.rvt` families (`HP.json` / `Fan.json` / `BASE.json`), where clicking
 *   a family inspects its dry-run patch diff and zooming in drops straight to Altitude 1.
 */
import { useMemo, useState } from "react";
import { JsonEditor } from "@pe/ui/editor";
import { Grid, type GridColumn } from "@pe/ui/grid";
import {
  Table,
  useCollection,
  type Column as ListColumn,
  type Node as ListNode,
} from "@pe/ui/list";
import { Pane, Section, Split } from "@pe/ui/pane";
import { Drawer, DrawerClose, DrawerContent, DrawerTitle } from "@pe/ui/tactile";
import { Button, Chip, Switcher } from "@pe/ui/write";
import { AnatomySchematic } from "../components/anatomy-schematic.tsx";
import { CutSheetViewer } from "../components/cut-sheet-viewer.tsx";
import {
  ArmedPlanButton,
  FamilyToggleControls,
  ProvenanceMark,
} from "../components/shared-marks.tsx";
import { FAMILY_JSON_SCHEMA, MIGRATOR_PRESETS } from "../fixtures/data.ts";
import { DISCHARGE_OPTIONS, type FoundryState } from "../state.ts";
import type {
  AnatomySelection,
  FamilyId,
  FamilyParamDef,
  LoadedFamilyRow,
  MigratorPresetId,
} from "../types.ts";

type Altitude = "blueprint" | "fleet-atlas";

interface HotspotPreset {
  readonly id: string;
  readonly label: string;
  readonly selection: AnatomySelection;
}

export function VariantDAnatomyAtlas({ state }: { readonly state: FoundryState }) {
  const [altitude, setAltitude] = useState<Altitude>("blueprint");
  const [sliceInspectorTab, setSliceInspectorTab] = useState<"slice" | "pdf" | "json">("slice");
  const [selectedFleetRowId, setSelectedFleetRowId] = useState<string>("hp-7");
  const [verifyDrawerOpen, setVerifyDrawerOpen] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const { family, activeType } = state;
  const isHcb = family.id === "magic-aire-hcb";

  const hotspots = useMemo<readonly HotspotPreset[]>(() => {
    if (isHcb) {
      return [
        {
          id: "all",
          label: `Whole Unit (${family.params.length})`,
          selection: {
            kind: "form",
            id: "all",
            label: "Whole Unit — All Parameters",
            relatedParams: family.params.map((p) => p.name),
          },
        },
        {
          id: "cabinet",
          label: "Cabinet (A·B·C)",
          selection: {
            kind: "form",
            id: "cabinet",
            label: "Cabinet Envelope (p.6 A·B·C)",
            relatedParams: ["PE_G_Dim_Length1", "PE_G_Dim_Width1", "PE_G_Dim_Height1"],
          },
        },
        {
          id: "duct-supplyair",
          label: "Supply Duct (J·K·L·M)",
          selection: {
            kind: "connector",
            id: "duct-supplyair",
            label: "Supply Duct Connector & Collar",
            relatedParams: [
              "Supply Opening Width",
              "Supply Opening Height",
              "Supply Opening Side Offset",
              "Supply Opening Top Offset",
            ],
          },
        },
        {
          id: "mixing-box",
          label: "Mixing Box & OA",
          selection: {
            kind: "form",
            id: "mixing-box",
            label: "Mixing Box Accessory & OA Toggles",
            relatedParams: [
              "Mixing Box",
              "Mixing Box OA Top",
              "Mixing Box OA Top Shown",
              "Mixing Box OA Bottom Shown",
              "Mixing Box Length",
              "Mixing Box Width",
              "Mixing Box Height",
              "Mixing Box Duct Width",
              "Mixing Box Duct Height",
              "Return Connection Width",
              "Return Connection Height",
            ],
          },
        },
        {
          id: "electrical-powerbalanced",
          label: "Electrical & Ctrl Box",
          selection: {
            kind: "connector",
            id: "electrical-powerbalanced",
            label: "Electrical Power & Control Box",
            relatedParams: [
              "PE_E___Voltage",
              "PE_E___MCA",
              "PE_E___MOCP",
              "PE_E___NumberOfPoles",
              "PE_E___ApparentPower",
              "Control Box Width",
              "Control Box Height",
              "Control Box Depth",
              "Control Box Top Offset",
              "Control Box Side Offset",
            ],
          },
        },
        {
          id: "clearance-side-controls",
          label: "Clearances (p.7)",
          selection: {
            kind: "nested",
            id: "clearance-side-controls",
            label: "Nested Service Clearances (p.7 B + Note 5)",
            relatedParams: [
              "Clearance Side Depth",
              "Clearance Electrical Width",
              "Clearance Electrical Depth",
              "Clearance Bottom Depth",
            ],
          },
        },
        {
          id: "pipe-drain",
          label: "Drain (EST)",
          selection: {
            kind: "connector",
            id: "pipe-drain",
            label: '3/4" FPT Drain (Offsets ESTIMATED)',
            relatedParams: ["Drain Connection Size", "Drain Offset From Return", "Drain Elevation"],
          },
        },
      ];
    }

    return [
      {
        id: "all",
        label: `Whole Unit (${family.params.length})`,
        selection: {
          kind: "form",
          id: "all",
          label: "Whole CAP Horizontal AHU",
          relatedParams: family.params.map((p) => p.name),
        },
      },
      {
        id: "discharge-hinge",
        label: "Discharge Hinge (K–P)",
        selection: {
          kind: "toggle",
          id: "discharge-hinge",
          label: "Discharge Arrangement Hinge (`line-1.end`)",
          relatedParams: [
            "Discharge",
            "Discharge Fixed",
            "Discharge Option",
            "Discharge Letter",
            "Blower Section Length",
            "Supply Hinge Y",
            "Supply Hinge Z",
            "Supply Tip Y",
            "Supply Tip Z",
            "Supply Collar Depth",
            "Supply Opening Width",
            "Supply Opening Height",
            "Supply Opening Side Offset",
            "Supply Opening Top Offset",
          ],
        },
      },
      {
        id: "cabinet",
        label: "Cabinet Envelope",
        selection: {
          kind: "form",
          id: "cabinet",
          label: "Coil + Blower Cabinet Sections",
          relatedParams: [
            "PE_G_Dim_Length1",
            "PE_G_Dim_Width1",
            "PE_G_Dim_Height1",
            "Coil Section Length",
            "Blower Section Length",
          ],
        },
      },
      {
        id: "electrical-powerbalanced",
        label: "Electrical Power",
        selection: {
          kind: "connector",
          id: "electrical-powerbalanced",
          label: "Balanced Electrical Connector",
          relatedParams: [
            "PE_E___Voltage",
            "PE_E___MCA",
            "PE_E___FLA",
            "PE_E___NumberOfPoles",
            "PE_E___ApparentPower",
          ],
        },
      },
      {
        id: "clearance-piping-side",
        label: 'Clearances (1×W / 24")',
        selection: {
          kind: "nested",
          id: "clearance-piping-side",
          label: "Piping Side & Opposite Clearances",
          relatedParams: ["Clearance Piping Side Depth", "PE_G_Dim_Width1", "PE_G_Dim_Length1"],
        },
      },
    ];
  }, [family.params, isHcb]);

  const activeSlice = state.anatomySelection ?? hotspots[1]!.selection;

  const slicedParams = useMemo(() => {
    const allowed = new Set(activeSlice.relatedParams);
    const filtered = family.params.filter((p) => allowed.has(p.name));
    return filtered.length > 0 ? filtered : family.params.slice(0, 16);
  }, [activeSlice.relatedParams, family.params]);

  const sliceCols = useMemo<readonly GridColumn<FamilyParamDef>[]>(
    () => [
      {
        key: "__param",
        label: `Causal Slice (${slicedParams.length})`,
        width: 205,
        pinned: true,
        editable: false,
      },
      { key: "__prov", label: "Origin", width: 92, pinned: true, editable: false },
      {
        key: activeType,
        label: `${activeType} (live)`,
        width: 112,
        kind: "number",
        editable: true,
      },
      ...family.types
        .filter((t) => t !== activeType)
        .slice(0, 3)
        .map((t) => ({
          key: t,
          label: t,
          width: 96,
          kind: "number" as const,
          editable: true,
        })),
    ],
    [activeType, family.types, slicedParams.length],
  );

  // Live causal formula trace for bottom bar
  const causalTrace = useMemo(() => {
    if (isHcb) {
      return state.toggles.mixingBox
        ? `Mixing Box = Yes → Mixing Box OA Top = ${state.toggles.mixingBoxOaTop ? "Yes (Top)" : "No (Bottom)"} → Return Conn W = ${state.getEffectiveValue(family.id, "Mixing Box Duct Width", activeType)} → duct-returnair + duct-outsideair-${state.toggles.mixingBoxOaTop ? "top" : "bottom"}`
        : `Mixing Box = No → solid hidden · Return Conn W = ${state.getEffectiveValue(family.id, "Return Opening Width", activeType)} · HAZARD: 2 OA connectors still active in Revit`;
    }
    const d =
      DISCHARGE_OPTIONS.find((x) => x.code === state.toggles.dischargeOption) ??
      DISCHARGE_OPTIONS[2]!;
    return `Discharge = ${d.code} (${d.letter}) → Discharge Option = ${d.code} → Supply Hinge Y/Z [${d.note}] → line:line-1.end → duct-supplyair`;
  }, [activeType, family.id, isHcb, state]);

  // Altitude 2: Fleet Compliance Timetable using @pe/ui/list `Table`
  const fleetNodes = useMemo<readonly ListNode<LoadedFamilyRow>[]>(
    () =>
      state.fleetRows
        .filter((r) =>
          state.activeMigratorPreset === "BASE"
            ? true
            : r.presetIds.includes(state.activeMigratorPreset),
        )
        .map((r) => ({ key: r.id, item: r })),
    [state.activeMigratorPreset, state.fleetRows],
  );

  const fleetCollection = useCollection<LoadedFamilyRow>({
    nodes: fleetNodes,
    text: (r) => `${r.name} ${r.vendor} ${r.patchPlan.status} ${r.diskDrift}`,
    fields: [
      { id: "name", label: "Loaded Family", of: (r) => r.name },
      { id: "vendor", label: "Vendor", of: (r) => r.vendor },
      { id: "types", label: "Types", of: (r) => String(r.typeCount), kind: "number" },
      { id: "coverage", label: "PE_* %", of: (r) => String(r.sharedParamCoverage), kind: "number" },
      { id: "elec", label: "Elec Conn", of: (r) => (r.hasElectricalConnector ? "Yes" : "No") },
      { id: "disk", label: "Disk Sync", of: (r) => r.diskDrift },
      { id: "plan", label: "Patch Plan", of: (r) => r.patchPlan.status },
    ],
    selection: "one",
    selected: new Set([selectedFleetRowId]),
    marks: (r) => ({
      damage:
        r.patchPlan.status === "refused"
          ? r.patchPlan.refusalReason
          : r.patchPlan.status === "drift-blocked"
            ? "Hash drift"
            : null,
    }),
    onPick: (k) => setSelectedFleetRowId(k),
  });

  const fleetTableCols = useMemo<readonly ListColumn<LoadedFamilyRow>[]>(
    () => [
      {
        field: "name",
        width: "minmax(220px, 2.4fr)",
        cell: (r) => <span className="font-mono font-strong">{r.name}</span>,
      },
      {
        field: "vendor",
        width: "minmax(90px, 0.9fr)",
        cell: (r) => <span className="text-ink-2">{r.vendor}</span>,
      },
      {
        field: "types",
        width: "64px",
        align: "end",
        cell: (r) => <span className="font-mono">{r.typeCount}</span>,
      },
      {
        field: "coverage",
        width: "118px",
        cell: (r) => (
          <span className="inline-flex items-center gap-1.5 font-mono">
            <span className="proto-meter-bar">
              <span
                className="proto-meter-fill block"
                data-complete={r.sharedParamCoverage >= 95}
                style={{ width: `${r.sharedParamCoverage}%` }}
              />
            </span>
            <span>{r.sharedParamCoverage}%</span>
          </span>
        ),
      },
      {
        field: "elec",
        width: "84px",
        cell: (r) => (
          <Chip tone={r.hasElectricalConnector ? "done" : "caution"}>
            {r.hasElectricalConnector ? "WIRED" : "MISSING"}
          </Chip>
        ),
      },
      {
        field: "disk",
        width: "110px",
        cell: (r) =>
          r.diskDrift === "synced" ? (
            <span className="font-mono text-ink-2">synced</span>
          ) : (
            <Chip dashed tone="caution">
              {r.diskDrift === "project-override" ? "≠ .rfa disk" : "no .rfa"}
            </Chip>
          ),
      },
      {
        field: "plan",
        width: "112px",
        cell: (r) => (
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
            {r.patchPlan.status === "ready"
              ? `READY +${r.patchPlan.addParams}`
              : r.patchPlan.status.toUpperCase()}
          </Chip>
        ),
        damage: (r) =>
          r.patchPlan.status === "refused" ? (r.patchPlan.refusalReason ?? "Refused") : null,
      },
    ],
    [],
  );

  const focusedFleet =
    state.fleetRows.find((r) => r.id === selectedFleetRowId) ?? state.fleetRows[0]!;
  const preset = MIGRATOR_PRESETS[state.activeMigratorPreset];

  return (
    <div className="proto-family-root">
      {/* Two-Altitude Zoom Bar */}
      <header className="proto-strip justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Switcher
            label="Atlas altitude"
            value={altitude}
            options={[
              { value: "blueprint", label: "Altitude 1 · Spatial Blueprint (1 .rfa)" },
              {
                value: "fleet-atlas",
                label: `Altitude 2 · Fleet Compliance Atlas (${state.fleetRows.length})`,
              },
            ]}
            onChange={(v) => setAltitude(v as Altitude)}
          />
          {altitude === "blueprint" ? (
            <>
              <Switcher
                label="Blueprint family"
                value={state.activeFamilyId}
                options={[
                  { value: "magic-aire-hcb", label: "MagicAire HCB" },
                  { value: "cap-ahu-horizontal", label: "CAP Horizontal AHU" },
                ]}
                onChange={(v) => {
                  state.setActiveFamilyId(v as FamilyId);
                  state.setAnatomySelection(null);
                }}
              />
              <span className="font-mono text-small text-ink-2">Type:</span>
              <select
                aria-label="Active family type"
                data-control
                value={activeType}
                onChange={(e) => state.setActiveType(e.target.value)}
                className="font-mono"
              >
                {family.types.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <Switcher
              label="Migrator cohort"
              value={state.activeMigratorPreset}
              options={[
                { value: "HP", label: "HP.json (42)" },
                { value: "Fan", label: "Fan.json (12)" },
                { value: "BASE", label: "All Loaded (56)" },
              ]}
              onChange={(v) => state.selectPresetScope(v as MigratorPresetId)}
            />
          )}
        </div>

        <div className="flex items-center gap-2">
          {statusMsg && (
            <span className="font-mono text-small" data-tone="done">
              {statusMsg}
            </span>
          )}
          {altitude === "blueprint" && (
            <Button
              kind="framed"
              label={`Verify (${family.loadTestFindings.length})`}
              onPress={() => setVerifyDrawerOpen(true)}
            />
          )}
          <ArmedPlanButton
            state={state}
            mode={altitude === "blueprint" ? "single" : "fleet-batch"}
            onApplied={(rcpt) => setStatusMsg(rcpt.summary)}
          />
        </div>
      </header>

      {altitude === "blueprint" ? (
        <Split
          id="proto-family-d-blueprint"
          axis="row"
          sized={{ side: "end", px: 520, max: 760 }}
          startSide={{ floor: 420 }}
          endSide={{ floor: 360, fold: "Causal Slice" }}
          start={
            <Pane
              id="d-spatial-board"
              title={`Parametric Blueprint · ${family.shortName} · ${activeType}`}
              actions={
                <span className="font-mono text-small text-ink-2">
                  Click any part to slice · edits resize live
                </span>
              }
            >
              <div className="grid gap-2.5">
                {/* Physical Component Hotspot Strip */}
                <div className="flex flex-wrap items-center gap-1">
                  <span className="caps mr-1 text-ink-2">Slice</span>
                  {hotspots.map((hs) => {
                    const active = activeSlice.id === hs.id;
                    return (
                      <button
                        key={hs.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => state.setAnatomySelection(hs.selection)}
                        className="cursor-pointer rounded-(--radius) border border-line px-1.5 py-0.5 text-small hover:bg-(--hover)"
                      >
                        {hs.label}
                      </button>
                    );
                  })}
                </div>

                {/* Live Toggle Bench right over the Blueprint */}
                <div className="border border-line bg-(--artifact) px-2.5 py-1.5">
                  <FamilyToggleControls state={state} />
                </div>

                {/* Live Parametric Orthographic Tri-View Blueprint */}
                <AnatomySchematic
                  family={family}
                  activeType={activeType}
                  getValue={(p) => state.getEffectiveValue(family.id, p, activeType)}
                  toggles={state.toggles}
                  selection={activeSlice}
                  onSelect={(sel) => {
                    state.setAnatomySelection(sel);
                    if (sel.relatedParams[0]) state.jumpToParamAndCitation(sel.relatedParams[0]);
                  }}
                />

                {/* Live Causal Formula Chain Readout */}
                <div
                  data-ground="artifact"
                  data-damage={isHcb && !state.toggles.mixingBox ? "" : undefined}
                  className="border border-line px-2.5 py-1.5 font-mono text-small"
                >
                  <span className="caps mr-2 text-ink-2">Causal Trace</span>
                  <span>{causalTrace}</span>
                </div>
              </div>
            </Pane>
          }
          end={
            <Pane
              id="d-causal-slice"
              title={activeSlice.label}
              body="flush"
              scroll="clip"
              actions={
                <Switcher
                  label="Slice view"
                  value={sliceInspectorTab}
                  options={[
                    { value: "slice", label: `Params (${slicedParams.length})` },
                    { value: "pdf", label: "Cut-Sheet" },
                    { value: "json", label: "JSON" },
                  ]}
                  onChange={(v) => setSliceInspectorTab(v as "slice" | "pdf" | "json")}
                />
              }
            >
              {sliceInspectorTab === "slice" && (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="min-h-0 flex-1">
                    <Grid
                      columns={sliceCols}
                      rows={slicedParams}
                      getRowId={(r) => r.name}
                      refusal={state.gridRefusal}
                      height="100%"
                      ariaLabel="Causal slice parameters"
                      onCommit={(edits) => state.commitFamilyGridEdits(edits, false)}
                      onActiveCellChange={(a) => {
                        if (a) state.jumpToParamAndCitation(a.row.name);
                      }}
                      getCell={(row, col) => {
                        if (col.key === "__param") {
                          return {
                            value: row.name,
                            editable: false,
                            hint: row.formula ?? row.tooltip,
                            trail: row.formula ? <Chip>ƒx</Chip> : undefined,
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
                                label={
                                  row.provenance.summary === "Optional (blank)" ? "—" : undefined
                                }
                                onClick={
                                  row.provenance.citationId && isHcb
                                    ? () => {
                                        state.jumpToParamAndCitation(
                                          row.name,
                                          row.provenance.citationId,
                                        );
                                        setSliceInspectorTab("pdf");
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
                          value: row.formula && !val ? "ƒx" : val,
                          stagedBy: staged?.stagedBy,
                          drift: drift ? { value: drift.revitValue, holder: drift.holder } : null,
                          editable: true,
                        };
                      }}
                    />
                  </div>
                  {/* Footer showing active parameter formula & connector consumers */}
                  <div
                    data-ground="recess"
                    className="border-t border-line px-gutter py-1.5 text-small"
                  >
                    {(() => {
                      const p =
                        family.params.find((x) => x.name === state.selectedParam) ??
                        slicedParams[0];
                      if (!p) return null;
                      return (
                        <div className="grid gap-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-strong">{p.name}</span>
                            <span className="font-mono text-ink-2">
                              {p.drivesConnectors.length > 0
                                ? `Drives: ${p.drivesConnectors.join(", ")}`
                                : p.drivesDimensions.length > 0
                                  ? `Dims: ${p.drivesDimensions.join(", ")}`
                                  : p.provenance.summary}
                            </span>
                          </div>
                          {p.formula && (
                            <div className="truncate font-mono text-ink-2">ƒx = {p.formula}</div>
                          )}
                          {p.tooltip && <div className="text-ink-2">{p.tooltip}</div>}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              )}

              {sliceInspectorTab === "pdf" &&
                (isHcb ? (
                  <CutSheetViewer
                    page={state.activePdfPage}
                    onPageChange={state.setActivePdfPage}
                    selectedCitationId={state.selectedCitationId}
                    compact
                    onSelectCitation={(cit) => {
                      state.setSelectedCitationId(cit.id);
                      const hit = family.params.find((p) => p.provenance.citationId === cit.id);
                      if (hit) state.setSelectedParam(hit.name);
                    }}
                  />
                ) : (
                  <div className="p-gutter text-ink-2">
                    CAP Horizontal AHU citations live in `ESTIMATES.md` (`3230 p.12` vs
                    undimensioned `p.17`). Switch to MagicAire HCB to inspect rendered LlamaParse
                    submittal pages 6 & 7.
                  </div>
                ))}

              {sliceInspectorTab === "json" && (
                <div className="h-full overflow-auto p-1">
                  <JsonEditor
                    value={state.specJsonDraft}
                    onChange={state.setSpecJsonDraft}
                    schema={FAMILY_JSON_SCHEMA}
                    aria-label="Family JSON spec"
                    className="h-full"
                  />
                </div>
              )}
            </Pane>
          }
        />
      ) : (
        /* ALTITUDE 2: Project Fleet Compliance Atlas (Railway Timetable) */
        <Split
          id="proto-family-d-fleet"
          axis="column"
          sized={{ side: "end", px: 196, max: 320 }}
          startSide={{ floor: 240 }}
          endSide={{ floor: 140, fold: "Patch Inspector" }}
          start={
            <Pane
              id="d-fleet-timetable"
              title={`Project Fleet Compliance Timetable · ${preset.fileName}`}
              body="flush"
              scroll="clip"
            >
              <Table
                of={fleetCollection}
                label="Loaded project families compliance table"
                columns={fleetTableCols}
                search={{
                  label: "Filter loaded families",
                  placeholder: "Search 56 loaded families…",
                }}
              />
            </Pane>
          }
          end={
            <Pane
              id="d-fleet-detail"
              title={`Selected Family · ${focusedFleet.name}`}
              ground="artifact"
              actions={
                <div className="flex items-center gap-1.5">
                  {focusedFleet.patchPlan.status === "drift-blocked" && (
                    <Button
                      kind="framed"
                      label="Re-plan Hash"
                      onPress={() => state.rePlanDriftedFamily(focusedFleet.id)}
                    />
                  )}
                  <Button
                    kind="commit"
                    label="Zoom Down to Blueprint ↓"
                    onPress={() => {
                      state.setActiveFamilyId(focusedFleet.linkedFoundryId ?? "magic-aire-hcb");
                      setAltitude("blueprint");
                    }}
                  />
                </div>
              }
            >
              <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-3">
                <div className="grid gap-1 font-mono text-small">
                  <span className="caps text-ink-2">Dry-Run Plan Receipt</span>
                  <div>
                    Status:{" "}
                    <Chip
                      tone={
                        focusedFleet.patchPlan.status === "converged"
                          ? "done"
                          : focusedFleet.patchPlan.status === "refused"
                            ? "alarm"
                            : focusedFleet.patchPlan.status === "drift-blocked"
                              ? "caution"
                              : undefined
                      }
                    >
                      {focusedFleet.patchPlan.status.toUpperCase()}
                    </Chip>
                  </div>
                  <div>Plan hash: {focusedFleet.patchPlan.planHash}</div>
                  <div>
                    +{focusedFleet.patchPlan.addParams} APS · {focusedFleet.patchPlan.mapParams} map
                    · {focusedFleet.patchPlan.formulasToSet} ƒx · Conn:{" "}
                    {focusedFleet.patchPlan.connectorAction}
                  </div>
                </div>

                <div className="grid gap-1 font-mono text-small">
                  <span className="caps text-ink-2">Loaded Project Snapshot</span>
                  <div>
                    Tag: {focusedFleet.values.PE_G___TagInstance} · V:{" "}
                    {focusedFleet.values.PE_E___Voltage} · MCA: {focusedFleet.values.PE_E___MCA}
                  </div>
                  <div>
                    Apparent VA: {focusedFleet.values.PE_E___ApparentPower} · AirFlow:{" "}
                    {focusedFleet.values.PE_M_Fan_AirFlow}
                  </div>
                  <div>
                    Disk state: {focusedFleet.diskDrift} ({focusedFleet.placedCount} instances
                    placed)
                  </div>
                </div>

                <div className="grid gap-1 text-small">
                  <span className="caps text-ink-2">Diagnostics & Residue</span>
                  {focusedFleet.patchPlan.refusalReason ? (
                    <p data-tone="alarm">{focusedFleet.patchPlan.refusalReason}</p>
                  ) : (
                    <p className="text-ink-2">
                      Clean convergence predicted under `{preset.fileName}` (`SingleTransaction:
                      true`).
                    </p>
                  )}
                </div>
              </div>
            </Pane>
          }
        />
      )}

      {/* Verification & LoadTest Slide-over Drawer */}
      <Drawer open={verifyDrawerOpen} onOpenChange={setVerifyDrawerOpen} side="right">
        <DrawerContent className="flex h-full w-[min(560px,90vw)] flex-col p-0">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <DrawerTitle className="font-strong">
              Verification · family.look & family.loadTest
            </DrawerTitle>
            <DrawerClose data-control="quiet">Close</DrawerClose>
          </div>
          <div data-scroll className="min-h-0 flex-1 overflow-auto p-3">
            <Section label="Load Test Findings">
              <div className="divide-y divide-line border border-line bg-(--page)">
                {family.loadTestFindings.map((f) => (
                  <div
                    key={f.id}
                    data-damage={f.severity === "alarm" ? "" : undefined}
                    className="grid gap-0.5 p-2"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-strong">{f.subject}</span>
                      <Chip
                        tone={
                          f.severity === "alarm"
                            ? "alarm"
                            : f.severity === "caution"
                              ? "caution"
                              : "done"
                        }
                      >
                        {f.severity}
                      </Chip>
                    </div>
                    <p>{f.summary}</p>
                    <p className="text-ink-2">{f.detail}</p>
                  </div>
                ))}
              </div>
            </Section>
            <div className="mt-3">
              <Section label="Recent Receipts">
                <div className="divide-y divide-line border border-line bg-(--page)">
                  {state.receipts.map((r) => (
                    <div key={r.id} className="p-2 font-mono text-small">
                      <div className="flex justify-between text-ink-2">
                        <span>{r.timestamp}</span>
                        <span>{r.planHash}</span>
                      </div>
                      <div className="font-sans">{r.summary}</div>
                    </div>
                  ))}
                </div>
              </Section>
            </div>
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  );
}
