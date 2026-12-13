/**
 * Round 2 Synthesis Plane 3: Standards (`/proto-r2-standards` — "Unified Specs & Fleet Migrator Timetable").
 *
 * Unifies Family Foundry Migrator Patches, Firm Schedule Batches/Specs, and Shared `$include`
 * Capability Fragments into one 3-pane instrument, live-wired to Chadds R25 via `useMachine()`
 * and real Host ops (`revit.catalog.schedules`, `revit.catalog.loaded-families`, `families.plan`,
 * `schedule.capture`).
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Problem } from "@pe/ui/editor";
import { List, useCollection, type Node } from "@pe/ui/list";
import { Pane, Split, Surface } from "@pe/ui/pane";
import { Button, Chip, Switcher } from "@pe/ui/write";
import { AuthoringPane } from "./authoring-pane.tsx";
import {
  BATCH_ID,
  FIXTURE_FLEET,
  FIXTURE_MISSING_PARAMS,
  INITIAL_LIBRARY,
  INITIAL_TEXTS,
  batchScheduleIds,
  buildFixtureObservedSchedules,
  fragmentOwningParam,
  normalizeScheduleName,
  patchesUsingFragment,
  planSchedule,
  schedulesUsingFragment,
  type LibraryItem,
  type SchedulePlan,
  type StandardsTexts,
} from "./data.ts";
import { useLiveRevit } from "./live-revit.ts";
import {
  FamilyPatchTimetable,
  FragmentImpactTimetable,
  ScheduleBatchTimetable,
} from "./timetables.tsx";
import "./r2-standards.css";

export interface StandardsSearch {
  readonly adopt?: string;
  readonly item?: string;
  readonly mode?: "live" | "fixture";
  readonly family?: string;
  readonly schedule?: string;
}

export interface StandardsPlaneProps {
  readonly search: StandardsSearch;
  readonly onSearch: (patch: Partial<StandardsSearch>) => void;
  readonly onNavigateRoute: (to: string, search?: Record<string, string>) => void;
}

/**
 * Single-instance full-stage mount: `R4Frame` mounts unregistered prototype routes twice (once
 * active in Pea's dock, once inert in the tools slot). Only the non-inert mount draws, occupying
 * the full window cleanly below the shell's top rail.
 */
export function StandardsPlaneMount(props: StandardsPlaneProps) {
  const probe = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = probe.current;
    if (!el || el.closest("[inert]")) return;
    setTop(el.closest("[data-r4-desk]")?.getBoundingClientRect().top ?? 0);
  }, []);
  return (
    <div ref={probe} className="contents">
      {top !== null && (
        <div className="r2s-stage" style={{ insetBlockStart: top }}>
          <Surface>
            <StandardsWorkspace {...props} />
          </Surface>
        </div>
      )}
    </div>
  );
}

type ShelfRow = { readonly head: string } | { readonly entry: LibraryItem };

const VERDICT_TONE: Readonly<
  Record<SchedulePlan["verdict"], "done" | "caution" | "alarm" | undefined>
> = {
  matches: "done",
  update: undefined,
  create: undefined,
  blocked: "caution",
  invalid: "alarm",
};

