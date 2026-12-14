import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import {
  buildReconcileDiffs,
  buildRevitSyncPlan,
  calcAvCloset,
  calcSaunaLoad,
  evaluateUnits,
  fmtNum,
  hashText,
  parseRhvacTsv,
  redistributeConservedSupply,
} from "./domain";
import { cloneFixture } from "./fixtures";
import type {
  Ashrae621Row,
  AvClosetProposalState,
  EvaluatedUnit,
  OverrideField,
  ParsedRhvacRow,
  ProjectConditions,
  ProjectFixture,
  ProjectId,
  RevitParamWriteRow,
  RhvacDiffItem,
  RoomRecord,
  SaunaProposalState,
  ScopeRecord,
  ViewId,
  ZoningProposal,
} from "./types";

export interface R2MansApi {
  view: ViewId;
  setView: (v: ViewId) => void;
  projectId: ProjectId;
  switchProject: (id: ProjectId) => void;
  resetProject: () => void;
  fixture: ProjectFixture;
  evaluated: EvaluatedUnit[];
  evalByTag: Map<string, EvaluatedUnit>;
  selectedTag: string;
  setSelectedTag: (tag: string) => void;
  balanceSystemTag: string;
  setBalanceSystemTag: (tag: string) => void;
  selectedRoomId: string | null;
  setSelectedRoomId: (id: string | null) => void;
  holdTotal: boolean;
  setHoldTotal: (on: boolean) => void;
  lastUnconservedRemainder: number;
  partyMode: boolean;
  setPartyMode: (on: boolean) => void;
  rhvacText: string;
  setRhvacText: (text: string) => void;
  parsedRhvac: ParsedRhvacRow[];
  diffs: RhvacDiffItem[];
  retainedTags: string[];
  matchedTags: string[];
  zoningProposals: ZoningProposal[];
  syncPlan: RevitParamWriteRow[];
  stagedChangeCount: number;
  lastCommitReceipt: string | null;
  // Selection & overrides
  updateUnitModel: (tag: string, model: string) => void;
  updateUnitQty: (tag: string, qty: number) => void;
  updateUnitPeople: (tag: string, people: number) => void;
  rerateCombination: (parentTag: string) => void;
  restoreCombinationBaseline: (parentTag: string) => void;
  setOverride: (tag: string, field: OverrideField, value: number, reason: string) => void;
  clearOverride: (tag: string, field: OverrideField) => void;
  verifyOverride: (tag: string, field: OverrideField) => void;
  // Balance & zoning proposals
  setRoomSupplyConserved: (systemTag: string, roomId: string, supplyCfm: number) => void;
  updateRoomField: (
    roomId: string,
    patch: Partial<
      Pick<
        RoomRecord,
        | "terminalSupplyCfm"
        | "terminalReturnCfm"
        | "terminalExhaustCfm"
        | "oaSupplyCfm"
        | "transferAirCfm"
        | "oaMode"
        | "lockedForHoldTotal"
      >
    >,
  ) => void;
  neutralizeRoom: (roomId: string) => void;
  matchSystemTerminalsToDesign: (systemTag: string) => void;
  proposeRoomRezone: (roomId: string, toSystemTag: string) => void;
  sendProposalToTakeoffs: (proposalId: string) => void;
  cancelZoningProposal: (proposalId: string) => void;
  // Reconcile & import
  loadRevBRhvac: () => void;
  restoreRevARhvac: () => void;
  applyMatchedRhvacImport: () => void;
  applySingleRhvacLoad: (tag: string) => void;
  syncManjCfmToEquip: (tag: string, cfm: number) => void;
  // Check & Issue
  promoteBoilerSelection: (model: string, qty: number) => void;
  promoteOutdoorUnitModel: (tag: string, model: string) => void;
  updateConditions: (patch: Partial<ProjectConditions>) => void;
  updateScope: (scopeId: string, patch: Partial<ScopeRecord>) => void;
  resolveOsuriArea: (choice: "seed" | "bod" | "vent") => void;
  updateAshrae621: (id: string, patch: Partial<Ashrae621Row>) => void;
  updateSauna: (patch: Partial<SaunaProposalState>) => void;
  routeSaunaToRhvac: () => void;
  reimportSaunaFromRhvac: () => void;
  updateAvCloset: (patch: Partial<AvClosetProposalState>) => void;
  routeAvClosetToRhvac: () => void;
  reimportAvClosetFromRhvac: () => void;
  commitRevitSync: (count: number) => void;
}

