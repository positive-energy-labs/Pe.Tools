/**
 * Live Revit bridge adapter for `/proto-r2-standards`.
 *
 * Uses `useMachine()` to detect an open Revit project document and calls the real Host ops through
 * the sanctioned Host door (`#/frame/host-call` → `callHostOp`):
 * - `revit.catalog.schedules` (real Chadds R25 schedules vs. the 27 firm standards)
 * - `revit.catalog.loaded-families` (real loaded families for the Family Patch timetable)
 * - `families.plan` (real TransactRead dry-run returning planHash, changes, refusals, warnings)
 * - `schedule.capture` (real schedule definition capture into the library)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FamiliesPlan,
  RevitCatalogLoadedFamilies,
  RevitCatalogSchedules,
  ScheduleCapture,
} from "@pe/host-contracts/generated";
import { readOp } from "#/frame/host-call";
import { machineOf } from "#/machine/model";
import { useMachine } from "#/machine/use-machine";
import {
  normalizeScheduleName,
  shortHash,
  type FamilyPlan,
  type FamilyStepId,
  type FleetFamily,
  type ObservedSchedule,
  type StepPlan,
} from "./data.ts";

export interface LiveProjectDoc {
  readonly key: string;
  readonly session: string;
  readonly title: string;
  readonly isActive: boolean;
  readonly revitYear: string | null;
}

export type LiveFamilyPlanEntry = FamiliesPlan.Res.FamilyFoundryFamilyPlanData;
export type LiveFamilyPlanDiagnostic = FamiliesPlan.Res.FamilyFoundryDiagnostic;

export interface LivePlanRunState {
  readonly status: "idle" | "running" | "ready" | "error";
  readonly ranAt: string | null;
  readonly specJson: string | null;
  readonly byName: ReadonlyMap<string, LiveFamilyPlanEntry>;
  readonly diagnostics: readonly LiveFamilyPlanDiagnostic[];
  readonly error: string | null;
}

export interface LiveRevitState {
  readonly docs: readonly LiveProjectDoc[];
  readonly activeDoc: LiveProjectDoc | null;
  readonly selectDocKey: (key: string) => void;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refreshedAt: string | null;
  readonly refresh: () => void;
  readonly schedules: readonly ObservedSchedule[];
  readonly schedulesByName: ReadonlyMap<string, ObservedSchedule>;
  readonly loadedFamilies: readonly FleetFamily[];
  readonly totalLoadedFamilies: number;
  readonly planRun: LivePlanRunState;
  readonly runFamiliesPlan: (specJson: string, familyNames: readonly string[]) => Promise<void>;
  readonly captureSchedule: (
    scheduleId: number,
  ) => Promise<{ scheduleName: string; specJson: string } | { error: string }>;
}

const EMPTY_PLAN: LivePlanRunState = {
  status: "idle",
  ranAt: null,
  specJson: null,
  byName: new Map(),
  diagnostics: [],
  error: null,
};

function mapCatalogSchedule(
  entry: RevitCatalogSchedules.Res.ScheduleCatalogEntry,
): ObservedSchedule {
  return {
    scheduleId: entry.scheduleId,
    name: entry.name,
    categoryName: entry.categoryName ?? null,
    viewTemplateName: entry.viewTemplateName ?? null,
    isItemized: entry.isItemized,
    fields: (entry.parameterUsages ?? []).map((u) => ({
      parameterName: u.parameter?.identity?.name ?? u.fieldName,
      columnHeading: u.columnHeading || u.fieldName,
      headerGroup: null,
      isHidden: u.isHidden,
    })),
    filters: (entry.filters ?? []).map((f) => ({
      FieldName: f.fieldName,
      FilterType: f.filterType,
      Value: f.value ?? "",
    })),
    sort: [],
    sheetNumbers: (entry.sheetPlacements ?? []).map((p) => p.sheetNumber),
    visibleRowCount: entry.visibleBodyRowCount,
  };
}

function mapLoadedFamily(
  entry: RevitCatalogLoadedFamilies.Res.LoadedFamilyCatalogEntry,
): FleetFamily {
  return {
    name: entry.familyName,
    category: entry.categoryName ?? "Uncategorized",
    patch: "Live",
    placed: entry.placedInstanceCount,
    typeCount: entry.typeCount || entry.types.length || 1,
    types: entry.types.map((t) => t.typeName),
    paramCount: 0,
    legacy: {},
    existingParams: new Set(),
    hasElectricalConnector: false,
    diskDrift: null,
    held: null,
    liveFamilyId: entry.familyId,
  };
}

function bucketChangeStep(change: FamiliesPlan.Res.FamilyFoundryChangeData): FamilyStepId {
  const section = change.section.toLowerCase();
  const kind = change.kind.toLowerCase();
  if (change.mappedFrom) return "map";
  if (section.includes("connector")) return "wire";
  if (kind.includes("remove") || kind.includes("delete") || kind.includes("purge")) return "clean";
  if (section.includes("sort") || kind.includes("order")) return "sort";
  if (
    section.includes("type") ||
    kind.includes("formula") ||
    kind.includes("value") ||
    kind.includes("set")
  ) {
    return "set";
  }
  return "share";
}

const showJsonValue = (v: unknown): string =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"
    ? String(v)
    : JSON.stringify(v);

/** Project a real `families.plan` response entry onto the 6 railway timetable stops. */
export function liveEntryToFamilyPlan(family: FleetFamily, entry: LiveFamilyPlanEntry): FamilyPlan {
  const buckets: Record<FamilyStepId, string[]> = {
    share: [],
    map: [],
    set: [],
    wire: [],
    clean: [],
    sort: [],
  };
  for (const ch of entry.changes) {
    const step = bucketChangeStep(ch);
    const arrow =
      ch.before != null && ch.after != null
        ? `${showJsonValue(ch.before)} → ${showJsonValue(ch.after)}`
        : ch.after != null
          ? `→ ${showJsonValue(ch.after)}`
          : ch.mappedFrom
            ? `${ch.mappedFrom} → ${ch.key}`
            : ch.kind;
    buckets[step].push(`[${ch.section}] ${ch.key} (${ch.kind}) ${arrow}`);
  }
  for (const eff of entry.runEffects) {
    const low = eff.toLowerCase();
    if (low.includes("sort")) buckets.sort.push(eff);
    else if (low.includes("clean") || low.includes("purge")) buckets.clean.push(eff);
    else if (low.includes("connect") || low.includes("wire")) buckets.wire.push(eff);
    else buckets.set.push(eff);
  }

  const firstRefusal = entry.refusals[0]?.message ?? null;
  const makeStep = (id: FamilyStepId): StepPlan => {
    const lines = buckets[id];
    const stepRefusal = entry.refusals.find((r) =>
      id === "share"
        ? r.path.includes("param") || r.code.includes("family")
        : id === "wire"
          ? r.path.includes("connector")
          : id === "set"
            ? r.path.includes("formula") || r.path.includes("type") || r.path.includes("value")
            : false,
    );
    if (stepRefusal) {
      return { cell: "refused", lines, refusal: stepRefusal.message, changes: 0 };
    }
    if (entry.familyId == null && firstRefusal) {
      return { cell: "refused", lines: [], refusal: firstRefusal, changes: 0 };
    }
    if (lines.length === 0) return { cell: "·", lines: [], refusal: null, changes: 0 };
    const cell =
      id === "share"
        ? `+${lines.length}`
        : id === "map"
          ? `${lines.length}→`
          : id === "clean"
            ? `−${lines.length}`
            : id === "sort"
              ? "sort"
              : `${lines.length}Δ`;
    return { cell, lines, refusal: null, changes: lines.length };
  };

  const steps: Record<FamilyStepId, StepPlan> = {
    share: makeStep("share"),
    map: makeStep("map"),
    set: makeStep("set"),
    wire: makeStep("wire"),
    clean: makeStep("clean"),
    sort: makeStep("sort"),
  };
  return {
    family,
    steps,
    refusal: firstRefusal,
    changes: entry.changes.length + entry.runEffects.length,
    basis: entry.planHash ? entry.planHash.slice(0, 7) : shortHash(family.name),
    livePlanHash: entry.planHash || null,
    liveRunEffects: entry.runEffects,
    liveWarnings: entry.warnings.map((w) => `[${w.severity}] ${w.message}`),
  };
}