function StandardsWorkspace({ search, onSearch, onNavigateRoute }: StandardsPlaneProps) {
  const live = useLiveRevit();
  const [texts, setTexts] = useState<StandardsTexts>(() => INITIAL_TEXTS);
  const [capturedItems, setCapturedItems] = useState<readonly LibraryItem[]>([]);
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const [modeOverride, setModeOverride] = useState<"live" | "fixture" | null>(search.mode ?? null);
  const [adoptedApplied, setAdoptedApplied] = useState<string | null>(null);

  const hasLiveDoc = live.activeDoc !== null;
  const isLive = modeOverride === "fixture" ? false : modeOverride === "live" ? true : hasLiveDoc;

  const library = useMemo<readonly LibraryItem[]>(
    () => [...INITIAL_LIBRARY, ...capturedItems],
    [capturedItems],
  );

  const activeItemId =
    search.item && library.some((x) => x.id === search.item)
      ? search.item
      : search.adopt
        ? "patch/HP"
        : "patch/HP";
  const activeItem = library.find((x) => x.id === activeItemId) ?? library[0]!;

  const fixtureObserved = useMemo(() => buildFixtureObservedSchedules(texts), [texts]);
  const observedSchedulesByName = isLive ? live.schedulesByName : fixtureObserved;

  const schedulePlans = useMemo(() => {
    const map = new Map<string, SchedulePlan>();
    const missingCheck = (param: string) => (isLive ? false : FIXTURE_MISSING_PARAMS.has(param));
    for (const entry of library) {
      if (entry.kind !== "schedule") continue;
      map.set(entry.id, planSchedule(texts, entry.id, observedSchedulesByName, missingCheck));
    }
    return map;
  }, [library, texts, observedSchedulesByName, isLive]);

  const liveOnlySchedules = useMemo(() => {
    if (!isLive) return [];
    const firmNames = new Set(
      [...schedulePlans.values()].map((p) => normalizeScheduleName(p.name)),
    );
    return live.schedules.filter((s) => !firmNames.has(normalizeScheduleName(s.name)));
  }, [isLive, live.schedules, schedulePlans]);

  const fragmentStats = useMemo(() => {
    const map = new Map<string, { schedules: number; patches: number }>();
    for (const entry of library) {
      if (entry.kind !== "fragment") continue;
      const fragId = entry.id.replace(/^_fields\//, "");
      map.set(entry.id, {
        schedules: schedulesUsingFragment(texts, library, fragId).length,
        patches: patchesUsingFragment(texts, library, fragId).length,
      });
    }
    return map;
  }, [library, texts]);

  const shelfNodes = useMemo<Node<ShelfRow>[]>(() => {
    const group = (key: string, head: string, items: readonly LibraryItem[]): Node<ShelfRow> => ({
      key,
      item: { head },
      children: items.map((entry) => ({ key: entry.id, item: { entry } })),
    });
    return [
      group(
        "g:patches",
        "Family Patches",
        library.filter((e) => e.kind === "patch"),
      ),
      group(
        "g:schedules",
        "Schedule Batches & Specs",
        library.filter((e) => e.kind === "batch" || e.kind === "schedule"),
      ),
      group(
        "g:fragments",
        "Shared Capability Fragments ($include)",
        library.filter((e) => e.kind === "fragment"),
      ),
    ];
  }, [library]);

  const shelfCollection = useCollection<ShelfRow>({
    nodes: shelfNodes,
    text: (row) => {
      if ("head" in row) return row.head;
      const plan = schedulePlans.get(row.entry.id);
      return `${row.entry.title} ${row.entry.subtitle ?? ""} ${plan?.verdict ?? ""}`;
    },
    selected: useMemo(() => new Set([activeItem.id]), [activeItem.id]),
    onPick: (key) => {
      if (key.startsWith("g:")) return;
      onSearch({ item: key });
    },
  });

  const adoptParam = search.adopt?.trim() || null;
  const adoptFragment = useMemo(
    () => (adoptParam ? fragmentOwningParam(texts, adoptParam) : null),
    [adoptParam, texts],
  );
  const adoptMissingCount = useMemo(() => {
    if (!adoptParam) return 0;
    if (isLive) return live.loadedFamilies.length;
    return FIXTURE_FLEET.filter((f) => !f.existingParams.has(adoptParam)).length;
  }, [adoptParam, isLive, live.loadedFamilies.length]);

  const handleStageAdopt = (paramName: string) => {
    const targetPatchId = /Fan/i.test(paramName) ? "patch/Fan" : "patch/HP";
    setAdoptedApplied(paramName);
    onSearch({ adopt: paramName, item: targetPatchId });
  };

  const handleCapturedSpec = (scheduleName: string, specJson: string) => {
    const safeSlug = scheduleName.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
    const id = `Captured/${safeSlug || "Schedule"}`;
    setTexts((prev) => ({ ...prev, [id]: specJson }));
    setCapturedItems((prev) =>
      prev.some((x) => x.id === id)
        ? prev
        : [
            ...prev,
            {
              id,
              kind: "schedule",
              title: `${safeSlug}.json`,
              subtitle: scheduleName,
              source: "captured",
            },
          ],
    );
    onSearch({ item: id });
  };

  const activeSchedulePlans = useMemo<readonly SchedulePlan[]>(() => {
    if (activeItem.kind === "batch") {
      return batchScheduleIds(texts, activeItem.id || BATCH_ID)
        .map((id) => schedulePlans.get(id))
        .filter((x): x is SchedulePlan => Boolean(x));
    }
    if (activeItem.kind === "schedule") {
      const one = schedulePlans.get(activeItem.id);
      return one ? [one] : [];
    }
    return [];
  }, [activeItem, texts, schedulePlans]);

  return (
    <div className="r2s-root">
      {/* Top Instrument Bar */}
      <header className="r2s-rail">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-strong">Standards</span>
          <span className="text-ink-2">Unified Specs &amp; Fleet Migrator Timetable</span>
          <Chip
            dashed={!isLive || !hasLiveDoc}
            tone={isLive && hasLiveDoc ? "done" : isLive ? "caution" : undefined}
          >
            {isLive
              ? hasLiveDoc
                ? `Live · ${live.activeDoc?.title}${live.activeDoc?.revitYear ? ` (R${live.activeDoc.revitYear})` : ""}`
                : "Live · no open Revit document"
              : "Fixture · Eagle Mountain MEP.rvt"}
          </Chip>
          {isLive && live.loading && <span className="font-mono text-ink-2">reading Revit…</span>}
          {isLive && live.error && (
            <span className="truncate font-mono" data-tone="alarm" data-hint={live.error}>
              {live.error}
            </span>
          )}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {live.docs.length > 1 && isLive && (
            <select
              aria-label="Active Revit document"
              data-control=""
              value={live.activeDoc?.key ?? ""}
              onChange={(e) => live.selectDocKey(e.target.value)}
            >
              {live.docs.map((d) => (
                <option key={d.key} value={d.key}>
                  {d.title}
                </option>
              ))}
            </select>
          )}
          <Switcher<"live" | "fixture">
            label="Data source"
            value={isLive ? "live" : "fixture"}
            onChange={(next) => {
              setModeOverride(next);
              onSearch({ mode: next });
            }}
            options={[
              {
                value: "live",
                label: hasLiveDoc ? "Live Revit" : "Live Revit (idle)",
                hint: hasLiveDoc
                  ? `Connected to ${live.activeDoc?.title} via revit.catalog.* & families.plan`
                  : "No open Revit project document detected in useMachine() yet",
              },
              {
                value: "fixture",
                label: "Fixture",
                hint: "Firm sample specs & 54-family Eagle Mountain fixture",
              },
            ]}
          />
          {isLive && (
            <Button
              kind="quiet"
              label={live.refreshedAt ? `Refresh (${live.refreshedAt})` : "Refresh"}
              onPress={live.refresh}
            />
          )}
          <Button
            kind="quiet"
            nav="forward"
            label="Values ↗"
            hint="Open /proto-r2-sheet"
            onPress={() => onNavigateRoute("/proto-r2-sheet")}
          />
          <Button
            kind="quiet"
            nav="forward"
            label="Structure ↗"
            hint="Open /proto-r2-family"
            onPress={() => onNavigateRoute("/proto-r2-family")}
          />
        </div>
      </header>

      {/* Loom Void-Cell Handoff Banner (?adopt=<paramName>) */}
      {adoptParam && (
        <section className="r2s-handoff" aria-label="Loom void-cell handoff">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Chip tone="caution">Loom void-cell handoff</Chip>
            <span>
              Adopt missing parameter{" "}
              <strong className="font-mono font-strong">{adoptParam}</strong>
              {adoptFragment && (
                <span className="text-ink-2">
                  {" "}
                  (owned by <span className="font-strong">$include:{adoptFragment.label}</span>)
                </span>
              )}
              {" · "}
              <span className="font-mono">{adoptMissingCount}</span>{" "}
              {isLive ? "loaded families in scope" : "families missing this parameter"}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              kind="commit"
              label={
                adoptedApplied === adoptParam
                  ? "Share patch staged in timetable"
                  : "Stage targeted Share patch"
              }
              onPress={() => handleStageAdopt(adoptParam)}
            />
            {adoptFragment && (
              <Button
                kind="quiet"
                label={`Inspect ${adoptFragment.label}`}
                onPress={() => onSearch({ item: adoptFragment.path })}
              />
            )}
            <Button
              kind="quiet"
              label="Dismiss"
              onPress={() => {
                setAdoptedApplied(null);
                onSearch({ adopt: undefined });
              }}
            />
          </div>
        </section>
      )}

      {/* Three-Pane Unified Standards Surface */}
      <div className="flex min-h-0 flex-1">
        <Split
          id="r2s-main-split"
          axis="row"
          sized={{ side: "start", px: 300, max: 420 }}
          startSide={{ fold: "Standards", floor: 240 }}
          start={
            <Pane
              id="r2s-shelf-pane"
              title="Standards Library"
              body="flush"
              scroll="clip"
              actions={
                <span className="font-mono text-ink-2">
                  {library.filter((x) => x.kind === "patch").length}p ·{" "}
                  {library.filter((x) => x.kind === "schedule").length}s ·{" "}
                  {library.filter((x) => x.kind === "fragment").length}f
                </span>
              }
            >
              <div className="r2s-shelf min-h-0 flex-1">
                <List
                  of={shelfCollection}
                  label="Firm Standards Library"
                  search={{ label: "Search standards", placeholder: "patch, schedule, $include…" }}
                  row={(row) => {
                    if ("head" in row) return { title: row.head };
                    const e = row.entry;
                    if (e.kind === "patch") {
                      return {
                        title: e.title,
                        sub: e.subtitle,
                        trail: <span className="font-mono text-ink-2">patch</span>,
                      };
                    }
                    if (e.kind === "batch") {
                      return {
                        title: e.title,
                        sub: e.subtitle,
                        trail: <span className="font-mono text-ink-2">batch</span>,
                      };
                    }
                    if (e.kind === "fragment") {
                      const stats = fragmentStats.get(e.id);
                      return {
                        title: e.title,
                        sub: `$include:${e.id.slice(8)}`,
                        trail: (
                          <span
                            className="font-mono text-ink-2"
                            data-hint={`${stats?.schedules ?? 0} schedule specs and ${stats?.patches ?? 0} family patches consume this fragment`}
                          >
                            {stats?.schedules ?? 0}s · {stats?.patches ?? 0}p
                          </span>
                        ),
                      };
                    }
                    const plan = schedulePlans.get(e.id);
                    return {
                      title: e.title,
                      sub: plan?.name ?? e.subtitle,
                      trail: plan && (
                        <span className="font-mono" data-tone={VERDICT_TONE[plan.verdict]}>
                          {plan.verdict === "update"
                            ? `update ${plan.changeCount}`
                            : plan.verdict === "blocked"
                              ? `blocked`
                              : plan.verdict}
                        </span>
                      ),
                    };
                  }}
                />
              </div>
            </Pane>
          }
          end={
            <Split
              id="r2s-work-split"
              axis="row"
              sized={{ side: "start", px: 420, max: 620 }}
              startSide={{ fold: "Spec / JSON", floor: 280 }}
              start={
                <AuthoringPane
                  item={activeItem}
                  texts={texts}
                  onChangeText={(id, next) => setTexts((prev) => ({ ...prev, [id]: next }))}
                  onSelectItem={(id) => onSearch({ item: id })}
                  problems={problems}
                  onProblems={setProblems}
                />
              }
              end={
                activeItem.kind === "patch" ? (
                  <FamilyPatchTimetable
                    item={activeItem}
                    patchText={texts[activeItem.id] ?? ""}
                    isLive={isLive}
                    live={live}
                    adoptParam={adoptParam}
                    pickedFamily={search.family ?? null}
                    onPickFamily={(name) => onSearch({ family: name ?? undefined })}
                    onOpenFamilyRoute={(familyName) =>
                      onNavigateRoute("/proto-r2-family", { family: familyName })
                    }
                  />
                ) : activeItem.kind === "fragment" ? (
                  <FragmentImpactTimetable
                    item={activeItem}
                    texts={texts}
                    library={library}
                    schedulePlans={schedulePlans}
                    onSelectItem={(id) => onSearch({ item: id })}
                  />
                ) : (
                  <ScheduleBatchTimetable
                    item={activeItem}
                    plans={activeSchedulePlans}
                    liveOnlySchedules={liveOnlySchedules}
                    isLive={isLive}
                    live={live}
                    pickedSchedule={search.schedule ?? null}
                    onPickSchedule={(id) => onSearch({ schedule: id ?? undefined })}
                    onSelectItem={(id) => onSearch({ item: id })}
                    onStageAdoptParam={handleStageAdopt}
                    onOpenSheetRoute={(scheduleName) =>
                      onNavigateRoute("/proto-r2-sheet", { schedule: scheduleName })
                    }
                    onCapturedSpec={handleCapturedSpec}
                  />
                )
              }
            />
          }
        />
      </div>
    </div>
  );
}
