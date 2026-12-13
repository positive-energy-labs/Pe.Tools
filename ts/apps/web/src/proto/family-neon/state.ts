/**
 * Shared interactive Family Foundry state engine for `/proto-family-neon`.
 * Simulates Host Work (shared Human + Pea staged edits, drift, refusals, dry-run plan hashes,
 * convergence receipts) and live Revit/Foundry toggles without mutating external storage.
 */
import { useCallback, useMemo, useState } from "react";
import { gridRefusalOf, type GridCellEdit, type GridRefusal } from "@pe/ui/grid";
import {
  FAMILY_FIXTURES,
  INITIAL_LOADED_FAMILIES,
  INITIAL_MODEL_DRIFT,
  INITIAL_PEA_PROPOSALS,
  INITIAL_STAGED_EDITS,
  MIGRATOR_PRESETS,
} from "./fixtures/data.ts";
import type {
  AnatomySelection,
  FamilyId,
  LoadedFamilyRow,
  MigratorPresetId,
  ModelDriftCell,
  PeaProposal,
  ProvenanceKind,
  StagedCellEdit,
} from "./types.ts";

export interface ToggleState {
  /** MagicAire HCB toggles */
  readonly mixingBox: boolean;
  readonly mixingBoxOaTop: boolean;
  /** CAP Horizontal AHU discharge arrangement: 1=K, 2=L, 3=M, 4=N, 5=O, 6=P */
  readonly dischargeOption: 1 | 2 | 3 | 4 | 5 | 6;
}

export interface PlanReceipt {
  readonly id: string;
  readonly timestamp: string;
  readonly scope: "single-family" | "fleet-batch" | "fleet-surgical";
  readonly planHash: string;
  readonly summary: string;
  readonly converged: boolean;
  readonly appliedCount: number;
  readonly refusedCount: number;
  readonly residue: readonly string[];
}

export const DISCHARGE_OPTIONS: readonly {
  readonly code: 1 | 2 | 3 | 4 | 5 | 6;
  readonly letter: string;
  readonly label: string;
  readonly face: "top" | "end" | "bottom";
  readonly station: "near-coil" | "near-end" | "high" | "low";
  readonly provenance: ProvenanceKind;
  readonly note: string;
}[] = [
  {
    code: 1,
    letter: "K",
    label: "K — top, near coil",
    face: "top",
    station: "near-coil",
    provenance: "estimated",
    note: "0.625·B from supply end (ESTIMATED p.17)",
  },
  {
    code: 2,
    letter: "L",
    label: "L — top, near end",
    face: "top",
    station: "near-end",
    provenance: "estimated",
    note: "0.33·B from supply end (ESTIMATED p.17)",
  },
  {
    code: 3,
    letter: "M",
    label: "M — end, high",
    face: "end",
    station: "high",
    provenance: "cited",
    note: "2.01 in below top (CITED 3230 p.12)",
  },
  {
    code: 4,
    letter: "N",
    label: "N — end, low",
    face: "end",
    station: "low",
    provenance: "estimated",
    note: "2.01 in above floor (ESTIMATED mirror of M)",
  },
  {
    code: 5,
    letter: "O",
    label: "O — bottom, near end",
    face: "bottom",
    station: "near-end",
    provenance: "estimated",
    note: "0.33·B from supply end (ESTIMATED p.17)",
  },
  {
    code: 6,
    letter: "P",
    label: "P — bottom, near coil",
    face: "bottom",
    station: "near-coil",
    provenance: "estimated",
    note: "0.625·B from supply end (ESTIMATED p.17)",
  },
];

export const cellKey = (familyId: FamilyId, paramName: string, typeName: string) =>
  `${familyId}::${paramName}::${typeName}`;

function shortHash(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `sha256:${(h >>> 0).toString(16).padStart(8, "0")}${((h >>> 7) ^ 0xa53c).toString(16).slice(0, 4)}`;
}