const Ctx = createContext<R2MansApi | null>(null);

const DEFAULT_SELECTED: Record<ProjectId, { unit: string; balance: string }> = {
  chadds: { unit: "FC-4", balance: "FC-20" },
  osuri: { unit: "IU-3A", balance: "IU-1" },
  cleremont: { unit: "HP-1", balance: "HP-1" },
};

export function R2MansProvider({
  view,
  setView,
  initialProject,
  children,
}: {
  view: ViewId;
  setView: (v: ViewId) => void;
  initialProject?: ProjectId;
  children: ReactNode;
}) {
  const [projectId, setProjectId] = useState<ProjectId>(initialProject ?? "chadds");
  const [fixtures, setFixtures] = useState<Record<ProjectId, ProjectFixture>>(() => ({
    chadds: cloneFixture("chadds"),
    osuri: cloneFixture("osuri"),
    cleremont: cloneFixture("cleremont"),
  }));
  const [selectedTagByProj, setSelectedTagByProj] = useState<Record<ProjectId, string>>({
    chadds: DEFAULT_SELECTED.chadds.unit,
    osuri: DEFAULT_SELECTED.osuri.unit,
    cleremont: DEFAULT_SELECTED.cleremont.unit,
  });
  const [balanceTagByProj, setBalanceTagByProj] = useState<Record<ProjectId, string>>({
    chadds: DEFAULT_SELECTED.chadds.balance,
    osuri: DEFAULT_SELECTED.osuri.balance,
    cleremont: DEFAULT_SELECTED.cleremont.balance,
  });
  const [selectedRoomByProj, setSelectedRoomByProj] = useState<Record<ProjectId, string | null>>({
    chadds: "cf-r10",
    osuri: "os-r2",
    cleremont: "cl-r3",
  });
  const [rhvacByProj, setRhvacByProj] = useState<Record<ProjectId, string>>(() => ({
    chadds: cloneFixture("chadds").sampleRhvacPaste,
    osuri: cloneFixture("osuri").sampleRhvacPaste,
    cleremont: cloneFixture("cleremont").sampleRhvacPaste,
  }));
  const [proposalsByProj, setProposalsByProj] = useState<Record<ProjectId, ZoningProposal[]>>({
    chadds: [],
    osuri: [],
    cleremont: [],
  });
  const [holdTotal, setHoldTotal] = useState(true);
  const [lastUnconservedRemainder, setLastUnconservedRemainder] = useState(0);
  const [partyMode, setPartyMode] = useState(false);
  const [stagedChangeCount, setStagedChangeCount] = useState(0);
  const [lastCommitReceipt, setLastCommitReceipt] = useState<string | null>(null);

  const fixture = fixtures[projectId];
  const selectedTag = selectedTagByProj[projectId];
  const balanceSystemTag = balanceTagByProj[projectId];
  const selectedRoomId = selectedRoomByProj[projectId];
  const rhvacText = rhvacByProj[projectId];
  const zoningProposals = proposalsByProj[projectId];

  const mutate = (
    fn: (prev: ProjectFixture) => ProjectFixture,
    note?: string,
    countChange = true,
  ) => {
    setFixtures((all) => {
      const next = fn(all[projectId]);
      return {
        ...all,
        [projectId]: note ? { ...next, decisionLog: [note, ...next.decisionLog] } : next,
      };
    });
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
  const parsedRhvac = useMemo(() => parseRhvacTsv(rhvacText), [rhvacText]);
  const reconcileSummary = useMemo(
    () => buildReconcileDiffs(parsedRhvac, evaluated, fixture.rooms, fixture.ordinalMismatch),
    [parsedRhvac, evaluated, fixture.rooms, fixture.ordinalMismatch],
  );
  const syncPlan = useMemo(
    () =>
      buildRevitSyncPlan(
        evaluated,
        fixture.rooms,
        fixture.scopes,
        fixture.conditions,
        selectedTag,
        zoningProposals,
      ),
    [evaluated, fixture.rooms, fixture.scopes, fixture.conditions, selectedTag, zoningProposals],
  );

  const setSelectedTag = (tag: string) => {
    setSelectedTagByProj((prev) => ({ ...prev, [projectId]: tag }));
    // Sync balance system tag if the unit has rooms
    if (fixture.rooms.some((r) => r.revitSystemTag === tag)) {
      setBalanceTagByProj((prev) => ({ ...prev, [projectId]: tag }));
      const firstRoom = fixture.rooms.find((r) => r.revitSystemTag === tag);
      if (firstRoom) setSelectedRoomByProj((prev) => ({ ...prev, [projectId]: firstRoom.id }));
    }
  };

  const setBalanceSystemTag = (tag: string) => {
    setBalanceTagByProj((prev) => ({ ...prev, [projectId]: tag }));
    setSelectedTagByProj((prev) => ({ ...prev, [projectId]: tag }));
    const firstRoom = fixture.rooms.find((r) => r.revitSystemTag === tag);
    setSelectedRoomByProj((prev) => ({ ...prev, [projectId]: firstRoom?.id ?? null }));
    setLastUnconservedRemainder(0);
  };

  const api: R2MansApi = {
    view,
    setView,
    projectId,
    switchProject: (id) => {
      setProjectId(id);
      setLastUnconservedRemainder(0);
      setLastCommitReceipt(null);
    },
    resetProject: () => {
      const fresh = cloneFixture(projectId);
      setFixtures((all) => ({ ...all, [projectId]: fresh }));
      setRhvacByProj((all) => ({ ...all, [projectId]: fresh.sampleRhvacPaste }));
      setProposalsByProj((all) => ({ ...all, [projectId]: [] }));
      setSelectedTagByProj((all) => ({ ...all, [projectId]: DEFAULT_SELECTED[projectId].unit }));
      setBalanceTagByProj((all) => ({ ...all, [projectId]: DEFAULT_SELECTED[projectId].balance }));
      setLastUnconservedRemainder(0);
      setStagedChangeCount(0);
      setLastCommitReceipt(null);
    },
    fixture,
    evaluated,
    evalByTag,
    selectedTag,
    setSelectedTag,
    balanceSystemTag,
    setBalanceSystemTag,
    selectedRoomId,
    setSelectedRoomId: (id) => setSelectedRoomByProj((prev) => ({ ...prev, [projectId]: id })),
    holdTotal,
    setHoldTotal: (on) => {
      setHoldTotal(on);
      setLastUnconservedRemainder(0);
    },
    lastUnconservedRemainder,
    partyMode,
    setPartyMode,
    rhvacText,
    setRhvacText: (text) => setRhvacByProj((all) => ({ ...all, [projectId]: text })),
    parsedRhvac,
    diffs: reconcileSummary.diffs,
    retainedTags: reconcileSummary.retainedTags,
    matchedTags: reconcileSummary.matchedTags,
    zoningProposals,
    syncPlan,
    stagedChangeCount,
    lastCommitReceipt,

    updateUnitModel: (tag, model) =>
      mutate((prev) => {
        const target = prev.units.find((u) => u.tag === tag);
        const parentTag = target?.parentTag;
        return {
          ...prev,
          units: prev.units.map((u) => {
            if (u.tag === tag) return { ...u, model };
            // If a sibling head of a multi-head OU changed, clear any previous rerated stamp on its parent OU
            if (parentTag && u.tag === parentTag && u.dsbCombinationBaseline) {
              return { ...u, combinationReratedAt: null };
            }
            return u;
          }),
        };
      }, `${tag} swapped to ${model}`),

    updateUnitQty: (tag, qty) =>
      mutate(
        (prev) => ({
          ...prev,
          units: prev.units.map((u) =>
            u.tag === tag ? { ...u, qty: Math.max(1, Math.round(qty)) } : u,
          ),
        }),
        `${tag} qty → ${Math.max(1, Math.round(qty))}`,
      ),

    updateUnitPeople: (tag, people) =>
      mutate((prev) => ({
        ...prev,
        units: prev.units.map((u) =>
          u.tag === tag ? { ...u, people: Math.max(0, Math.round(people)) } : u,
        ),
      })),

    rerateCombination: (parentTag) =>
      mutate(
        (prev) => ({
          ...prev,
          units: prev.units.map((u) =>
            u.tag === parentTag
              ? { ...u, combinationReratedAt: "DSB scenario verified (local)" }
              : u,
          ),
        }),
        `${parentTag} multi-head combination marked re-rated`,
      ),

    restoreCombinationBaseline: (parentTag) =>
      mutate((prev) => {
        const parent = prev.units.find((u) => u.tag === parentTag);
        const baseline = parent?.dsbCombinationBaseline;
        if (!baseline) return prev;
        return {
          ...prev,
          units: prev.units.map((u) => {
            if (u.tag === parentTag) {
              return { ...u, model: u.originalModel, combinationReratedAt: null };
            }
            const orig = baseline[u.tag];
            return orig ? { ...u, model: orig } : u;
          }),
        };
      }, `${parentTag} multi-head combination restored to published DSB baseline`),

    setOverride: (tag, field, value, reason) =>
      mutate(
        (prev) => {
          const ev = evalByTag.get(tag);
          const origMap: Record<OverrideField, number> = {
            coolOdtDb: prev.conditions.coolOdtDb,
            coolIdtDb: ev?.unit.dsb?.idtDb ?? prev.conditions.coolIdtDb,
            coolIdtWb: ev?.unit.dsb?.idtWb ?? prev.conditions.coolIdtWb,
            heatIdt: ev?.unit.dsb?.heatIdt ?? prev.conditions.heatIdt,
            sensLoad: ev?.rawSensLoad ?? 0,
            netLoad: ev?.rawNetLoad ?? 0,
            heatLoad: ev?.rawHeatLoad ?? 0,
            sensCap: ev?.sensCap ?? 0,
            netCap: ev?.netCap ?? 0,
            heatCap: ev?.heatCap ?? 0,
          };
          const latestRev = prev.importHistory[0]?.hash ?? "rev1";
          return {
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
                        originalValue: origMap[field],
                        reason: reason.trim() || `Manual ${field} adjustment`,
                        author: prev.conditions.designer,
                        updatedAt: "2026-12-14",
                        baselineHash: `${latestRev}-${tag.toLowerCase()}`,
                        stale: false,
                      },
                    },
                  }
                : u,
            ),
          };
        },
        `${tag} override ${field} = ${value} (${reason.trim() || "manual"})`,
      ),

    clearOverride: (tag, field) =>
      mutate(
        (prev) => ({
          ...prev,
          units: prev.units.map((u) => {
            if (u.tag !== tag) return u;
            const nextOv = { ...u.overrides };
            delete nextOv[field];
            return { ...u, overrides: nextOv };
          }),
        }),
        `${tag} reset override ${field}`,
      ),

    verifyOverride: (tag, field) =>
      mutate(
        (prev) => ({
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
        }),
        `${tag} confirmed override ${field}`,
      ),

    setRoomSupplyConserved: (systemTag, roomId, supplyCfm) => {
      const res = redistributeConservedSupply(
        fixture.rooms,
        systemTag,
        roomId,
        supplyCfm,
        holdTotal,
      );
      setLastUnconservedRemainder(res.unconservedRemainder);
      mutate((prev) => ({ ...prev, rooms: res.nextRooms }));
    },

    updateRoomField: (roomId, patch) => {
      setLastUnconservedRemainder(0);
      mutate((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) => (r.id === roomId ? { ...r, ...patch } : r)),
      }));
    },

    neutralizeRoom: (roomId) =>
      mutate(
        (prev) => ({
          ...prev,
          rooms: prev.rooms.map((r) => {
            if (r.id !== roomId) return r;
            const effOa = r.oaMode === "separate" ? r.oaSupplyCfm : 0;
            const currentRes =
              r.terminalSupplyCfm +
              effOa +
              r.transferAirCfm -
              r.terminalReturnCfm -
              r.terminalExhaustCfm;
            return { ...r, transferAirCfm: r.transferAirCfm - currentRes };
          }),
        }),
        "Neutralized room arithmetic residual via transfer",
      ),

    matchSystemTerminalsToDesign: (systemTag) =>
      mutate(
        (prev) => ({
          ...prev,
          rooms: prev.rooms.map((r) =>
            r.revitSystemTag === systemTag ? { ...r, terminalSupplyCfm: r.rhvacCfm } : r,
          ),
        }),
        `${systemTag} supply terminals matched to RHVAC design`,
      ),

    proposeRoomRezone: (roomId, toSystemTag) => {
      const room = fixture.rooms.find((r) => r.id === roomId);
      if (!room || room.revitSystemTag === toSystemTag) return;
      const proposal: ZoningProposal = {
        id: `zp-${room.id}-${Date.now()}`,
        roomId: room.id,
        roomLabel: `${room.revitNumber} ${room.revitName}`,
        fromTag: room.revitSystemTag,
        toTag: toSystemTag,
        roomSens: room.sensGain,
        roomNet: room.netGain,
        roomHeat: room.sensLoss,
        roomCfm: room.rhvacCfm,
        status: "staged",
        createdAt: "just now",
      };
      // Replace any existing proposal for the same room; keep RHVAC peaks strictly historical!
      setProposalsByProj((all) => ({
        ...all,
        [projectId]: [proposal, ...all[projectId].filter((p) => p.roomId !== roomId)],
      }));
      mutate(
        (prev) => prev,
        `Staged zoning proposal: ${proposal.roomLabel} (${proposal.fromTag} → ${proposal.toTag}) — prior peaks retained historical`,
      );
    },

    sendProposalToTakeoffs: (proposalId) => {
      const target = zoningProposals.find((p) => p.id === proposalId);
      if (!target) return;
      setProposalsByProj((all) => ({
        ...all,
        [projectId]: all[projectId].map((p) =>
          p.id === proposalId ? { ...p, status: "sent-to-takeoffs" } : p,
        ),
      }));
      mutate(
        (prev) => prev,
        `Sent ${target.roomLabel} (${target.fromTag} → ${target.toTag}) to /takeoffs for Manual J rerun`,
      );
    },

    cancelZoningProposal: (proposalId) => {
      setProposalsByProj((all) => ({
        ...all,
        [projectId]: all[projectId].filter((p) => p.id !== proposalId),
      }));
    },

    loadRevBRhvac: () => {
      const revB = fixture.sampleRhvacRevBPaste;
      setRhvacByProj((all) => ({ ...all, [projectId]: revB }));
      const revHash = `rhvac-${projectId.slice(0, 2)}-${hashText(revB)}`;
      mutate(
        (prev) => ({
          ...prev,
          units: prev.units.map((u) => {
            if (
              (projectId === "osuri" && u.tag === "IU-3A" && u.overrides.coolIdtDb) ||
              (projectId === "chadds" && u.tag === "FC-1" && u.overrides.coolIdtDb)
            ) {
              return {
                ...u,
                overrides: {
                  ...u.overrides,
                  coolIdtDb: {
                    ...u.overrides.coolIdtDb,
                    stale: true,
                    staleDetail: `Rev B RHVAC (${revHash}) shifted load under ${u.overrides.coolIdtDb.value}°F override — confirm basis before issuing.`,
                  },
                },
              };
            }
            return u;
          }),
        }),
        `Loaded Rev B RHVAC paste (${revHash}) — review discrepancies & stale overrides`,
      );
    },

    restoreRevARhvac: () => {
      setRhvacByProj((all) => ({ ...all, [projectId]: fixture.sampleRhvacPaste }));
    },

    applyMatchedRhvacImport: () => {
      const systemsMap = new Map<string, ParsedRhvacRow>();
      for (const r of parsedRhvac) {
        if (r.kind === "system") {
          for (const tag of r.extractedTags) systemsMap.set(tag, r);
        }
      }
      if (systemsMap.size === 0) return;
      const nextRev = (fixture.importHistory[0]?.revision ?? 1) + 1;
      const hash = `rhvac-${projectId.slice(0, 2)}-${hashText(rhvacText)}`;

      mutate((prev) => {
        let updated = 0;
        let retained = 0;
        const nextUnits = prev.units.map((u) => {
          const pRow = systemsMap.get(u.tag);
          if (!pRow) {
            if (!u.parentTag || u.kind === "fan-coil" || u.kind === "indoor-vrf") retained++;
            return u;
          }
          updated++;
          // Flag any active override stale when underlying load shifts
          const shifted =
            (pRow.sensGain !== null && pRow.sensGain !== u.rhvacSensLoad) ||
            (pRow.netGain !== null && pRow.netGain !== u.rhvacNetLoad);
          const nextOv = { ...u.overrides };
          if (shifted) {
            for (const k of Object.keys(nextOv) as OverrideField[]) {
              if (nextOv[k]) {
                nextOv[k] = {
                  ...nextOv[k]!,
                  stale: true,
                  staleDetail: `RHVAC import rev ${nextRev} (${hash}) shifted baseline loads.`,
                };
              }
            }
          }
          return {
            ...u,
            inRhvac: true,
            rhvacSensLoad: pRow.sensGain ?? u.rhvacSensLoad,
            rhvacNetLoad: pRow.netGain ?? u.rhvacNetLoad,
            rhvacHeatLoad: pRow.sensLoss ?? u.rhvacHeatLoad,
            rhvacCfm: pRow.actCfm ?? u.rhvacCfm,
            overrides: nextOv,
          };
        });
        return {
          ...prev,
          units: nextUnits,
          importHistory: [
            {
              revision: nextRev,
              hash,
              parserVersion: "pe-rhvac-tsv/2.1",
              timestamp: "2026-12-14 live",
              summary: `Imported ${updated} matched system(s); retained ${retained} system(s) outside paste`,
              systemsUpdated: updated,
              retainedCount: retained,
            },
            ...prev.importHistory,
          ],
        };
      }, `Applied RHVAC rev ${nextRev} (${hash}) — unmatched marks outside paste retained`);
    },

    applySingleRhvacLoad: (tag) => {
      const pRow = parsedRhvac.find((r) => r.kind === "system" && r.extractedTags.includes(tag));
      if (!pRow) return;
      mutate(
        (prev) => ({
          ...prev,
          units: prev.units.map((u) => {
            if (u.tag !== tag) return u;
            const nextOv = { ...u.overrides };
            for (const k of Object.keys(nextOv) as OverrideField[]) {
              if (nextOv[k]) {
                nextOv[k] = {
                  ...nextOv[k]!,
                  stale: true,
                  staleDetail: "RHVAC updated load beneath override.",
                };
              }
            }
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
        }),
        `${tag} updated from RHVAC paste`,
      );
    },

    syncManjCfmToEquip: (tag, cfm) =>
      mutate(
        (prev) => ({
          ...prev,
          units: prev.units.map((u) => (u.tag === tag ? { ...u, rhvacCfm: cfm } : u)),
        }),
        `${tag} Manual J airflow synced to ${cfm} CFM`,
      ),

    promoteBoilerSelection: (model, qty) =>
      mutate(
        (prev) => ({
          ...prev,
          units: prev.units.map((u) => (u.tag === "B-1-2" ? { ...u, model, qty } : u)),
        }),
        `Promoted boiler plant B-1-2 → ${qty} × ${model}`,
      ),

    promoteOutdoorUnitModel: (tag, model) =>
      mutate(
        (prev) => ({
          ...prev,
          units: prev.units.map((u) =>
            u.tag === tag ? { ...u, model, combinationReratedAt: null } : u,
          ),
        }),
        `Promoted ${tag} → ${model} (re-rate multi-head combination in DSB)`,
      ),

    updateConditions: (patch) =>
      mutate((prev) => ({
        ...prev,
        conditions: { ...prev.conditions, ...patch },
      })),

    updateScope: (scopeId, patch) =>
      mutate((prev) => ({
        ...prev,
        scopes: prev.scopes.map((s) => (s.id === scopeId ? { ...s, ...patch } : s)),
      })),

    resolveOsuriArea: (choice) =>
      mutate((prev) => {
        const picked = prev.areaResolution.candidates.find((c) => c.id === choice);
        if (!picked) return prev;
        return {
          ...prev,
          areaResolution: { ...prev.areaResolution, resolvedChoice: choice },
          scopes: prev.scopes.map((s, idx) =>
            idx === 0
              ? {
                  ...s,
                  areaSf: picked.areaSf,
                  bedrooms: picked.bedrooms,
                  occupants: picked.occupants,
                }
              : s,
          ),
        };
      }, `Resolved Osuri governing area → ${choice.toUpperCase()}`),

    updateAshrae621: (id, patch) =>
      mutate((prev) => ({
        ...prev,
        ashrae621: prev.ashrae621.map((r) => (r.id === id ? { ...r, ...patch } : r)),
      })),

    updateSauna: (patch) =>
      mutate((prev) => ({
        ...prev,
        sauna: { ...prev.sauna, ...patch },
      })),

    routeSaunaToRhvac: () =>
      mutate(
        (prev) => ({
          ...prev,
          sauna: { ...prev.sauna, status: "routed-to-rhvac" },
        }),
        `Routed Sauna specialty load proposal → RHVAC (${fixture.sauna.targetUnitTag} Misc. Return Sensible)`,
      ),

    reimportSaunaFromRhvac: () =>
      mutate(
        (prev) => {
          if (prev.sauna.status === "reimported") return prev; // Never double-count!
          const { spaceSensibleBtu } = calcSaunaLoad(prev.sauna);
          const addBtu = Math.round(spaceSensibleBtu);
          return {
            ...prev,
            sauna: { ...prev.sauna, status: "reimported" },
            units: prev.units.map((u) => {
              if (u.tag !== prev.sauna.targetUnitTag) return u;
              if (u.reimportedSpecialtyKeys?.includes("sauna")) return u;
              return {
                ...u,
                rhvacSensLoad: u.rhvacSensLoad + addBtu,
                rhvacNetLoad: u.rhvacNetLoad + addBtu,
                reimportedSpecialtyKeys: [...(u.reimportedSpecialtyKeys ?? []), "sauna"],
              };
            }),
          };
        },
        `Re-imported Sauna gain once via RHVAC (+${fmtNum(Math.round(calcSaunaLoad(fixture.sauna).spaceSensibleBtu))} Btu/h on ${fixture.sauna.targetUnitTag})`,
      ),

    updateAvCloset: (patch) =>
      mutate((prev) => ({
        ...prev,
        avCloset: { ...prev.avCloset, ...patch },
      })),

    routeAvClosetToRhvac: () =>
      mutate(
        (prev) => ({
          ...prev,
          avCloset: { ...prev.avCloset, status: "routed-to-rhvac" },
        }),
        `Routed AV Closet specialty load proposal → RHVAC (${fixture.avCloset.targetUnitTag})`,
      ),

    reimportAvClosetFromRhvac: () =>
      mutate(
        (prev) => {
          if (prev.avCloset.status === "reimported") return prev; // Never double-count!
          const { heatBtu } = calcAvCloset(prev.avCloset);
          const addBtu = Math.round(heatBtu);
          return {
            ...prev,
            avCloset: { ...prev.avCloset, status: "reimported" },
            units: prev.units.map((u) => {
              if (u.tag !== prev.avCloset.targetUnitTag) return u;
              if (u.reimportedSpecialtyKeys?.includes("av-closet")) return u;
              return {
                ...u,
                rhvacSensLoad: u.rhvacSensLoad + addBtu,
                rhvacNetLoad: u.rhvacNetLoad + addBtu,
                reimportedSpecialtyKeys: [...(u.reimportedSpecialtyKeys ?? []), "av-closet"],
              };
            }),
          };
        },
        `Re-imported AV Closet gain once via RHVAC (+${fmtNum(Math.round(calcAvCloset(fixture.avCloset).heatBtu))} Btu/h on ${fixture.avCloset.targetUnitTag})`,
      ),

    commitRevitSync: (count) => {
      const now = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      setLastCommitReceipt(
        `Staged ${count} parameter diffs in Work (${fixture.conditions.projectName}) @ ${now} · simulated document (live Revit Space.Design* writeback proof owed)`,
      );
      setStagedChangeCount(0);
    },
  };

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useR2Mans(): R2MansApi {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useR2Mans must be used inside R2MansProvider");
  return ctx;
}
