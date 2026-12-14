import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import {
  buildRevitSyncPlan,
  buildRhvacDiff,
  calcAvCloset,
  calcSaunaLoad,
  evaluateUnits,
  parseRhvacPreview,
} from "./calc";
import { cloneProjectFixture } from "./fixtures";
import type {
  Ashrae621Row,
  AvClosetCalcState,
  EvaluatedUnit,
  OverrideField,
  ParsedRhvacRow,
  PlantScenarioOption,
  ProjectConditions,
  ProjectFixture,
  ProjectId,
  RevitParamWriteRow,
  RhvacDiffItem,
  RoomRecord,
  SaunaCalcState,
  ScopeRecord,
  UnitRecord,
} from "./types";

export interface MansWorkbenchApi {
  projectId: ProjectId;
  switchProject: (id: ProjectId) => void;
  resetProject: () => void;
  fixture: ProjectFixture;
  evaluated: EvaluatedUnit[];
  evalByTag: Map<string, EvaluatedUnit>;
  selectedTag: string;
  setSelectedTag: (tag: string) => void;
  partyMode: boolean;
  setPartyMode: (on: boolean) => void;
  rhvacText: string;
  setRhvacText: (text: string) => void;
  parsedRhvac: ParsedRhvacRow[];
  diffs: RhvacDiffItem[];
  syncPlan: RevitParamWriteRow[];
  stagedChangeCount: number;
  lastCommitReceipt: string | null;
  // Mutations
  updateUnitModel: (tag: string, model: string) => void;
  updateUnitQty: (tag: string, qty: number) => void;
  updateUnitPeople: (tag: string, people: number) => void;
  updateUnitNotes: (tag: string, notes: string) => void;
  setOverride: (tag: string, field: OverrideField, value: number, reason: string) => void;
  clearOverride: (tag: string, field: OverrideField) => void;
  verifyOverride: (tag: string, field: OverrideField) => void;
  syncManjCfmToEquip: (tag: string, cfm: number) => void;
  applyRhvacLoadToUnit: (tag: string) => void;
  rezoneRoom: (roomId: string, nextSystemTag: string) => void;
  adoptRevitZoneForRoom: (roomId: string) => void;
  updateRoomAirflow: (
    roomId: string,
    patch: Partial<
      Pick<
        RoomRecord,
        | "terminalSupplyCfm"
        | "terminalReturnCfm"
        | "terminalExhaustCfm"
        | "oaSupplyCfm"
        | "transferAirCfm"
      >
    >,
  ) => void;
  snapRoomTerminalsToRhvac: (roomId: string) => void;
  updateConditions: (patch: Partial<ProjectConditions>) => void;
  updateConstants: (patch: Partial<ProjectConditions["constants"]>) => void;
  updateScope: (scopeId: string, patch: Partial<ScopeRecord>) => void;
  promotePlantScenario: (scenario: PlantScenarioOption) => void;
  updateAshrae621: (id: string, patch: Partial<Ashrae621Row>) => void;
  updateSauna: (patch: Partial<SaunaCalcState>) => void;
  toggleApplySauna: () => void;
  updateAvCloset: (patch: Partial<AvClosetCalcState>) => void;
  toggleApplyAvCloset: () => void;
  loadRevBRhvac: () => void;
  commitRevitSync: (selectedIds: string[]) => void;
}

const WorkbenchCtx = createContext<MansWorkbenchApi | null>(null);

