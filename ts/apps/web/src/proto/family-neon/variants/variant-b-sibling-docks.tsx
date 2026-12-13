/**
 * Variant B — Sibling Docks (Clean Two-Route Split: `/family` Studio + `/families` Fleet Cockpit)
 *
 * Structural thesis: Single `.rfa` authoring and project-wide loaded families are two distinct
 * subject nouns (House Rule 4: "One route, one subject"). Instead of cramming both into one shell,
 * `/family` gets a dedicated Anatomy Outline + Focus Stage + Slide-Over PDF Drawer + Formula Bar +
 * Connector Wiring Loom, while `/families` gets a dedicated Batch Migrator Pipeline + Surgical
 * Project Grid with explicit one-click handoffs (`Open in /family ↗`).
 */
import { useMemo, useState } from "react";
import { JsonEditor } from "@pe/ui/editor";
import { Grid, type GridColumn } from "@pe/ui/grid";
import { List, useCollection, type Node as ListNode } from "@pe/ui/list";
import { Pane, Section, Split } from "@pe/ui/pane";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxField,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
} from "@pe/ui/tactile";
import { Button, Chip, Switcher } from "@pe/ui/write";
import { AnatomySchematic } from "../components/anatomy-schematic.tsx";
import { CutSheetViewer } from "../components/cut-sheet-viewer.tsx";
import {
  ArmedPlanButton,
  FamilyToggleControls,
  ProvenanceMark,
} from "../components/shared-marks.tsx";
import { VerifyPanel } from "../components/verify-panel.tsx";
import { FAMILY_JSON_SCHEMA, MIGRATOR_PRESETS } from "../fixtures/data.ts";
import { DISCHARGE_OPTIONS, type FoundryState } from "../state.ts";
import type { FamilyId, FamilyParamDef, LoadedFamilyRow, MigratorPresetId } from "../types.ts";

type SiblingRoute = "/family" | "/families";
type FamilyLayer = "matrix" | "connectors" | "toggles" | "clearances" | "json" | "verify";
type FleetLens = "migrator" | "surgical";

interface OutlineItem {
  readonly id: FamilyLayer;
  readonly label: string;
  readonly meta: string;
  readonly damage?: string | null;
}

