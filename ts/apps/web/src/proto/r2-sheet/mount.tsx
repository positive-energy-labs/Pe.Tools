/**
 * Round 2 Synthesis Plane 1: Values (`/proto-r2-sheet` — "Loom on Targets").
 *
 * Unifies:
 * - Lens 1 (`Sheet`): 100% width `@pe/ui/grid` workbook + Binding & Formula Bar + `Type Map`
 *   sibling highlight + inline Combined editor + collapsible Evidence & Review drawer.
 * - Lens 2 (`Loom`): Mechanical Equipment woven by `$include` fragment bands + hatched void cells
 *   with 1-click handoff to `/proto-r2-standards?adopt=<paramName>` + right vertical minimap.
 * - Lens 3 (`Loaded Families`): Target-keyed loaded project families × firm `PE_*` params +
 *   `≠ disk` warnings + deep link to `/proto-r2-family`.
 * - Real Live Revit bridge: auto-detects connected open documents via `useMachine()` and runs
 *   `revit.catalog.schedules`, `revit.detail.schedules`, `schedule.capture`, and
 *   `revit.catalog.loaded-families` via `callHostOp`.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { JsonEditor } from "@pe/ui/editor";
import { Surface } from "@pe/ui/pane";
import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxField,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from "@pe/ui/tactile";
import { Button, Chip, Switcher, useKeys } from "@pe/ui/write";
import { SHEETS } from "./fixtures/project.ts";
import { FixtureLoadedFamiliesLens, LiveLoadedFamiliesLens } from "./families-lens.tsx";
import {
  captureLiveScheduleSpec,
  useLiveLoadedFamilies,
  useLiveRevitConnection,
  useLiveScheduleDetail,
  useLiveSchedulesCatalog,
} from "./live-bridge.ts";
import { FixtureLoomLens, LiveLoomLens } from "./loom-lens.tsx";
import { locate, resetWork, undo, useWork, type TargetKey } from "./model.ts";
import { CommitButton, EvidenceReviewPanel, changesOf } from "./parts.tsx";
import { FixtureSheetLens, LiveSheetLens } from "./sheet-lens.tsx";
import { SCHEDULE_SPEC_SCHEMA, capture } from "./spec.ts";
import "./r2-sheet.css";

export type LensMode = "sheet" | "loom" | "families";
export type SourceMode = "live" | "fixture";
export type DrawerMode = "evidence" | "spec" | null;

export interface R2SheetSearch {
  readonly lens?: string;
  readonly schedule?: string;
  readonly source?: string;
  readonly drawer?: string;
  readonly change?: string;
}

export interface R2SheetMountProps {
  readonly search: R2SheetSearch;
  readonly go: (patch: Partial<R2SheetSearch>, replace?: boolean) => void;
}

/**
 * Clean single-instance full-stage mount below the shell top rail: ignores the inert duplicate
 * mount inside R4Frame so the grid gets 100% viewport geometry without double-mounting or clipping.
 */
export function R2SheetProto(props: R2SheetMountProps) {
  const probe = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = probe.current;
    if (!el || el.closest("[inert]")) return;
    setTop(el.closest("[data-r4-desk]")?.getBoundingClientRect().top ?? 0);
  }, []);
  return (
    <div ref={probe} className="contents">
      {top !== null && <Stage {...props} top={top} />}
    </div>
  );
}