export function MansWorkbenchProvider({ children }: { children: ReactNode }) {
  const [projectId, setProjectId] = useState<ProjectId>("chadds-ford");
  const [fixturesByProject, setFixturesByProject] = useState<Record<ProjectId, ProjectFixture>>(
    () => ({
      "chadds-ford": cloneProjectFixture("chadds-ford"),
      osuri: cloneProjectFixture("osuri"),
    }),
  );
  const [selectedByProject, setSelectedByProject] = useState<Record<ProjectId, string>>({
    "chadds-ford": "FC-1",
    osuri: "IU-3A",
  });
  const [rhvacByProject, setRhvacByProject] = useState<Record<ProjectId, string>>(() => ({
    "chadds-ford": cloneProjectFixture("chadds-ford").sampleRhvacPaste,
    osuri: cloneProjectFixture("osuri").sampleRhvacPaste,
  }));
  const [partyMode, setPartyMode] = useState(false);
  const [stagedChangeCount, setStagedChangeCount] = useState(0);
  const [lastCommitReceipt, setLastCommitReceipt] = useState<string | null>(null);

  const fixture = fixturesByProject[projectId];
  const selectedTag = selectedByProject[projectId];
  const rhvacText = rhvacByProject[projectId];

  const mutateFixture = (fn: (prev: ProjectFixture) => ProjectFixture, countChange = true) => {
    setFixturesByProject((all) => ({
      ...all,
      [projectId]: fn(all[projectId]),
    }));
    if (countChange) {
      setStagedChangeCount((c) => c + 1);
      setLastCommitReceipt(null);
    }
  };

  const evaluated = useMemo(
    () => evaluateUnits(fixture.units, fixture.rooms, fixture.conditions, fixture.catalog),
    [fixture.units, fixture.rooms, fixture.conditions, fixture.catalog],
  );

  const evalByTag = useMemo(() => new Map(evaluated.map((e) => [e.unit.tag, e])), [evaluated]);

  const parsedRhvac = useMemo(() => parseRhvacPreview(rhvacText), [rhvacText]);
  const diffs = useMemo(
    () => buildRhvacDiff(parsedRhvac, evaluated, fixture.rooms),
    [parsedRhvac, evaluated, fixture.rooms],
  );
  const syncPlan = useMemo(
    () => buildRevitSyncPlan(evaluated, fixture.rooms, fixture.scopes, fixture.conditions),
    [evaluated, fixture.rooms, fixture.scopes, fixture.conditions],
  );

  const api: MansWorkbenchApi = {
    projectId,
    switchProject: (id) => {
      setProjectId(id);
      setLastCommitReceipt(null);
    },
    resetProject: () => {
      const fresh = cloneProjectFixture(projectId);
      setFixturesByProject((all) => ({ ...all, [projectId]: fresh }));
      setRhvacByProject((all) => ({ ...all, [projectId]: fresh.sampleRhvacPaste }));
      setStagedChangeCount(0);
      setLastCommitReceipt(null);
    },
    fixture,
    evaluated,
    evalByTag,
    selectedTag,
    setSelectedTag: (tag) => setSelectedByProject((s) => ({ ...s, [projectId]: tag })),
    partyMode,
    setPartyMode,
    rhvacText,
    setRhvacText: (text) => setRhvacByProject((all) => ({ ...all, [projectId]: text })),
    parsedRhvac,
    diffs,
    syncPlan,
    stagedChangeCount,
    lastCommitReceipt,

    updateUnitModel: (tag, model) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) => (u.tag === tag ? { ...u, model } : u)),
      })),

    updateUnitQty: (tag, qty) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) =>
          u.tag === tag ? { ...u, qty: Math.max(1, Math.round(qty)) } : u,
        ),
      })),

    updateUnitPeople: (tag, people) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) =>
          u.tag === tag ? { ...u, people: Math.max(0, Math.round(people)) } : u,
        ),
      })),

    updateUnitNotes: (tag, notes) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) => (u.tag === tag ? { ...u, notes } : u)),
      })),

    setOverride: (tag, field, value, reason) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) =>
          u.tag === tag
            ? {
                ...u,
                overrides: {
                  ...u.overrides,
                  [field]: {
                    field,
                    value,
                    reason: reason.trim() || "Engineer manual override",
                    author: prev.conditions.designer,
                    updatedAt: "2026-12-14",
                    stale: false,
                  },
                },
              }
            : u,
        ),
      })),

    clearOverride: (tag, field) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) => {
          if (u.tag !== tag) return u;
          const nextOv = { ...u.overrides };
          delete nextOv[field];
          return { ...u, overrides: nextOv };
        }),
      })),

    verifyOverride: (tag, field) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) => {
          if (u.tag !== tag || !u.overrides[field]) return u;
          return {
            ...u,
            overrides: {
              ...u.overrides,
              [field]: {
                ...u.overrides[field]!,
                stale: false,
                staleDetail: undefined,
                updatedAt: "2026-12-14",
              },
            },
          };
        }),
      })),

    syncManjCfmToEquip: (tag, cfm) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) => (u.tag === tag ? { ...u, rhvacCfm: cfm } : u)),
      })),

    applyRhvacLoadToUnit: (tag) => {
      const pRow = parsedRhvac.find((r) => r.kind === "system" && r.extractedTags.includes(tag));
      if (!pRow) return;
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) => {
          if (u.tag !== tag) return u;
          const nextOv = { ...u.overrides };
          if (nextOv.sensLoad)
            nextOv.sensLoad = {
              ...nextOv.sensLoad,
              stale: true,
              staleDetail: "RHVAC updated beneath override",
            };
          if (nextOv.netLoad)
            nextOv.netLoad = {
              ...nextOv.netLoad,
              stale: true,
              staleDetail: "RHVAC updated beneath override",
            };
          return {
            ...u,
            inRhvac: true,
            rhvacSensLoad: pRow.sensGain ?? u.rhvacSensLoad,
            rhvacNetLoad: pRow.netGain ?? u.rhvacNetLoad,
            rhvacHeatLoad: pRow.sensLoss ?? u.rhvacHeatLoad,
            rhvacCfm: pRow.actCfm ?? u.rhvacCfm,
            overrides: nextOv,
          };
        }),
      }));
    },

    rezoneRoom: (roomId, nextSystemTag) =>
      mutateFixture((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) =>
          r.id === roomId ? { ...r, revitSystemTag: nextSystemTag } : r,
        ),
      })),

    adoptRevitZoneForRoom: (roomId) =>
      mutateFixture((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) =>
          r.id === roomId ? { ...r, rhvacSystemTag: r.revitSystemTag } : r,
        ),
      })),

    updateRoomAirflow: (roomId, patch) =>
      mutateFixture((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) => (r.id === roomId ? { ...r, ...patch } : r)),
      })),

    snapRoomTerminalsToRhvac: (roomId) =>
      mutateFixture((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) =>
          r.id === roomId
            ? {
                ...r,
                terminalSupplyCfm: r.rhvacCfm,
                terminalReturnCfm: Math.max(0, r.rhvacCfm + r.oaSupplyCfm - r.terminalExhaustCfm),
                transferAirCfm: 0,
              }
            : r,
        ),
      })),

    updateConditions: (patch) =>
      mutateFixture((prev) => ({
        ...prev,
        conditions: { ...prev.conditions, ...patch },
      })),

    updateConstants: (patch) =>
      mutateFixture((prev) => ({
        ...prev,
        conditions: {
          ...prev.conditions,
          constants: { ...prev.conditions.constants, ...patch },
        },
      })),

    updateScope: (scopeId, patch) =>
      mutateFixture((prev) => ({
        ...prev,
        scopes: prev.scopes.map((s) => (s.id === scopeId ? { ...s, ...patch } : s)),
      })),

    promotePlantScenario: (scenario) =>
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u) =>
          u.tag === scenario.targetPlantTag
            ? { ...u, model: scenario.model, qty: scenario.qty }
            : u,
        ),
      })),

    updateAshrae621: (id, patch) =>
      mutateFixture((prev) => ({
        ...prev,
        ashrae621: prev.ashrae621.map((r) => (r.id === id ? { ...r, ...patch } : r)),
      })),

    updateSauna: (patch) =>
      mutateFixture((prev) => ({
        ...prev,
        sauna: { ...prev.sauna, ...patch },
      })),

    toggleApplySauna: () =>
      mutateFixture((prev) => {
        const nextApplied = !prev.sauna.applied;
        const { spaceSensibleBtu } = calcSaunaLoad(prev.sauna);
        const delta = nextApplied ? spaceSensibleBtu : -spaceSensibleBtu;
        return {
          ...prev,
          sauna: { ...prev.sauna, applied: nextApplied },
          units: prev.units.map((u) =>
            u.tag === prev.sauna.targetUnitTag
              ? { ...u, miscSensInjectedBtu: Math.max(0, (u.miscSensInjectedBtu ?? 0) + delta) }
              : u,
          ),
        };
      }),

    updateAvCloset: (patch) =>
      mutateFixture((prev) => ({
        ...prev,
        avCloset: { ...prev.avCloset, ...patch },
      })),

    toggleApplyAvCloset: () =>
      mutateFixture((prev) => {
        const nextApplied = !prev.avCloset.applied;
        const { heatBtu } = calcAvCloset(prev.avCloset);
        const delta = nextApplied ? heatBtu : -heatBtu;
        return {
          ...prev,
          avCloset: { ...prev.avCloset, applied: nextApplied },
          units: prev.units.map((u) =>
            u.tag === prev.avCloset.targetUnitTag
              ? { ...u, miscSensInjectedBtu: Math.max(0, (u.miscSensInjectedBtu ?? 0) + delta) }
              : u,
          ),
        };
      }),

    loadRevBRhvac: () => {
      setRhvacByProject((all) => ({ ...all, [projectId]: fixture.sampleRhvacRevBPaste }));
      mutateFixture((prev) => ({
        ...prev,
        units: prev.units.map((u: UnitRecord) => {
          if (u.tag === "IU-3A" && u.overrides.coolIdtDb) {
            return {
              ...u,
              overrides: {
                ...u.overrides,
                coolIdtDb: {
                  ...u.overrides.coolIdtDb,
                  stale: true,
                  staleDetail:
                    "Rev B RHVAC shifted Primary Suite load +2,059 Btu/h under 70°F override.",
                },
              },
            };
          }
          if (u.tag === "FC-1" && u.overrides.coolIdtDb) {
            return {
              ...u,
              overrides: {
                ...u.overrides,
                coolIdtDb: {
                  ...u.overrides.coolIdtDb,
                  stale: true,
                  staleDetail:
                    "Rev B RHVAC shifted Primary Bedroom load +1,415 Btu/h under 64°F override.",
                },
              },
            };
          }
          return u;
        }),
      }));
    },

    commitRevitSync: (selectedIds) => {
      const time = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      setLastCommitReceipt(
        `Committed ${selectedIds.length} parameter writes to Revit Work (${fixture.conditions.projectName}) @ ${time} · 0 conflicts`,
      );
      setStagedChangeCount(0);
    },
  };

  return <WorkbenchCtx.Provider value={api}>{children}</WorkbenchCtx.Provider>;
}

export function useMansWorkbench(): MansWorkbenchApi {
  const ctx = useContext(WorkbenchCtx);
  if (!ctx) throw new Error("useMansWorkbench must be used within MansWorkbenchProvider");
  return ctx;
}