export function VariantBSiblingDocks({ state }: { readonly state: FoundryState }) {
  const [route, setRoute] = useState<SiblingRoute>("/family");
  const [layer, setLayer] = useState<FamilyLayer>("matrix");
  const [transposed, setTransposed] = useState(false);
  const [pdfDrawerOpen, setPdfDrawerOpen] = useState(false);
  const [fleetLens, setFleetLens] = useState<FleetLens>("migrator");
  const [selectedFleetId, setSelectedFleetId] = useState<string>("hp-7");
  const [lastBanner, setLastBanner] = useState<string | null>(null);

  const { family } = state;

  // Anatomy Outline tree for `/family`
  const outlineNodes = useMemo<readonly ListNode<OutlineItem>[]>(() => {
    const connectorHazards = family.connectors.filter((c) => c.hazard).length;
    const ungrounded = family.params.filter(
      (p) => state.getProvenanceKind(family.id, p.name) === "ungrounded",
    ).length;
    return [
      {
        key: "matrix",
        item: {
          id: "matrix",
          label: "Parameters & Types",
          meta: `${family.params.length} × ${family.types.length}`,
          damage:
            state.driftForActiveFamily.length > 0
              ? `${state.driftForActiveFamily.length} Revit drift`
              : ungrounded > 0
                ? `${ungrounded} ungrounded`
                : null,
        },
      },
      {
        key: "connectors",
        item: {
          id: "connectors",
          label: "MEP Connectors & Loom",
          meta: `${family.connectors.length}`,
          damage: connectorHazards > 0 ? `${connectorHazards} toggle hazard` : null,
        },
      },
      {
        key: "toggles",
        item: {
          id: "toggles",
          label: "Toggles & Geometry",
          meta: `${family.forms.length} forms · ${family.refLines.length} hinge`,
        },
      },
      {
        key: "clearances",
        item: {
          id: "clearances",
          label: "Clearances & RefPlanes",
          meta: `${family.nested.length} nested · ${family.refPlanes.length} rp`,
        },
      },
      {
        key: "verify",
        item: {
          id: "verify",
          label: "Verify (look + loadTest)",
          meta: `${family.loadTestFindings.length} checks`,
          damage: family.loadTestFindings.some((f) => f.severity === "alarm")
            ? "loadTest alarm"
            : null,
        },
      },
      {
        key: "json",
        item: {
          id: "json",
          label: "Portable family.json",
          meta: "Schema CM6",
        },
      },
    ];
  }, [family, state]);

  const outlineCol = useCollection<OutlineItem>({
    nodes: outlineNodes,
    text: (item) => `${item.label} ${item.meta}`,
    selection: "one",
    selected: new Set([layer]),
    marks: (item) => ({ damage: item.damage }),
    onPick: (key) => setLayer(key as FamilyLayer),
  });

  // Active parameter for Excel-like Formula Bar
  const activeParamDef =
    family.params.find((p) => p.name === state.selectedParam) ?? family.params[0]!;

  // Matrix columns (supports transpose: Params × Types OR Types × Params)
  const paramNames = useMemo(() => family.params.map((p) => p.name), [family.params]);
  const standardCols = useMemo<readonly GridColumn<FamilyParamDef>[]>(
    () => [
      { key: "__name", label: "Parameter", width: 220, pinned: true, editable: false },
      ...family.types.map((t) => ({
        key: t,
        label: t,
        width: family.id === "cap-ahu-horizontal" ? 132 : 92,
        kind: "number" as const,
        editable: true,
      })),
    ],
    [family.id, family.types],
  );

  const transposedCols = useMemo<readonly GridColumn<{ id: string }>[]>(
    () => [
      { key: "__type", label: "Family Type", width: 175, pinned: true, editable: false },
      ...family.params.slice(0, 26).map((p) => ({
        key: p.name,
        label: p.name,
        width: 128,
        kind: p.kind === "number" ? ("number" as const) : ("text" as const),
        editable: true,
      })),
    ],
    [family.params],
  );

  // Project Fleet cohort & list collection
  const cohortRows = useMemo(
    () =>
      state.activeMigratorPreset === "BASE"
        ? state.fleetRows
        : state.fleetRows.filter((r) => r.presetIds.includes(state.activeMigratorPreset)),
    [state.activeMigratorPreset, state.fleetRows],
  );

  const fleetNodes = useMemo<readonly ListNode<LoadedFamilyRow>[]>(
    () => cohortRows.map((r) => ({ key: r.id, item: r })),
    [cohortRows],
  );

  const fleetList = useCollection<LoadedFamilyRow>({
    nodes: fleetNodes,
    text: (r) => `${r.name} ${r.vendor} ${r.patchPlan.status}`,
    selection: "one",
    selected: new Set([selectedFleetId]),
    marks: (r) => ({
      damage:
        r.patchPlan.status === "refused"
          ? r.patchPlan.refusalReason
          : r.patchPlan.status === "drift-blocked"
            ? "Plan hash drifted"
            : null,
    }),
    onPick: (k) => setSelectedFleetId(k),
  });

  const focusedFleetRow =
    cohortRows.find((r) => r.id === selectedFleetId) ?? cohortRows[0] ?? state.fleetRows[0]!;
  const activePreset = MIGRATOR_PRESETS[state.activeMigratorPreset];

  const surgicalCols = useMemo<readonly GridColumn<LoadedFamilyRow>[]>(
    () => [
      { key: "__name", label: "Loaded Family", width: 250, pinned: true, editable: false },
      { key: "PE_G___TagInstance", label: "Tag", width: 82, editable: true },
      { key: "PE_E___Voltage", label: "Voltage", width: 88, kind: "number", editable: true },
      { key: "PE_E___MCA", label: "MCA", width: 84, kind: "number", editable: true },
      {
        key: "PE_E___NumberOfPoles",
        label: "Poles (ƒx)",
        width: 88,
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
    [],
  );

  return (
    <div className="proto-family-root">
      {/* Sibling Route Bar: demonstrates strict `/family` vs `/families` route split + handoffs */}
      <header className="proto-strip justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Switcher
            label="Sibling route"
            value={route}
            options={[
              { value: "/family", label: "Route: /family (Single .rfa Studio)" },
              {
                value: "/families",
                label: `Route: /families (Project Fleet · ${state.fleetRows.length})`,
              },
            ]}
            onChange={(v) => setRoute(v as SiblingRoute)}
          />
          {route === "/family" ? (
            <>
              <Switcher
                label="Open family"
                value={state.activeFamilyId}
                options={[
                  { value: "magic-aire-hcb", label: "MagicAire HCB" },
                  { value: "cap-ahu-horizontal", label: "CAP Horizontal AHU" },
                ]}
                onChange={(v) => state.setActiveFamilyId(v as FamilyId)}
              />
              {family.hasPdfImages && (
                <Button
                  kind="framed"
                  label="Cut-Sheet PDF Drawer"
                  pressed={pdfDrawerOpen}
                  onPress={() => setPdfDrawerOpen(true)}
                />
              )}
            </>
          ) : (
            <Switcher
              label="Fleet lens"
              value={fleetLens}
              options={[
                { value: "migrator", label: "Batch Migrator" },
                { value: "surgical", label: "Surgical Values Grid" },
              ]}
              onChange={(v) => setFleetLens(v as FleetLens)}
            />
          )}
        </div>
        <div className="flex items-center gap-2">
          {lastBanner && (
            <span className="font-mono text-small" data-tone="done">
              {lastBanner}
            </span>
          )}
          <ArmedPlanButton
            state={state}
            mode={route === "/family" ? "single" : "fleet-batch"}
            onApplied={(rcpt) => setLastBanner(rcpt.summary)}
          />
        </div>
      </header>

      {/* ROUTE 1: /family (Deep Single-Family Authoring Studio) */}
      {route === "/family" ? (
        <Split
          id="proto-family-b-single"
          axis="row"
          sized={{ side: "start", px: 248, max: 340 }}
          startSide={{ floor: 200, fold: "Anatomy" }}
          endSide={{ floor: 440 }}
          start={
            <Pane id="b-outline" title="Family Anatomy" ground="recess" body="flush" scroll="clip">
              <div className="flex h-full flex-col">
                <div className="border-b border-line px-gutter py-1.5 font-mono text-small text-ink-2">
                  <div>{family.manufacturer}</div>
                  <div className="truncate font-strong text-ink">{family.shortName}</div>
                  <div>
                    {family.category} · {family.placement}
                  </div>
                </div>
                <div className="min-h-0 flex-1">
                  <List
                    of={outlineCol}
                    label="Family anatomy outline"
                    row={(item) => ({
                      title: item.label,
                      meta: <span className="font-mono text-ink-2">{item.meta}</span>,
                      sub: item.damage ? <span data-tone="alarm">{item.damage}</span> : undefined,
                    })}
                  />
                </div>
                <div className="border-t border-line p-gutter">
                  <Button
                    kind="quiet"
                    nav="back"
                    label="Project Fleet (/families)"
                    onPress={() => setRoute("/families")}
                  />
                </div>
              </div>
            </Pane>
          }
          end={
            <Pane
              id="b-studio-stage"
              title={
                layer === "matrix"
                  ? `Parameters & Types · ${family.shortName}`
                  : layer === "connectors"
                    ? `MEP Connector Wiring Loom (${family.connectors.length})`
                    : layer === "toggles"
                      ? `Toggles & Parametric Geometry`
                      : layer === "clearances"
                        ? `Nested Clearances & Reference Planes`
                        : layer === "verify"
                          ? `Verification · look & loadTest`
                          : `Portable family.json · ${state.currentPlanHash}`
              }
              body={layer === "matrix" || layer === "json" ? "flush" : "inset"}
              scroll={layer === "matrix" || layer === "json" ? "clip" : "auto"}
              actions={
                layer === "matrix" ? (
                  <Button
                    kind="framed"
                    label={transposed ? "View: Types × Params" : "View: Params × Types"}
                    onPress={() => setTransposed((t) => !t)}
                  />
                ) : undefined
              }
            >
              {layer === "matrix" && (
                <div className="flex min-h-0 flex-1 flex-col">
                  {/* Excel-like Formula & Provenance Bar */}
                  <div
                    data-ground="artifact"
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-gutter py-1"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="font-mono font-strong">{activeParamDef.name}</span>
                      <Chip>{activeParamDef.isInstance ? "Instance" : "Type"}</Chip>
                      {activeParamDef.shared && (
                        <Chip hint={`GUID ${activeParamDef.sharedGuid}`}>Shared</Chip>
                      )}
                      <ProvenanceMark
                        kind={state.getProvenanceKind(family.id, activeParamDef.name)}
                        label={activeParamDef.provenance.summary}
                        onClick={
                          activeParamDef.provenance.citationId && family.hasPdfImages
                            ? () => {
                                state.jumpToParamAndCitation(
                                  activeParamDef.name,
                                  activeParamDef.provenance.citationId,
                                );
                                setPdfDrawerOpen(true);
                              }
                            : undefined
                        }
                      />
                    </div>
                    <div className="min-w-0 truncate font-mono text-small text-ink-2">
                      {activeParamDef.formula
                        ? `ƒx = ${activeParamDef.formula}`
                        : (activeParamDef.tooltip ?? "Literal value per type")}
                    </div>
                  </div>
                  <div className="min-h-0 flex-1">
                    {!transposed ? (
                      <Grid
                        columns={standardCols}
                        rows={family.params}
                        getRowId={(r) => r.name}
                        refusal={state.gridRefusal}
                        height="100%"
                        ariaLabel="Single family parameters by types"
                        onCommit={(edits) => state.commitFamilyGridEdits(edits, false)}
                        onActiveCellChange={(a) => {
                          if (a) state.jumpToParamAndCitation(a.row.name);
                        }}
                        getCell={(row, col) => {
                          if (col.key === "__name") {
                            return {
                              value: row.name,
                              editable: false,
                              trail: (
                                <ProvenanceMark
                                  kind={state.getProvenanceKind(family.id, row.name)}
                                  label={
                                    row.provenance.summary === "Optional (blank)" ? "—" : undefined
                                  }
                                />
                              ),
                            };
                          }
                          const val = state.getEffectiveValue(family.id, row.name, col.key);
                          const staged = state.getStagedEdit(family.id, row.name, col.key);
                          const drift = state.getDrift(family.id, row.name, col.key);
                          return {
                            value: row.formula && !val ? `ƒx` : val,
                            stagedBy: staged?.stagedBy,
                            drift: drift ? { value: drift.revitValue, holder: drift.holder } : null,
                            editable: true,
                          };
                        }}
                      />
                    ) : (
                      <Grid
                        columns={transposedCols}
                        rows={family.types.map((id) => ({ id }))}
                        getRowId={(r) => r.id}
                        refusal={state.gridRefusal}
                        height="100%"
                        ariaLabel="Transposed types by parameters"
                        onCommit={(edits) => state.commitFamilyGridEdits(edits, true)}
                        onActiveCellChange={(a) => {
                          if (a && a.column.key !== "__type") {
                            state.jumpToParamAndCitation(a.column.key);
                          }
                        }}
                        getCell={(row, col) => {
                          if (col.key === "__type") {
                            return { value: row.id, editable: false };
                          }
                          const val = state.getEffectiveValue(family.id, col.key, row.id);
                          const staged = state.getStagedEdit(family.id, col.key, row.id);
                          const drift = state.getDrift(family.id, col.key, row.id);
                          return {
                            value: val,
                            stagedBy: staged?.stagedBy,
                            drift: drift ? { value: drift.revitValue, holder: drift.holder } : null,
                            editable: true,
                          };
                        }}
                      />
                    )}
                  </div>
                </div>
              )}

              {/* Connector Wiring Loom (makes hidden Revit connector bindings interactive & legible!) */}
              {layer === "connectors" && (
                <div className="grid gap-3">
                  <p className="text-ink-2">
                    Every MEP connector property wired to a family parameter. Re-wire any slot with
                    the searchable picker — zero hardcoded sizes allowed in firm standards.
                  </p>
                  <div className="divide-y divide-line border border-line bg-(--page)">
                    {family.connectors.map((c) => (
                      <div
                        key={c.id}
                        data-damage={c.hazard ? "" : undefined}
                        className="grid gap-2 p-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-strong">{c.id}</span>
                            <Chip>{c.domain}</Chip>
                            <Chip>{c.systemType}</Chip>
                            {c.flowDirection && <Chip>{c.flowDirection}</Chip>}
                          </div>
                          <span className="font-mono text-small text-ink-2">
                            Hosted on: {c.hostPlane}
                          </span>
                        </div>
                        <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-2">
                          {Object.entries(c.wiredParams).map(([slot, defaultParam]) => {
                            const current = state.getConnectorParam(c.id, slot, defaultParam);
                            return (
                              <div
                                key={slot}
                                className="flex flex-col gap-1 border border-line bg-(--artifact) p-1.5"
                              >
                                <span className="caps text-small text-ink-2">{slot}</span>
                                <Combobox
                                  value={current}
                                  onValueChange={(next) => {
                                    if (next) state.rewireConnector(c.id, slot, next);
                                  }}
                                >
                                  <ComboboxField>
                                    <ComboboxInput
                                      aria-label={`${c.id} ${slot} parameter`}
                                      placeholder="Select parameter…"
                                    />
                                    <ComboboxTrigger aria-label="Show parameters">
                                      ▾
                                    </ComboboxTrigger>
                                  </ComboboxField>
                                  <ComboboxContent>
                                    <ComboboxList>
                                      {paramNames.map((pn) => (
                                        <ComboboxItem key={pn} value={pn}>
                                          {pn}
                                        </ComboboxItem>
                                      ))}
                                      <ComboboxEmpty>No matching parameter</ComboboxEmpty>
                                    </ComboboxList>
                                  </ComboboxContent>
                                </Combobox>
                              </div>
                            );
                          })}
                        </div>
                        {c.hazard && (
                          <p className="text-small" data-tone="alarm">
                            Hazard: {c.hazard}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Toggles & Geometry Stress-Tester */}
              {layer === "toggles" && (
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
                    onSelect={(sel) => state.setAnatomySelection(sel)}
                  />
                  <Section label="Active Toggle & Discharge Formula Trace">
                    <div className="divide-y divide-line border border-line bg-(--page) font-mono text-small">
                      {family.id === "magic-aire-hcb" ? (
                        <>
                          <div className="flex justify-between px-2 py-1">
                            <span>Mixing Box OA Top Shown</span>
                            <span>
                              {String(state.toggles.mixingBox && state.toggles.mixingBoxOaTop)}
                            </span>
                          </div>
                          <div className="flex justify-between px-2 py-1">
                            <span>Mixing Box OA Bottom Shown</span>
                            <span>
                              {String(state.toggles.mixingBox && !state.toggles.mixingBoxOaTop)}
                            </span>
                          </div>
                          <div className="flex justify-between px-2 py-1">
                            <span>Return Connection Width</span>
                            <span>
                              {state.toggles.mixingBox
                                ? state.getEffectiveValue(
                                    family.id,
                                    "Mixing Box Duct Width",
                                    state.activeType,
                                  )
                                : state.getEffectiveValue(
                                    family.id,
                                    "Return Opening Width",
                                    state.activeType,
                                  )}
                            </span>
                          </div>
                        </>
                      ) : (
                        DISCHARGE_OPTIONS.map((d) => (
                          <div
                            key={d.code}
                            aria-selected={state.toggles.dischargeOption === d.code}
                            className="flex items-center justify-between gap-2 px-2 py-1"
                          >
                            <span>
                              {d.code} · {d.label}
                            </span>
                            <span className="text-ink-2">{d.note}</span>
                            <ProvenanceMark kind={d.provenance} />
                          </div>
                        ))
                      )}
                    </div>
                  </Section>
                </div>
              )}

              {/* Nested Clearances & Reference Planes */}
              {layer === "clearances" && (
                <div className="grid gap-3">
                  <Section label={`Nested Clearance Families (${family.nested.length})`}>
                    <div className="divide-y divide-line border border-line bg-(--page)">
                      {family.nested.map((n) => (
                        <div key={n.id} className="grid gap-1 px-2.5 py-2">
                          <div className="flex items-center justify-between">
                            <span className="font-mono font-strong">{n.id}</span>
                            <span className="font-mono text-small text-ink-2">{n.family}</span>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {Object.entries(n.associate).map(([k, v]) => (
                              <Chip key={k}>
                                {k} ← {v}
                              </Chip>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </Section>
                  <Section label={`Reference Planes (${family.refPlanes.length})`}>
                    <div className="grid grid-cols-[repeat(auto-fit,minmax(260px,1fr))] gap-1">
                      {family.refPlanes.map((rp) => (
                        <div
                          key={rp.name}
                          className="flex items-center justify-between border border-line bg-(--page) px-2 py-1 font-mono text-small"
                        >
                          <span className="truncate font-strong">{rp.name}</span>
                          <span className="text-ink-2">
                            {rp.normal} @ {rp.at}
                          </span>
                        </div>
                      ))}
                    </div>
                  </Section>
                </div>
              )}

              {layer === "verify" && <VerifyPanel state={state} />}

              {layer === "json" && (
                <div className="h-full overflow-auto p-1">
                  <JsonEditor
                    value={state.specJsonDraft}
                    onChange={state.setSpecJsonDraft}
                    schema={FAMILY_JSON_SCHEMA}
                    aria-label="Portable family spec JSON"
                    className="h-full"
                  />
                </div>
              )}
            </Pane>
          }
        />
      ) : (
        /* ROUTE 2: /families (Project Fleet & Batch Migrator Cockpit) */
        <Split
          id="proto-family-b-fleet"
          axis="row"
          sized={{ side: "start", px: 320, max: 440 }}
          startSide={{ floor: 240, fold: "Fleet Cohort" }}
          endSide={{ floor: 440 }}
          start={
            <Pane
              id="b-fleet-list"
              title={`Loaded Families (${cohortRows.length})`}
              ground="recess"
              body="flush"
              scroll="clip"
              actions={
                <Switcher
                  label="Migrator recipe"
                  value={state.activeMigratorPreset}
                  options={[
                    { value: "HP", label: "HP" },
                    { value: "Fan", label: "Fan" },
                    { value: "BASE", label: "All" },
                  ]}
                  onChange={(v) => state.selectPresetScope(v as MigratorPresetId)}
                />
              }
            >
              <List
                of={fleetList}
                label="Loaded project families"
                search={{
                  label: "Search loaded families",
                  placeholder: "Search vendor or family…",
                }}
                row={(r) => ({
                  title: r.name,
                  meta: (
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
                        ? `+${r.patchPlan.addParams}`
                        : r.patchPlan.status}
                    </Chip>
                  ),
                  sub: `${r.typeCount} types · ${r.placedCount} placed · ${r.sharedParamCoverage}% PE_* · ${r.diskDrift}`,
                })}
              />
            </Pane>
          }
          end={
            fleetLens === "migrator" ? (
              <Pane id="b-fleet-migrator" title={`Batch Migrator · ${activePreset.title}`}>
                <div className="grid gap-3">
                  {/* Horizontal 7-stage pipeline bar */}
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-1.5">
                    {activePreset.steps.map((s) => (
                      <div
                        key={s.id}
                        data-ground="artifact"
                        className="border border-line p-1.5 text-small"
                      >
                        <div className="font-mono font-strong">{s.stage}</div>
                        <div className="mt-0.5 line-clamp-2 text-ink-2">{s.summary}</div>
                      </div>
                    ))}
                  </div>

                  {/* Focused family dry-run plan diff + handoff to /family */}
                  <Section
                    label={`Dry-Run Plan Detail · ${focusedFleetRow.name}`}
                    aside={
                      <div className="flex items-center gap-1.5">
                        {focusedFleetRow.patchPlan.status === "drift-blocked" && (
                          <Button
                            kind="framed"
                            label="Re-plan Hash"
                            onPress={() => state.rePlanDriftedFamily(focusedFleetRow.id)}
                          />
                        )}
                        <Button
                          kind="framed"
                          nav="out"
                          label="Open in /family"
                          onPress={() => {
                            state.setActiveFamilyId(
                              focusedFleetRow.linkedFoundryId ?? "magic-aire-hcb",
                            );
                            setRoute("/family");
                          }}
                        />
                      </div>
                    }
                  >
                    <div
                      data-damage={focusedFleetRow.patchPlan.status === "refused" ? "" : undefined}
                      className="grid gap-2 border border-line bg-(--page) p-2.5"
                    >
                      <div className="flex flex-wrap items-center gap-2 font-mono text-small">
                        <Chip
                          tone={
                            focusedFleetRow.patchPlan.status === "converged"
                              ? "done"
                              : focusedFleetRow.patchPlan.status === "refused"
                                ? "alarm"
                                : focusedFleetRow.patchPlan.status === "drift-blocked"
                                  ? "caution"
                                  : undefined
                          }
                        >
                          {focusedFleetRow.patchPlan.status.toUpperCase()}
                        </Chip>
                        <span>Hash: {focusedFleetRow.patchPlan.planHash}</span>
                        <span>Disk: {focusedFleetRow.diskDrift}</span>
                        <span>
                          +{focusedFleetRow.patchPlan.addParams} APS params ·{" "}
                          {focusedFleetRow.patchPlan.mapParams} mapped ·{" "}
                          {focusedFleetRow.patchPlan.formulasToSet} formulas · Connector:{" "}
                          {focusedFleetRow.patchPlan.connectorAction}
                        </span>
                      </div>
                      {focusedFleetRow.patchPlan.refusalReason && (
                        <p data-tone="alarm" className="font-strong">
                          Refusal: {focusedFleetRow.patchPlan.refusalReason}
                        </p>
                      )}
                      {activePreset.formulas.length > 0 && (
                        <div className="border-t border-line pt-2">
                          <div className="caps mb-1 text-small text-ink-2">
                            Injected Formulas & Standard Assignments
                          </div>
                          <div className="grid gap-1 font-mono text-small">
                            {activePreset.formulas.map((f) => (
                              <div key={f.parameter} className="flex flex-wrap gap-2">
                                <span className="font-strong">{f.parameter}</span>
                                <span className="text-ink-2">=</span>
                                <span className="text-ink-2">{f.expression}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </Section>

                  {/* Migrator JSON spec */}
                  <Section label={`Declarative Patch Spec (${activePreset.fileName})`}>
                    <div className="h-64 border border-line bg-(--page)">
                      <JsonEditor
                        value={activePreset.rawJson}
                        onChange={() => undefined}
                        aria-label="Migrator recipe JSON"
                        className="h-full"
                      />
                    </div>
                  </Section>
                </div>
              </Pane>
            ) : (
              <Pane
                id="b-fleet-surgical"
                title="Surgical Project Parameter Matrix"
                body="flush"
                scroll="clip"
              >
                <Grid
                  columns={surgicalCols}
                  rows={cohortRows}
                  getRowId={(r) => r.id}
                  refusal={state.fleetRefusal}
                  height="100%"
                  ariaLabel="Surgical loaded family values"
                  onCommit={(edits) => state.commitFleetGridEdits(edits)}
                  getCell={(row, col) => {
                    if (col.key === "__name") {
                      return {
                        value: row.name,
                        editable: false,
                        trail:
                          row.diskDrift !== "synced" ? (
                            <Chip dashed tone="caution">
                              {row.diskDrift === "project-override" ? "≠disk" : "no .rfa"}
                            </Chip>
                          ) : undefined,
                      };
                    }
                    const k = `${row.id}::${col.key}`;
                    const staged = state.fleetStagedEdits[k];
                    return {
                      value:
                        staged?.value ?? row.values[col.key as keyof LoadedFamilyRow["values"]],
                      stagedBy: staged?.stagedBy,
                      editable: true,
                    };
                  }}
                />
              </Pane>
            )
          }
        />
      )}

      {/* Slide-over Cut-Sheet Provenance Drawer (top-layer tactile Drawer, no DOM portal loss) */}
      <Drawer open={pdfDrawerOpen} onOpenChange={setPdfDrawerOpen} side="right">
        <DrawerContent className="flex h-full w-[min(680px,92vw)] flex-col p-0">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <DrawerTitle className="font-strong">
              Cut-Sheet OCR Provenance · MagicAire HCB Submittal
            </DrawerTitle>
            <DrawerClose data-control="quiet">Close</DrawerClose>
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <CutSheetViewer
              page={state.activePdfPage}
              onPageChange={state.setActivePdfPage}
              selectedCitationId={state.selectedCitationId}
              onSelectCitation={(cit) => {
                state.setSelectedCitationId(cit.id);
                const hit = family.params.find((p) => p.provenance.citationId === cit.id);
                if (hit) state.setSelectedParam(hit.name);
              }}
            />
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  );
}