export function useLiveRevit(): LiveRevitState {
  const { reading, fixture: machineIsFixture } = useMachine();
  const machine = machineOf(reading);

  const docs = useMemo<readonly LiveProjectDoc[]>(() => {
    if (machineIsFixture || !machine?.revit.sessions) return [];
    const found: LiveProjectDoc[] = [];
    for (const s of machine.revit.sessions) {
      const att = s.attachment;
      if (!att?.documents) continue;
      const revitYear =
        "revitVersion" in s.row && typeof s.row.revitVersion === "string"
          ? s.row.revitVersion
          : null;
      for (const d of att.documents) {
        if (d.isFamilyDocument || !d.key) continue;
        found.push({
          key: d.key,
          session: d.session || att.session,
          title: d.title,
          isActive: d.isActive,
          revitYear,
        });
      }
    }
    return found.sort((a, b) => Number(b.isActive) - Number(a.isActive));
  }, [machine, machineIsFixture]);

  const [selectedDocKey, setSelectedDocKey] = useState<string | null>(null);
  const activeDoc = useMemo(
    () => docs.find((d) => d.key === selectedDocKey) ?? docs[0] ?? null,
    [docs, selectedDocKey],
  );

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [schedules, setSchedules] = useState<readonly ObservedSchedule[]>([]);
  const [loadedFamilies, setLoadedFamilies] = useState<readonly FleetFamily[]>([]);
  const [totalLoadedFamilies, setTotalLoadedFamilies] = useState(0);
  const [planRun, setPlanRun] = useState<LivePlanRunState>(EMPTY_PLAN);
  const [refreshTick, setRefreshTick] = useState(0);
  const reqSeq = useRef(0);

  const refresh = useCallback(() => setRefreshTick((n) => n + 1), []);

  useEffect(() => {
    if (!activeDoc) {
      setSchedules([]);
      setLoadedFamilies([]);
      setTotalLoadedFamilies(0);
      setError(null);
      setLoading(false);
      return;
    }
    const seq = ++reqSeq.current;
    setLoading(true);
    setError(null);
    setPlanRun(EMPTY_PLAN);

    void Promise.all([
      readOp(
        "revit.catalog.schedules",
        {
          includeTemplates: false,
          projection: {
            view: "Rows",
            includeFilters: true,
            includeParameterUsages: true,
            includeSheetPlacements: true,
          },
          budget: { maxEntries: 500 },
        } satisfies RevitCatalogSchedules.Req.Request,
        activeDoc.key,
        activeDoc.session,
      ) as Promise<RevitCatalogSchedules.Res.Response>,
      readOp(
        "revit.catalog.loaded-families",
        {
          filter: { placementScope: "AllLoaded" },
          projection: { view: "Rows" },
          budget: { maxEntries: 5000, maxSamplesPerEntry: 200 },
        } satisfies RevitCatalogLoadedFamilies.Req.Request,
        activeDoc.key,
        activeDoc.session,
      ) as Promise<RevitCatalogLoadedFamilies.Res.Response>,
    ])
      .then(([schedRes, famRes]) => {
        if (reqSeq.current !== seq) return;
        const mappedSchedules = (schedRes.entries ?? [])
          .filter((e) => !e.isTemplate)
          .map(mapCatalogSchedule);
        const mappedFamilies = (famRes.families ?? []).map(mapLoadedFamily);
        setSchedules(mappedSchedules);
        setLoadedFamilies(mappedFamilies);
        setTotalLoadedFamilies(famRes.summary?.totalFamilies ?? mappedFamilies.length);
        setRefreshedAt(
          new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          }),
        );
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (reqSeq.current !== seq) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
  }, [activeDoc, refreshTick]);

  const schedulesByName = useMemo(
    () => new Map(schedules.map((s) => [normalizeScheduleName(s.name), s])),
    [schedules],
  );

  const runFamiliesPlan = useCallback(
    async (specJson: string, familyNames: readonly string[]) => {
      if (!activeDoc) {
        setPlanRun({
          ...EMPTY_PLAN,
          status: "error",
          error: "No live Revit project document is connected.",
        });
        return;
      }
      if (familyNames.length === 0) {
        setPlanRun({
          ...EMPTY_PLAN,
          status: "error",
          error: "Select at least one loaded family to dry-run.",
        });
        return;
      }
      setPlanRun((prev) => ({
        ...prev,
        status: "running",
        specJson,
        error: null,
      }));
      try {
        const res = (await readOp(
          "families.plan",
          {
            specJson,
            familyNames: [...familyNames],
          } satisfies FamiliesPlan.Req.Request,
          activeDoc.key,
          activeDoc.session,
        )) as FamiliesPlan.Res.Response;
        const nextByName = new Map((res.families ?? []).map((entry) => [entry.familyName, entry]));
        setPlanRun({
          status: "ready",
          ranAt: new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          }),
          specJson,
          byName: nextByName,
          diagnostics: res.diagnostics ?? [],
          error: null,
        });
      } catch (err: unknown) {
        setPlanRun((prev) => ({
          ...prev,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    [activeDoc],
  );

  const captureSchedule = useCallback(
    async (scheduleId: number) => {
      if (!activeDoc) return { error: "No live Revit project document is connected." };
      try {
        const res = (await readOp(
          "schedule.capture",
          { scheduleId } satisfies ScheduleCapture.Req.Request,
          activeDoc.key,
          activeDoc.session,
        )) as ScheduleCapture.Res.Response;
        return { scheduleName: res.scheduleName, specJson: res.specJson };
      } catch (err: unknown) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    [activeDoc],
  );

  return {
    docs,
    activeDoc,
    selectDocKey: setSelectedDocKey,
    loading,
    error,
    refreshedAt,
    refresh,
    schedules,
    schedulesByName,
    loadedFamilies,
    totalLoadedFamilies,
    planRun,
    runFamiliesPlan,
    captureSchedule,
  };
}