export function useFoundryState() {
  const [activeFamilyId, setActiveFamilyId] = useState<FamilyId>("magic-aire-hcb");
  const [activeTypeByFamily, setActiveTypeByFamily] = useState<Record<FamilyId, string>>({
    "magic-aire-hcb": "HCB 30",
    "cap-ahu-horizontal": "DMWODA036A12000100RM1",
  });

  // Staged Work cells (Human + Pea) keyed by familyId::paramName::typeName
  const [stagedMap, setStagedMap] = useState<Readonly<Record<string, StagedCellEdit>>>(() => {
    const map: Record<string, StagedCellEdit> = {};
    for (const edit of INITIAL_STAGED_EDITS) {
      map[cellKey(edit.familyId, edit.paramName, edit.typeName)] = edit;
    }
    return map;
  });

  // Model drift map
  const [driftList, setDriftList] = useState<readonly ModelDriftCell[]>(INITIAL_MODEL_DRIFT);

  // Provenance overrides (when user flags a parameter as estimated/cited)
  const [provenanceOverride, setProvenanceOverride] = useState<
    Readonly<Record<string, ProvenanceKind>>
  >({});

  // Pea extraction proposals
  const [proposals, setProposals] = useState<readonly PeaProposal[]>(INITIAL_PEA_PROPOSALS);

  // Interactive anatomy toggles (live in schematic + toggle verifier)
  const [toggles, setToggles] = useState<ToggleState>({
    mixingBox: true,
    mixingBoxOaTop: false,
    dischargeOption: 3,
  });

  // Connector wiring overrides: `${familyId}::${connectorId}::${slot}` -> paramName
  const [connectorWiringOverrides, setConnectorWiringOverrides] = useState<
    Readonly<Record<string, string>>
  >({});

  // Grid refusal banner / cell reopen state
  const [gridRefusal, setGridRefusal] = useState<GridRefusal | null>(null);

  // Raw spec JSON editor buffer per family
  const [specJsonDrafts, setSpecJsonDrafts] = useState<Record<FamilyId, string>>({
    "magic-aire-hcb": FAMILY_FIXTURES["magic-aire-hcb"].rawJson,
    "cap-ahu-horizontal": FAMILY_FIXTURES["cap-ahu-horizontal"].rawJson,
  });

  // Active selection & cross-pane spotlighting
  const [selectedParam, setSelectedParam] = useState<string>("PE_G_Dim_Length1");
  const [selectedCitationId, setSelectedCitationId] = useState<string | null>("p6-A");
  const [activePdfPage, setActivePdfPage] = useState<6 | 7>(6);
  const [anatomySelection, setAnatomySelection] = useState<AnatomySelection | null>(null);

  // Project Fleet state (56 loaded families)
  const [fleetRows, setFleetRows] = useState<readonly LoadedFamilyRow[]>(INITIAL_LOADED_FAMILIES);
  const [activeMigratorPreset, setActiveMigratorPreset] = useState<MigratorPresetId>("HP");
  const [fleetStagedEdits, setFleetStagedEdits] = useState<
    Readonly<Record<string, { value: string; stagedBy: "human" | "pea" }>>
  >({
    "hp-0::PE_G___TagInstance": { value: "HP-#", stagedBy: "pea" },
    "hp-1::PE_G___TagInstance": { value: "HP-#", stagedBy: "pea" },
    "hp-2::PE_E___Voltage": { value: "208 V", stagedBy: "human" },
  });
  const [fleetRefusal, setFleetRefusal] = useState<GridRefusal | null>(null);
  const [selectedFleetIds, setSelectedFleetIds] = useState<ReadonlySet<string>>(
    () =>
      new Set(INITIAL_LOADED_FAMILIES.filter((f) => f.presetIds.includes("HP")).map((f) => f.id)),
  );

  // Convergence / verification receipts log
  const [receipts, setReceipts] = useState<readonly PlanReceipt[]>([
    {
      id: "rcpt-init",
      timestamp: "14:32",
      scope: "single-family",
      planHash: "sha256:9f4c2a18e7b1",
      summary: "Captured Magic Aire_HCB Series (8 types, 6 connectors) from Revit 2026",
      converged: true,
      appliedCount: 0,
      refusedCount: 0,
      residue: [],
    },
  ]);

  const family = FAMILY_FIXTURES[activeFamilyId];
  const activeType = activeTypeByFamily[activeFamilyId];

  const setActiveType = useCallback(
    (typeName: string) => {
      setActiveTypeByFamily((prev) => ({ ...prev, [activeFamilyId]: typeName }));
    },
    [activeFamilyId],
  );

  const getEffectiveValue = useCallback(
    (familyId: FamilyId, paramName: string, typeName: string): string => {
      const staged = stagedMap[cellKey(familyId, paramName, typeName)];
      if (staged) return staged.value;
      return FAMILY_FIXTURES[familyId].values[typeName]?.[paramName] ?? "";
    },
    [stagedMap],
  );

  const getStagedEdit = useCallback(
    (familyId: FamilyId, paramName: string, typeName: string): StagedCellEdit | undefined =>
      stagedMap[cellKey(familyId, paramName, typeName)],
    [stagedMap],
  );

  const getDrift = useCallback(
    (familyId: FamilyId, paramName: string, typeName: string): ModelDriftCell | undefined =>
      driftList.find(
        (d) => d.familyId === familyId && d.paramName === paramName && d.typeName === typeName,
      ),
    [driftList],
  );

  const getProvenanceKind = useCallback(
    (familyId: FamilyId, paramName: string): ProvenanceKind => {
      const override = provenanceOverride[`${familyId}::${paramName}`];
      if (override) return override;
      const p = FAMILY_FIXTURES[familyId].params.find((x) => x.name === paramName);
      return p?.provenance.kind ?? "ungrounded";
    },
    [provenanceOverride],
  );

  /** Commit cells from @pe/ui/grid in single-family matrix (rowId = paramName, columnKey = typeName). */
  const commitFamilyGridEdits = useCallback(
    (edits: readonly GridCellEdit[], transposed = false) => {
      const refused: Omit<GridRefusal, "id">[] = [];
      const accepted: StagedCellEdit[] = [];
      const now = new Date().toTimeString().slice(0, 5);

      for (const edit of edits) {
        const paramName = transposed ? edit.columnKey : edit.rowId;
        const typeName = transposed ? edit.rowId : edit.columnKey;
        const param = family.params.find((p) => p.name === paramName);
        if (!param) continue;

        if (param.formula) {
          refused.push({
            rowId: edit.rowId,
            columnKey: edit.columnKey,
            text: edit.value,
            reason: `Formula-driven (${param.formula.slice(0, 32)}…) — edit the formula bar instead.`,
          });
          continue;
        }
        if (param.kind === "number" && edit.value.trim() !== "") {
          if (
            !/^-?\d+(?:\.\d+)?(?:\s*(?:in|ft|CFM|V|Hz|A|VA|Btu\/h|W|GPM|"))?$/i.test(
              edit.value.trim(),
            )
          ) {
            refused.push({
              rowId: edit.rowId,
              columnKey: edit.columnKey,
              text: edit.value,
              reason: `Expected numeric value${param.unit ? ` (${param.unit})` : ""}, got "${edit.value}".`,
            });
            continue;
          }
        }
        accepted.push({
          familyId: activeFamilyId,
          paramName,
          typeName,
          value: edit.value.trim(),
          stagedBy: "human",
          timestamp: now,
        });
      }

      if (accepted.length > 0) {
        setStagedMap((prev) => {
          const next = { ...prev };
          for (const a of accepted) {
            next[cellKey(a.familyId, a.paramName, a.typeName)] = a;
          }
          return next;
        });
      }
      setGridRefusal(gridRefusalOf(refused));
    },
    [activeFamilyId, family.params],
  );

  /** Accept, flag-estimated, or dismiss a Pea proposal. */
  const resolveProposal = useCallback(
    (proposalId: string, action: "accepted" | "flagged-estimated" | "dismissed") => {
      const prop = proposals.find((p) => p.id === proposalId);
      if (!prop) return;
      setProposals((prev) => prev.map((p) => (p.id === proposalId ? { ...p, status: action } : p)));
      if (action === "accepted" || action === "flagged-estimated") {
        const now = new Date().toTimeString().slice(0, 5);
        setStagedMap((prev) => ({
          ...prev,
          [cellKey(prop.familyId, prop.paramName, prop.typeName)]: {
            familyId: prop.familyId,
            paramName: prop.paramName,
            typeName: prop.typeName,
            value: prop.proposedValue,
            stagedBy: action === "accepted" ? "pea" : "human",
            timestamp: now,
            note: action === "flagged-estimated" ? "Flagged ESTIMATED by reviewer" : prop.rationale,
          },
        }));
        if (action === "flagged-estimated") {
          setProvenanceOverride((prev) => ({
            ...prev,
            [`${prop.familyId}::${prop.paramName}`]: "estimated",
          }));
        } else if (prop.provenanceKind === "cited") {
          setProvenanceOverride((prev) => ({
            ...prev,
            [`${prop.familyId}::${prop.paramName}`]: "cited",
          }));
        }
        // Clear matching drift if resolved
        setDriftList((prev) =>
          prev.filter(
            (d) =>
              !(
                d.familyId === prop.familyId &&
                d.paramName === prop.paramName &&
                d.typeName === prop.typeName
              ),
          ),
        );
      }
    },
    [proposals],
  );

  const rewireConnector = useCallback(
    (connectorId: string, slot: string, paramName: string) => {
      setConnectorWiringOverrides((prev) => ({
        ...prev,
        [`${activeFamilyId}::${connectorId}::${slot}`]: paramName,
      }));
    },
    [activeFamilyId],
  );

  const getConnectorParam = useCallback(
    (connectorId: string, slot: string, fallback: string) =>
      connectorWiringOverrides[`${activeFamilyId}::${connectorId}::${slot}`] ?? fallback,
    [activeFamilyId, connectorWiringOverrides],
  );

  const stagedForActiveFamily = useMemo(
    () => Object.values(stagedMap).filter((e) => e.familyId === activeFamilyId),
    [stagedMap, activeFamilyId],
  );

  const driftForActiveFamily = useMemo(
    () => driftList.filter((d) => d.familyId === activeFamilyId),
    [driftList, activeFamilyId],
  );

  const currentPlanHash = useMemo(() => {
    const payload = stagedForActiveFamily
      .map((s) => `${s.paramName}:${s.typeName}=${s.value}`)
      .sort()
      .join("|");
    return payload ? shortHash(`${activeFamilyId}:${payload}`) : family.planHash;
  }, [activeFamilyId, family.planHash, stagedForActiveFamily]);

  /** Apply staged edits on the active single family and emit a convergence receipt. */
  const applySingleFamilyPlan = useCallback(() => {
    const count = stagedForActiveFamily.length;
    const now = new Date().toTimeString().slice(0, 5);
    const hash = currentPlanHash;
    setStagedMap((prev) => {
      const next = { ...prev };
      for (const s of stagedForActiveFamily) {
        delete next[cellKey(s.familyId, s.paramName, s.typeName)];
      }
      return next;
    });
    setDriftList((prev) => prev.filter((d) => d.familyId !== activeFamilyId));
    const receipt: PlanReceipt = {
      id: `rcpt-${Date.now()}`,
      timestamp: now,
      scope: "single-family",
      planHash: hash,
      summary:
        count > 0
          ? `Applied ${count} staged edit${count === 1 ? "" : "s"} to ${family.shortName} · Build & LoadTest converged`
          : `Verified ${family.shortName} · already converged (0 diffs)`,
      converged: true,
      appliedCount: count,
      refusedCount: 0,
      residue: [],
    };
    setReceipts((prev) => [receipt, ...prev]);
    return receipt;
  }, [activeFamilyId, currentPlanHash, family.shortName, stagedForActiveFamily]);

  const discardStagedForActiveFamily = useCallback(() => {
    setStagedMap((prev) => {
      const next = { ...prev };
      for (const s of stagedForActiveFamily) {
        delete next[cellKey(s.familyId, s.paramName, s.typeName)];
      }
      return next;
    });
  }, [stagedForActiveFamily]);

  /** Surgical cell edit in Project Fleet matrix. */
  const commitFleetGridEdits = useCallback((edits: readonly GridCellEdit[]) => {
    const refused: Omit<GridRefusal, "id">[] = [];
    const nextEdits: Record<string, { value: string; stagedBy: "human" | "pea" }> = {};
    for (const edit of edits) {
      if (edit.columnKey === "PE_E___ApparentPower" || edit.columnKey === "PE_E___NumberOfPoles") {
        refused.push({
          rowId: edit.rowId,
          columnKey: edit.columnKey,
          text: edit.value,
          reason:
            "Formula-controlled by firm standard (`SetKnownParams`); edit Voltage or MCA instead.",
        });
        continue;
      }
      nextEdits[`${edit.rowId}::${edit.columnKey}`] = {
        value: edit.value.trim(),
        stagedBy: "human",
      };
    }
    if (Object.keys(nextEdits).length > 0) {
      setFleetStagedEdits((prev) => ({ ...prev, ...nextEdits }));
    }
    setFleetRefusal(gridRefusalOf(refused));
  }, []);

  /** Apply batch migrator preset across selected ready families. */
  const applyMigratorBatch = useCallback(
    (presetId: MigratorPresetId) => {
      const preset = MIGRATOR_PRESETS[presetId];
      const now = new Date().toTimeString().slice(0, 5);
      let applied = 0;
      let refused = 0;
      const residue: string[] = [];

      setFleetRows((prev) =>
        prev.map((row) => {
          if (!selectedFleetIds.has(row.id)) return row;
          if (row.patchPlan.status === "refused" || row.patchPlan.status === "drift-blocked") {
            refused++;
            residue.push(`${row.name}: ${row.patchPlan.refusalReason ?? row.patchPlan.status}`);
            return row;
          }
          if (row.patchPlan.status === "ready") {
            applied++;
            return {
              ...row,
              sharedParamCoverage: 100,
              hasElectricalConnector: true,
              hasStandardFormulas: true,
              values: {
                ...row.values,
                PE_G___TagInstance:
                  presetId === "Fan"
                    ? "XF-#"
                    : presetId === "HP"
                      ? "HP-#"
                      : row.values.PE_G___TagInstance,
                PE_E___ApparentPower:
                  row.values.PE_E___ApparentPower === "—"
                    ? "2496 VA"
                    : row.values.PE_E___ApparentPower,
              },
              patchPlan: {
                ...row.patchPlan,
                status: "converged",
                addParams: 0,
                mapParams: 0,
                formulasToSet: 0,
                connectorAction: "keep",
              },
            };
          }
          return row;
        }),
      );

      const receipt: PlanReceipt = {
        id: `rcpt-batch-${Date.now()}`,
        timestamp: now,
        scope: "fleet-batch",
        planHash: shortHash(`${preset.fileName}:${applied}:${refused}:${now}`),
        summary: `Batch ${preset.fileName}: ${applied} families converged, ${refused} held/refused`,
        converged: refused === 0,
        appliedCount: applied,
        refusedCount: refused,
        residue,
      };
      setReceipts((prev) => [receipt, ...prev]);
      return receipt;
    },
    [selectedFleetIds],
  );

  const selectPresetScope = useCallback(
    (presetId: MigratorPresetId) => {
      setActiveMigratorPreset(presetId);
      setSelectedFleetIds(
        new Set(fleetRows.filter((r) => r.presetIds.includes(presetId)).map((r) => r.id)),
      );
    },
    [fleetRows],
  );

  const rePlanDriftedFamily = useCallback((rowId: string) => {
    setFleetRows((prev) =>
      prev.map((r) =>
        r.id === rowId
          ? {
              ...r,
              patchPlan: {
                ...r.patchPlan,
                status: "ready",
                refusalReason: undefined,
                planHash: shortHash(`${r.id}:replanned`),
              },
            }
          : r,
      ),
    );
  }, []);

  const jumpToParamAndCitation = useCallback(
    (paramName: string, citationId?: string) => {
      setSelectedParam(paramName);
      if (citationId) {
        setSelectedCitationId(citationId);
        setActivePdfPage(citationId.startsWith("p7") ? 7 : 6);
      } else {
        const p = family.params.find((x) => x.name === paramName);
        if (p?.provenance.citationId) {
          setSelectedCitationId(p.provenance.citationId);
          setActivePdfPage(p.provenance.citationId.startsWith("p7") ? 7 : 6);
        }
      }
    },
    [family.params],
  );

  return {
    activeFamilyId,
    setActiveFamilyId,
    family,
    activeType,
    setActiveType,
    stagedMap,
    stagedForActiveFamily,
    driftList,
    driftForActiveFamily,
    getEffectiveValue,
    getStagedEdit,
    getDrift,
    getProvenanceKind,
    commitFamilyGridEdits,
    gridRefusal,
    setGridRefusal,
    proposals,
    resolveProposal,
    toggles,
    setToggles,
    rewireConnector,
    getConnectorParam,
    currentPlanHash,
    applySingleFamilyPlan,
    discardStagedForActiveFamily,
    specJsonDraft: specJsonDrafts[activeFamilyId],
    setSpecJsonDraft: (next: string) =>
      setSpecJsonDrafts((prev) => ({ ...prev, [activeFamilyId]: next })),
    selectedParam,
    setSelectedParam,
    selectedCitationId,
    setSelectedCitationId,
    activePdfPage,
    setActivePdfPage,
    anatomySelection,
    setAnatomySelection,
    jumpToParamAndCitation,
    // Project fleet
    fleetRows,
    activeMigratorPreset,
    selectPresetScope,
    fleetStagedEdits,
    commitFleetGridEdits,
    fleetRefusal,
    selectedFleetIds,
    setSelectedFleetIds,
    applyMigratorBatch,
    rePlanDriftedFamily,
    receipts,
  };
}

export type FoundryState = ReturnType<typeof useFoundryState>;