function Stage({ search, go, top }: R2SheetMountProps & { readonly top: number }) {
  const work = useWork();
  const live = useLiveRevitConnection();

  const lens: LensMode =
    search.lens === "loom" || search.lens === "families" ? search.lens : "sheet";

  // Auto-default to Live Revit whenever a real open project document is detected (unless URL or
  // manual toggle explicitly selected Fixture); cleanly default to Fixture when disconnected.
  const [manualSource, setManualSource] = useState<SourceMode | null>(() =>
    search.source === "live" || search.source === "fixture" ? search.source : null,
  );
  const source: SourceMode = manualSource ?? (live.status === "connected" ? "live" : "fixture");
  const isLive = source === "live";

  const setSource = useCallback(
    (next: SourceMode) => {
      setManualSource(next);
      go({ source: next }, true);
    },
    [go],
  );

  // Fixture schedule selection & bottom tabs
  const fixtureSchedule = useMemo(
    () =>
      work.schedules.find((s) => s.id === search.schedule) ??
      work.schedules.find((s) => s.id === "fan") ??
      work.schedules[0]!,
    [work.schedules, search.schedule],
  );
  const [fixtureTabs, setFixtureTabs] = useState<readonly string[]>(() => [
    "fan",
    "awhp",
    "grd",
    "hp",
    "kitchen-hood",
  ]);
  const [landed, setLanded] = useState<{ rowId: string; columnKey: string } | null>(null);
  const [typeMap, setTypeMap] = useState(true);

  // Live Revit schedule catalog, detail, loaded families, and captured spec state
  const liveCatalog = useLiveSchedulesCatalog(isLive, live.scope);
  const liveEntries = useMemo(
    () => ("data" in liveCatalog.state ? (liveCatalog.state.data ?? []) : []),
    [liveCatalog.state],
  );
  const [liveScheduleId, setLiveScheduleId] = useState<number | null>(null);
  const [liveTabs, setLiveTabs] = useState<readonly number[]>([]);

  useEffect(() => {
    if (!isLive || liveEntries.length === 0) return;
    setLiveScheduleId((prev) =>
      prev !== null && liveEntries.some((e) => e.scheduleId === prev)
        ? prev
        : liveEntries[0]!.scheduleId,
    );
    setLiveTabs((prev) => {
      const kept = prev.filter((id) => liveEntries.some((e) => e.scheduleId === id));
      if (kept.length > 0) return kept;
      return liveEntries.slice(0, 6).map((e) => e.scheduleId);
    });
  }, [isLive, liveEntries]);

  const liveDetail = useLiveScheduleDetail(isLive && lens === "sheet", liveScheduleId, live.scope);
  const liveFamilies = useLiveLoadedFamilies(isLive && lens === "families", live.scope);

  // Slide-over Drawer (Evidence & Review | Captured Spec JSON)
  const [drawer, setDrawer] = useState<DrawerMode>(() =>
    search.drawer === "evidence" || search.drawer === "spec" ? search.drawer : null,
  );
  const [selectedEvidenceKey, setSelectedEvidenceKey] = useState<TargetKey | null>(
    (search.change as TargetKey | undefined) ?? null,
  );

  // Captured Spec JSON state (real `schedule.capture` in Live mode, `$include`-folded capture in Fixture)
  const [capturedJson, setCapturedJson] = useState<string>("");
  const [capturedMeta, setCapturedMeta] = useState<{
    source: SourceMode;
    name: string;
    note: string;
    busy?: boolean;
    error?: string;
  } | null>(null);

  const runCaptureSpec = useCallback(async () => {
    setDrawer("spec");
    if (isLive) {
      if (!live.scope || liveScheduleId === null) {
        setCapturedMeta({
          source: "live",
          name: "No live schedule selected",
          note: "Connect a Revit project and pick a schedule first.",
          error: "No live schedule selected",
        });
        return;
      }
      const entry = liveEntries.find((e) => e.scheduleId === liveScheduleId);
      setCapturedMeta({
        source: "live",
        name: entry?.name ?? `Schedule #${liveScheduleId}`,
        note: "Running live schedule.capture via Host…",
        busy: true,
      });
      try {
        const res = await captureLiveScheduleSpec(liveScheduleId, live.scope);
        let formatted = res.specJson;
        try {
          formatted = JSON.stringify(JSON.parse(res.specJson), null, 2);
        } catch {
          // Keep verbatim JSON if not re-formattable
        }
        setCapturedJson(formatted);
        setCapturedMeta({
          source: "live",
          name: res.scheduleName,
          note: `Captured live via schedule.capture (${formatted.length.toLocaleString()} chars)`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setCapturedMeta({
          source: "live",
          name: entry?.name ?? `Schedule #${liveScheduleId}`,
          note: "Live schedule.capture failed",
          error: msg,
        });
      }
    } else {
      const res = capture(work.texts, fixtureSchedule.def);
      setCapturedJson(res.text);
      setCapturedMeta({
        source: "fixture",
        name: fixtureSchedule.def.name,
        note: res.folded.length
          ? `Folded ${res.folded.length} $include fragments: ${res.folded.join(", ")}`
          : "Captured fixture schedule definition (no $include folds matched)",
      });
    }
  }, [isLive, live.scope, liveScheduleId, liveEntries, work.texts, fixtureSchedule]);

  // Schedule Combobox jump (Ctrl+G)
  const comboRef = useRef<HTMLDivElement>(null);
  useKeys([
    {
      chord: "Mod+G",
      label: "Jump to schedule",
      run: () => {
        const input = comboRef.current?.querySelector<HTMLInputElement>("input");
        input?.focus();
        input?.select();
      },
    },
    {
      chord: "Mod+Z",
      label: "Undo staged edit",
      run: () => {
        if (!isLive) void undo();
      },
    },
  ]);

  const pickFixtureSchedule = useCallback(
    (id: string | null) => {
      if (!id) return;
      go({ lens: "sheet", schedule: id });
      setFixtureTabs((prev) => (prev.includes(id) ? prev : [...prev, id]));
      setLanded(null);
    },
    [go],
  );

  const pickLiveSchedule = useCallback(
    (idStr: string | null) => {
      if (!idStr) return;
      const id = Number(idStr);
      if (!Number.isFinite(id)) return;
      setLiveScheduleId(id);
      setLiveTabs((prev) => (prev.includes(id) ? prev : [...prev, id]));
      go({ lens: "sheet" }, true);
    },
    [go],
  );

  // Fixture Combobox groups
  const placedFixture = useMemo(
    () => work.schedules.filter((s) => (SHEETS[s.def.name]?.length ?? 0) > 0),
    [work.schedules],
  );
  const unplacedFixture = useMemo(
    () => work.schedules.filter((s) => (SHEETS[s.def.name]?.length ?? 0) === 0),
    [work.schedules],
  );

  // Live Combobox groups
  const placedLive = useMemo(() => liveEntries.filter((e) => e.isPlacedOnSheet), [liveEntries]);
  const unplacedLive = useMemo(() => liveEntries.filter((e) => !e.isPlacedOnSheet), [liveEntries]);

  const pendingChanges = useMemo(() => changesOf(work), [work]);
  const openPeaCount = useMemo(() => pendingChanges.filter((c) => c.open).length, [pendingChanges]);

  const openEvidenceFor = useCallback((key?: TargetKey) => {
    if (key) setSelectedEvidenceKey(key);
    setDrawer("evidence");
  }, []);

  const locateTargetInSheet = useCallback(
    (key: TargetKey) => {
      const hit = locate(work, key, fixtureSchedule.id);
      if (!hit) return;
      pickFixtureSchedule(hit.schedule);
      setLanded({ rowId: hit.rowId, columnKey: hit.columnKey });
      setDrawer(null);
    },
    [work, fixtureSchedule.id, pickFixtureSchedule],
  );

  return (
    <div className="r2s-stage" style={{ insetBlockStart: top }}>
      <Surface>
        <div className="r2s-root flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Top Instrument Bar */}
          <header className="r2s-topbar">
            <a
              href="/proto-gallery"
              data-control="quiet"
              className="inline-flex flex-none items-center gap-1 no-underline"
            >
              ← Gallery
            </a>

            <Switcher<LensMode>
              label="Values lens"
              value={lens}
              options={[
                { value: "sheet", label: "Sheet" },
                { value: "loom", label: "Loom" },
                { value: "families", label: "Loaded Families" },
              ]}
              onChange={(next) => go({ lens: next })}
            />

            {/* Quick Schedule Jump Combobox (Ctrl+G) */}
            <div ref={comboRef} className="w-60 flex-none">
              {isLive ? (
                <Combobox
                  value={liveScheduleId !== null ? String(liveScheduleId) : null}
                  onValueChange={(next: string | null) => pickLiveSchedule(next)}
                  autoHighlight
                >
                  <ComboboxField className="w-full">
                    <ComboboxInput
                      aria-label="Jump to live Revit schedule (Ctrl+G)"
                      placeholder={`Jump schedule (${liveEntries.length}) · Ctrl+G`}
                    />
                    <ComboboxClear aria-label="Clear">×</ComboboxClear>
                    <ComboboxTrigger aria-label="Open live schedules">▾</ComboboxTrigger>
                  </ComboboxField>
                  <ComboboxContent sideOffset={4} align="start">
                    <ComboboxEmpty>
                      {liveCatalog.state.kind === "loading"
                        ? "Reading live schedules…"
                        : "No matching live schedule."}
                    </ComboboxEmpty>
                    <ComboboxList>
                      {placedLive.length > 0 && (
                        <ComboboxGroup>
                          <ComboboxGroupLabel>
                            Placed on Sheets ({placedLive.length})
                          </ComboboxGroupLabel>
                          {placedLive.map((e) => (
                            <ComboboxItem
                              key={e.scheduleId}
                              value={String(e.scheduleId)}
                              label={e.name}
                            >
                              <span className="truncate">{e.name}</span>
                              <span className="font-mono text-ink-2">
                                {e.sheetPlacements[0]?.sheetNumber ?? "sheet"} ·{" "}
                                {e.visibleBodyRowCount}r
                              </span>
                            </ComboboxItem>
                          ))}
                        </ComboboxGroup>
                      )}
                      {unplacedLive.length > 0 && (
                        <ComboboxGroup>
                          <ComboboxGroupLabel>
                            Working / Unplaced ({unplacedLive.length})
                          </ComboboxGroupLabel>
                          {unplacedLive.map((e) => (
                            <ComboboxItem
                              key={e.scheduleId}
                              value={String(e.scheduleId)}
                              label={e.name}
                            >
                              <span className="truncate">{e.name}</span>
                              <span className="font-mono text-ink-mute">
                                {e.visibleBodyRowCount}r
                              </span>
                            </ComboboxItem>
                          ))}
                        </ComboboxGroup>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
              ) : (
                <Combobox
                  value={fixtureSchedule.id}
                  onValueChange={(next: string | null) => pickFixtureSchedule(next)}
                  autoHighlight
                >
                  <ComboboxField className="w-full">
                    <ComboboxInput
                      aria-label="Jump to fixture schedule (Ctrl+G)"
                      placeholder={`Jump schedule (${work.schedules.length}) · Ctrl+G`}
                    />
                    <ComboboxClear aria-label="Clear">×</ComboboxClear>
                    <ComboboxTrigger aria-label="Open fixture schedules">▾</ComboboxTrigger>
                  </ComboboxField>
                  <ComboboxContent sideOffset={4} align="start">
                    <ComboboxEmpty>No matching schedule.</ComboboxEmpty>
                    <ComboboxList>
                      <ComboboxGroup>
                        <ComboboxGroupLabel>
                          Placed on Sheets ({placedFixture.length})
                        </ComboboxGroupLabel>
                        {placedFixture.map((sch) => (
                          <ComboboxItem key={sch.id} value={sch.id} label={sch.def.name}>
                            <span className="truncate">{sch.def.name}</span>
                            <span className="font-mono text-ink-2">
                              {(SHEETS[sch.def.name] ?? []).join(",")}
                            </span>
                          </ComboboxItem>
                        ))}
                      </ComboboxGroup>
                      {unplacedFixture.length > 0 && (
                        <ComboboxGroup>
                          <ComboboxGroupLabel>
                            Working / Unplaced ({unplacedFixture.length})
                          </ComboboxGroupLabel>
                          {unplacedFixture.map((sch) => (
                            <ComboboxItem key={sch.id} value={sch.id} label={sch.def.name}>
                              <span className="truncate">{sch.def.name}</span>
                              <span className="font-mono text-ink-mute">unplaced</span>
                            </ComboboxItem>
                          ))}
                        </ComboboxGroup>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
              )}
            </div>

            {/* Honest Source Switcher (House Rule 8) */}
            <Switcher<SourceMode>
              label="Data source"
              value={source}
              options={[
                {
                  value: "live",
                  label: "Live Revit",
                  hint: live.label,
                },
                {
                  value: "fixture",
                  label: "Fixture",
                  hint: "Synthetic MEP project stand-in with PDF submittal evidence",
                },
              ]}
              onChange={setSource}
            />

            {isLive ? (
              live.documents.length > 1 ? (
                <select
                  aria-label="Open Revit document"
                  value={live.selectedDoc?.id ?? ""}
                  onChange={(e) => live.selectDoc(e.target.value)}
                  className="max-w-44 truncate rounded-(--radius) border border-line bg-(--page) px-1.5 py-0.5 font-mono text-ink"
                >
                  {live.documents.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.title} {d.revitVersion ? `(${d.revitVersion})` : ""}
                    </option>
                  ))}
                </select>
              ) : (
                <Chip tone={live.status === "connected" ? "done" : "caution"}>{live.label}</Chip>
              )
            ) : (
              <Chip
                dashed
                hint="Synthetic MEP model & stand-in PDF submittal; nothing writes to Revit"
              >
                Fixture · synthetic
              </Chip>
            )}

            {/* Right-aligned Instrument Controls */}
            <div className="ml-auto flex flex-none items-center gap-1.5">
              {lens === "sheet" && (
                <Button
                  kind="framed"
                  label="Type Map"
                  pressed={typeMap}
                  hint="Highlight sibling rows that share the active cell's Revit Type"
                  onPress={() => setTypeMap((v) => !v)}
                />
              )}

              <Button
                kind="framed"
                label="Capture Spec"
                hint={
                  isLive
                    ? "Call live schedule.capture and inspect JSON in editor"
                    : "Fold schedule fields into $include spec JSON"
                }
                pressed={drawer === "spec"}
                onPress={() => void runCaptureSpec()}
              />

              {!isLive && (
                <>
                  <Button
                    kind="framed"
                    label={`Evidence${openPeaCount ? ` (${openPeaCount})` : ""}`}
                    pressed={drawer === "evidence"}
                    hint="Review Pea PDF readings (A accepts · X drops) and persistent target evidence"
                    onPress={() => setDrawer(drawer === "evidence" ? null : "evidence")}
                  />
                  <CommitButton />
                  <Button
                    kind="quiet"
                    iconOnly
                    icon="↺"
                    label="Reset fixture Work"
                    onPress={resetWork}
                  />
                </>
              )}
            </div>
          </header>

          {/* Main Full-Viewport Body: 3 Lenses over ONE target-keyed Values surface */}
          {isLive && live.status !== "connected" ? (
            <div className="grid flex-1 place-content-center gap-3 p-gutter text-center">
              <p className="font-strong">
                {live.status === "checking"
                  ? "Checking for a live Revit session…"
                  : live.status === "no-doc"
                    ? "Revit is running, but no project document is open."
                    : "No live Revit session is connected to this Host."}
              </p>
              <p className="font-mono text-ink-2">
                Live mode never shows fake numbers (House Rule 8). Open a project in Revit (e.g.
                Chadds R25) or switch to Fixture.
              </p>
              <div className="flex justify-center gap-2">
                <Button
                  kind="commit"
                  label="Switch to Fixture"
                  onPress={() => setSource("fixture")}
                />
              </div>
            </div>
          ) : lens === "sheet" ? (
            isLive ? (
              <LiveSheetLens
                catalogState={liveCatalog.state}
                detailState={liveDetail.state}
                selectedScheduleId={liveScheduleId}
                openTabIds={liveTabs}
                typeMap={typeMap}
                onPickSchedule={(id) => {
                  setLiveScheduleId(id);
                  setLiveTabs((prev) => (prev.includes(id) ? prev : [...prev, id]));
                }}
                onRefresh={() => {
                  liveCatalog.refresh();
                  liveDetail.refresh();
                }}
                onSwitchFixture={() => setSource("fixture")}
              />
            ) : (
              <FixtureSheetLens
                schedule={fixtureSchedule}
                openTabIds={fixtureTabs}
                typeMap={typeMap}
                landed={landed}
                onPickSchedule={pickFixtureSchedule}
                onOpenEvidence={openEvidenceFor}
              />
            )
          ) : lens === "loom" ? (
            isLive ? (
              <LiveLoomLens
                catalogState={liveCatalog.state}
                onOpenScheduleInSheet={(id) => {
                  setLiveScheduleId(id);
                  setLiveTabs((prev) => (prev.includes(id) ? prev : [...prev, id]));
                  go({ lens: "sheet" });
                }}
              />
            ) : (
              <FixtureLoomLens onOpenScheduleInSheet={pickFixtureSchedule} />
            )
          ) : isLive ? (
            <LiveLoadedFamiliesLens
              familiesState={liveFamilies.state}
              onRefresh={liveFamilies.refresh}
              onSwitchFixture={() => setSource("fixture")}
            />
          ) : (
            <FixtureLoadedFamiliesLens />
          )}
        </div>

        {/* Collapsible Slide-Over Drawer: Evidence & Review + Captured Spec JSON */}
        <Drawer
          open={drawer !== null}
          onOpenChange={(open) => {
            if (!open) setDrawer(null);
          }}
          side="right"
          modal
        >
          <DrawerContent style={{ inlineSize: "min(960px, 94vw)" }}>
            <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
              <div className="min-w-0">
                <DrawerTitle>
                  {drawer === "spec"
                    ? `Captured Spec · ${capturedMeta?.name ?? (isLive ? "Live Revit" : fixtureSchedule.def.name)}`
                    : "Evidence & Review Drawer"}
                </DrawerTitle>
                <DrawerDescription>
                  {drawer === "spec"
                    ? (capturedMeta?.note ??
                      "Portable JSON schedule definition validated against schema.")
                    : "Zoomed PDF crop provenance (A accepts · X drops). Target-owned evidence outlives commit."}
                </DrawerDescription>
              </div>
              <div className="flex flex-none items-center gap-2">
                {!isLive && (
                  <Switcher<"evidence" | "spec">
                    label="Drawer tab"
                    value={drawer === "spec" ? "spec" : "evidence"}
                    options={[
                      { value: "evidence", label: "Evidence & Review" },
                      { value: "spec", label: "Captured Spec" },
                    ]}
                    onChange={(next) => {
                      if (next === "spec") void runCaptureSpec();
                      else setDrawer("evidence");
                    }}
                  />
                )}
                <DrawerClose data-control="quiet">Esc · Close</DrawerClose>
              </div>
            </div>

            <div className="mt-2 flex min-h-0 flex-1 flex-col overflow-hidden">
              {drawer === "evidence" ? (
                <EvidenceReviewPanel
                  selectedKey={selectedEvidenceKey}
                  onSelectKey={setSelectedEvidenceKey}
                  onLocateTarget={locateTargetInSheet}
                />
              ) : (
                <div className="flex min-h-0 flex-1 flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-2">
                      <Chip
                        dashed={!isLive}
                        tone={capturedMeta?.error ? "alarm" : isLive ? "done" : undefined}
                      >
                        {isLive ? "Live · schedule.capture" : "Fixture · folded $include"}
                      </Chip>
                      {capturedMeta?.busy && (
                        <span className="font-mono text-ink-2">Capturing from Revit…</span>
                      )}
                      {capturedMeta?.error && (
                        <span data-tone="alarm" className="font-mono">
                          {capturedMeta.error}
                        </span>
                      )}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Button
                        kind="framed"
                        label="Re-capture"
                        onPress={() => void runCaptureSpec()}
                      />
                      <Button
                        kind="quiet"
                        label="Copy JSON"
                        onPress={() => void navigator.clipboard?.writeText(capturedJson)}
                      />
                    </div>
                  </div>
                  <div className="r2s-json min-h-0 flex-1 overflow-auto">
                    <JsonEditor
                      aria-label="Captured schedule specification JSON"
                      value={capturedJson}
                      onChange={setCapturedJson}
                      schema={isLive ? undefined : SCHEDULE_SPEC_SCHEMA}
                      className="h-full"
                    />
                  </div>
                </div>
              )}
            </div>
          </DrawerContent>
        </Drawer>
      </Surface>
    </div>
  );
}
