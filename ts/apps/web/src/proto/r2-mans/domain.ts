import type {
  Ashrae621Row,
  AvClosetProposalState,
  CombinationStatus,
  EvaluatedUnit,
  ModelCatalogEntry,
  OrdinalMismatchCase,
  OverrideField,
  ParsedRhvacRow,
  ProjectConditions,
  RevitParamWriteRow,
  RhvacDiffItem,
  RoomRecord,
  SaunaProposalState,
  ScopeRecord,
  UnitDiagnostic,
  UnitRecord,
  ZoningProposal,
} from "./types";

const TAG_REGEX =
  /\b(WWHP-\d+(?:-\d+)?|B-\d+(?:-\d+)?|OU-\d+|IU-\d+[A-Z]?|FC-\d+|WS-\d+|UH-\d+(?:-\d+)?|HP-\d+)\b/g;

export function extractTagsFromText(text: string): string[] {
  const matches = text.match(TAG_REGEX);
  return matches ? Array.from(new Set(matches)) : [];
}

export function fmtNum(n: number | null | undefined, digits = 0): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function fmtSigned(n: number, digits = 0): string {
  if (!Number.isFinite(n)) return "—";
  return (n > 0 ? "+" : "") + fmtNum(n, digits);
}

export function fmtRatio(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return `${n.toFixed(2)}×`;
}

export function hashText(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 6);
}

/* ============================================================================
 * Room Airflow Arithmetic Balance
 * Separate OA: Supply + OA + Transfer − Return − Exhaust
 * Mixed OA:    Supply + Transfer − Return − Exhaust (OA already inside Supply)
 * Note: Zero residual = arithmetic balance only, not room pressure.
 * ========================================================================== */

export function roomBalanceResidual(r: RoomRecord): number {
  const effectiveOa = r.oaMode === "separate" ? r.oaSupplyCfm : 0;
  return (
    r.terminalSupplyCfm +
    effectiveOa +
    r.transferAirCfm -
    r.terminalReturnCfm -
    r.terminalExhaustCfm
  );
}

export interface ConservedSupplyResult {
  nextRooms: RoomRecord[];
  unconservedRemainder: number;
  redistributedPeerCount: number;
}

/**
 * Conserved "Hold total" supply redistribution across unlocked peers on the same system.
 * Preserves locked peers strictly and exposes any remainder that cannot be absorbed.
 */
export function redistributeConservedSupply(
  allRooms: RoomRecord[],
  systemTag: string,
  targetRoomId: string,
  desiredSupply: number,
  holdTotal: boolean,
): ConservedSupplyResult {
  const clampedDesired = Math.max(0, Math.round(desiredSupply));
  const target = allRooms.find((r) => r.id === targetRoomId);
  if (!target) {
    return { nextRooms: allRooms, unconservedRemainder: 0, redistributedPeerCount: 0 };
  }

  if (!holdTotal) {
    return {
      nextRooms: allRooms.map((r) =>
        r.id === targetRoomId ? { ...r, terminalSupplyCfm: clampedDesired } : r,
      ),
      unconservedRemainder: 0,
      redistributedPeerCount: 0,
    };
  }

  const delta = clampedDesired - target.terminalSupplyCfm;
  if (delta === 0) {
    return { nextRooms: allRooms, unconservedRemainder: 0, redistributedPeerCount: 0 };
  }

  const unlockedPeers = allRooms.filter(
    (r) => r.revitSystemTag === systemTag && r.id !== targetRoomId && !r.lockedForHoldTotal,
  );

  if (unlockedPeers.length === 0) {
    return {
      nextRooms: allRooms.map((r) =>
        r.id === targetRoomId ? { ...r, terminalSupplyCfm: clampedDesired } : r,
      ),
      unconservedRemainder: delta,
      redistributedPeerCount: 0,
    };
  }

  const peerOldTotal = unlockedPeers.reduce((s, r) => s + r.terminalSupplyCfm, 0);
  const desiredPeerTotal = peerOldTotal - delta;
  const achievablePeerTotal = Math.max(0, desiredPeerTotal);
  const unconservedRemainder = achievablePeerTotal - desiredPeerTotal; // positive if peers bottomed out at 0

  // Exact cumulative integer apportionment across unlocked peers
  const newPeerValues = new Map<string, number>();
  let prevCum = 0;
  let weightCum = 0;
  for (let i = 0; i < unlockedPeers.length; i++) {
    const peer = unlockedPeers[i]!;
    const weight = peerOldTotal > 0 ? peer.terminalSupplyCfm : 1;
    const totalWeight = peerOldTotal > 0 ? peerOldTotal : unlockedPeers.length;
    weightCum += weight;
    const nextCum = Math.round((achievablePeerTotal * weightCum) / totalWeight);
    newPeerValues.set(peer.id, Math.max(0, nextCum - prevCum));
    prevCum = nextCum;
  }

  return {
    nextRooms: allRooms.map((r) => {
      if (r.id === targetRoomId) return { ...r, terminalSupplyCfm: clampedDesired };
      const nv = newPeerValues.get(r.id);
      return nv !== undefined ? { ...r, terminalSupplyCfm: nv } : r;
    }),
    unconservedRemainder,
    redistributedPeerCount: unlockedPeers.length,
  };
}

/* ============================================================================
 * 2021 IRC Table M1505.4.3(1), ASHRAE 62.2-2016, ASHRAE 62.1 & Specialty Loads
 * ========================================================================== */

export const IRC_AREA_BANDS = [
  { id: "lt1500", label: "< 1,500", min: 0, max: 1500 },
  { id: "1501-3000", label: "1,501 – 3,000", min: 1501, max: 3000 },
  { id: "3001-4500", label: "3,001 – 4,500", min: 3001, max: 4500 },
  { id: "4501-6000", label: "4,501 – 6,000", min: 4501, max: 6000 },
  { id: "6001-7500", label: "6,001 – 7,500", min: 6001, max: 7500 },
  { id: "gt7500", label: "> 7,500", min: 7501, max: Number.POSITIVE_INFINITY },
] as const;

export const IRC_BEDROOM_BANDS = [
  { id: "0-1", label: "0–1", min: 0, max: 1 },
  { id: "2-3", label: "2–3", min: 2, max: 3 },
  { id: "4-5", label: "4–5", min: 4, max: 5 },
  { id: "6-7", label: "6–7", min: 6, max: 7 },
  { id: "gt7", label: "> 7", min: 8, max: Number.POSITIVE_INFINITY },
] as const;

export const IRC_TABLE_CFM: readonly (readonly number[])[] = [
  [30, 45, 60, 75, 90],
  [45, 60, 75, 90, 105],
  [60, 75, 90, 105, 120],
  [75, 90, 105, 120, 135],
  [90, 105, 120, 135, 150],
  [105, 120, 135, 150, 165],
];

export function lookupIrcVentCfm(areaSf: number, bedrooms: number, strategy: string) {
  const rowIdx = IRC_AREA_BANDS.findIndex((b) => areaSf <= b.max);
  const colIdx = IRC_BEDROOM_BANDS.findIndex((b) => bedrooms <= b.max);
  const safeRow = rowIdx === -1 ? IRC_AREA_BANDS.length - 1 : rowIdx;
  const safeCol = colIdx === -1 ? IRC_BEDROOM_BANDS.length - 1 : colIdx;
  const continuousCfm = IRC_TABLE_CFM[safeRow]![safeCol]!;
  const isIntermittent = strategy.toLowerCase().startsWith("intermittent");
  return {
    rowIdx: safeRow,
    colIdx: safeCol,
    continuousCfm,
    requiredCfm: isIntermittent ? continuousCfm * 2 : continuousCfm,
    isIntermittent,
  };
}

/**
 * ASHRAE 62.2-2016: 0.03 * Area + 7.5 * Occupants
 * Note: Standard default is (bedrooms + 1) occupants, while Osuri vent sheet counts 6 occupants -> 273.15 CFM at 7,605 sf.
 */
export function calcAshrae622Cfm(areaSf: number, occupants: number): number {
  return Number((0.03 * areaSf + 7.5 * occupants).toFixed(2));
}

export function calcBlowerDoorCfm50(volumeCf: number, ach50: number): number {
  return Math.floor((volumeCf * ach50) / 60);
}

export function calcMiscReturnLatentCredit(ventLatGain: number): number {
  return Math.round(ventLatGain * -0.5);
}

export function calcSaunaLoad(sauna: SaunaProposalState) {
  const totalInputBtu = sauna.inputKw * 3412.14;
  const spaceSensibleBtu = totalInputBtu * sauna.spaceFraction;
  return { totalInputBtu, spaceSensibleBtu };
}

export function calcAvCloset(av: AvClosetProposalState) {
  const deltaT = Math.max(1, av.maxEquipTempF - av.roomSetpointF);
  if (av.mode === "solve-load") {
    const heatBtu = 1.08 * av.assumedCfm * deltaT;
    return { deltaT, heatBtu, requiredCfm: av.assumedCfm };
  }
  const requiredCfm = av.equipHeatBtu / (1.08 * deltaT);
  return { deltaT, heatBtu: av.equipHeatBtu, requiredCfm };
}

export function evaluateAshrae621Row(row: Ashrae621Row) {
  const oaReqCfm = row.occupancy * row.rpCfmPerPerson + row.areaSf * row.raCfmPerSf;
  const actualOaReqCfm = oaReqCfm / Math.max(0.1, row.ez);
  const compliant = row.designVentCfm >= actualOaReqCfm;
  return { oaReqCfm, actualOaReqCfm, compliant };
}

/* ============================================================================
 * Core Manual S Unit Evaluation — Exact Unrounded Inputs, Multi-Head Custody
 * ========================================================================== */

export function evaluateUnits(
  units: UnitRecord[],
  rooms: RoomRecord[],
  conditions: ProjectConditions,
  catalog: ModelCatalogEntry[],
): EvaluatedUnit[] {
  const catalogByModel = new Map(catalog.map((m) => [m.model, m]));
  const unitByTag = new Map(units.map((u) => [u.tag, u]));

  const roomsBySystem = new Map<string, RoomRecord[]>();
  for (const room of rooms) {
    const bucket = roomsBySystem.get(room.revitSystemTag) ?? [];
    bucket.push(room);
    roomsBySystem.set(room.revitSystemTag, bucket);
  }

  const childrenByParent = new Map<string, UnitRecord[]>();
  for (const unit of units) {
    if (unit.parentTag && unit.parentTag !== unit.tag) {
      const list = childrenByParent.get(unit.parentTag) ?? [];
      list.push(unit);
      childrenByParent.set(unit.parentTag, list);
    }
  }

  // Evaluate multi-head combination validity per parent OU
  const comboByParent = new Map<string, CombinationStatus>();
  for (const unit of units) {
    if (!unit.dsbCombinationBaseline) continue;
    const kids = childrenByParent.get(unit.tag) ?? [];
    const changedSiblings: CombinationStatus["changedSiblings"] = [];
    for (const [childTag, expectedModel] of Object.entries(unit.dsbCombinationBaseline)) {
      const child = unitByTag.get(childTag);
      if (child && child.model !== expectedModel) {
        changedSiblings.push({
          tag: childTag,
          expectedModel,
          actualModel: child.model,
        });
      }
    }
    const parentModelChanged = unit.model !== unit.originalModel;
    const invalidated =
      (changedSiblings.length > 0 || parentModelChanged) && !unit.combinationReratedAt;
    const detail = invalidated
      ? changedSiblings.length > 0
        ? `${unit.tag} multi-head combination invalidated: ${changedSiblings.map((c) => `${c.tag} (${c.expectedModel} → ${c.actualModel})`).join(", ")}. Re-rate ${unit.tag} in DSB before relying on sibling capacities.`
        : `${unit.tag} outdoor model changed (${unit.originalModel} → ${unit.model}). Re-rate multi-head combination in DSB.`
      : unit.combinationReratedAt
        ? `${unit.tag} scenario re-rated (${unit.combinationReratedAt})`
        : `${unit.tag} DSB multi-head combination verified (${kids.map((k) => k.tag).join(" + ")})`;

    comboByParent.set(unit.tag, {
      isMultiHead: true,
      parentTag: unit.tag,
      invalidated,
      changedSiblings,
      detail,
    });
  }

  // Pass 1: Leaf raw loads (preserving exact RHVAC system readings — NEVER fabricating coincident peaks)
  const rawLoadByTag = new Map<
    string,
    { sens: number; net: number; heat: number; area: number; cfm: number }
  >();

  for (const unit of units) {
    const hasChildren = (childrenByParent.get(unit.tag)?.length ?? 0) > 0;
    if (hasChildren) continue;
    rawLoadByTag.set(unit.tag, {
      sens: unit.rhvacSensLoad,
      net: unit.rhvacNetLoad,
      heat: unit.rhvacHeatLoad,
      area: unit.rhvacAreaSf,
      cfm: unit.rhvacCfm,
    });
  }

  // Pass 2: Parent plant & outdoor unit rollups (counting each non-standby demand once)
  for (const unit of units) {
    const children = childrenByParent.get(unit.tag);
    if (!children || children.length === 0) continue;
    let sens = 0;
    let net = 0;
    let heat = 0;
    let area = 0;
    let cfm = 0;
    for (const child of children) {
      if (child.standbyOnly) continue;
      const childRaw = rawLoadByTag.get(child.tag);
      const ov = child.overrides;
      if (childRaw) {
        sens += ov.sensLoad?.value ?? childRaw.sens;
        net += ov.netLoad?.value ?? childRaw.net;
        heat += ov.heatLoad?.value ?? childRaw.heat;
        area += childRaw.area;
        cfm += childRaw.cfm;
      }
    }
    rawLoadByTag.set(unit.tag, { sens, net, heat, area, cfm });
  }

  const heatOdtDefault = conditions.heatOdtWb ?? conditions.heatOdtDb;
  const { constants } = conditions;

  return units.map((unit) => {
    const children = childrenByParent.get(unit.tag) ?? [];
    const isParent = children.length > 0;
    const assignedRooms = roomsBySystem.get(unit.tag) ?? [];
    const raw = rawLoadByTag.get(unit.tag) ?? {
      sens: unit.rhvacSensLoad,
      net: unit.rhvacNetLoad,
      heat: unit.rhvacHeatLoad,
      area: unit.rhvacAreaSf,
      cfm: unit.rhvacCfm,
    };

    const combination =
      comboByParent.get(unit.tag) ??
      (unit.parentTag ? (comboByParent.get(unit.parentTag) ?? null) : null);

    const ov = unit.overrides;
    const coolOdtDb = ov.coolOdtDb?.value ?? conditions.coolOdtDb;
    const coolIdtDb = ov.coolIdtDb?.value ?? unit.dsb?.idtDb ?? conditions.coolIdtDb;
    const coolIdtWb = ov.coolIdtWb?.value ?? unit.dsb?.idtWb ?? conditions.coolIdtWb;
    const heatIdt = ov.heatIdt?.value ?? unit.dsb?.heatIdt ?? conditions.heatIdt;

    const sensLoad = ov.sensLoad?.value ?? raw.sens;
    const netLoad = ov.netLoad?.value ?? raw.net;
    const heatLoad = ov.heatLoad?.value ?? raw.heat;

    const catalogEntry = catalogByModel.get(unit.model);
    const useDsb = Boolean(unit.dsb && unit.dsb.model === unit.model);
    const qty = Math.max(1, unit.qty || 1);

    let capSource: EvaluatedUnit["capSource"] = "missing";
    let sensCap: number | null = null;
    let netCap: number | null = null;
    let heatCap: number | null = null;

    // Exact UNROUNDED capacities — never round before dividing!
    if (useDsb && unit.dsb) {
      capSource = combination?.invalidated ? "invalidated-combo" : "dsb";
      sensCap = unit.dsb.sensCap * qty;
      netCap = unit.dsb.netCap * qty;
      heatCap = unit.dsb.heatCap * qty;
    } else if (catalogEntry) {
      capSource = combination?.invalidated ? "invalidated-combo" : "catalog";
      sensCap = catalogEntry.sensCap !== null ? catalogEntry.sensCap * qty : null;
      netCap = catalogEntry.netCap !== null ? catalogEntry.netCap * qty : null;
      heatCap = catalogEntry.heatCap !== null ? catalogEntry.heatCap * qty : null;
    }

    if (ov.sensCap) {
      sensCap = ov.sensCap.value;
      capSource = "override";
    }
    if (ov.netCap) {
      netCap = ov.netCap.value;
      capSource = "override";
    }
    if (ov.heatCap) {
      heatCap = ov.heatCap.value;
      capSource = "override";
    }

    const sensRatio = sensCap !== null && sensCap > 0 && sensLoad > 0 ? sensCap / sensLoad : null;
    const netRatio = netCap !== null && netCap > 0 && netLoad > 0 ? netCap / netLoad : null;
    const heatRatio = heatCap !== null && heatCap > 0 && heatLoad > 0 ? heatCap / heatLoad : null;

    const latSenConvBtu =
      sensRatio !== null && sensRatio < 1 && netCap !== null && sensCap !== null && netCap > sensCap
        ? (netCap - sensCap) / 2 + sensCap
        : null;

    const partySensLoad =
      unit.people > 0 ? sensLoad + unit.people * constants.partySensPerPerson : null;
    const partyNetLoad =
      unit.people > 0 ? netLoad + unit.people * constants.partyNetPerPerson : null;
    const partySensRatio =
      partySensLoad && partySensLoad > 0 && sensCap ? sensCap / partySensLoad : null;
    const partyNetRatio = partyNetLoad && partyNetLoad > 0 && netCap ? netCap / partyNetLoad : null;

    const heatDeficit = heatCap !== null && heatLoad > 0 ? heatLoad - heatCap : 0;
    const heatStripsKw =
      unit.parentTag &&
      unit.kind !== "plant-boiler" &&
      unit.kind !== "plant-wwhp" &&
      unit.kind !== "wine" &&
      heatCap !== null &&
      heatDeficit > constants.stripThresholdBtu
        ? Math.ceil(heatDeficit / constants.btuPerKw)
        : 0;

    // Airflow three-truth reconciliation
    const equipmentFanCfm =
      useDsb && unit.dsb
        ? unit.dsb.fanCfm * qty
        : catalogEntry
          ? catalogEntry.ratedCfm * qty
          : null;
    const terminalSupplyCfm = assignedRooms.reduce((s, r) => s + r.terminalSupplyCfm, 0);
    const terminalReturnCfm = assignedRooms.reduce((s, r) => s + r.terminalReturnCfm, 0);
    const terminalExhaustCfm = assignedRooms.reduce((s, r) => s + r.terminalExhaustCfm, 0);
    const oaSupplyCfm = assignedRooms.reduce((s, r) => s + r.oaSupplyCfm, 0);

    const airflowDeltaManJVsEquip =
      equipmentFanCfm !== null && raw.cfm > 0 && !isParent ? raw.cfm - equipmentFanCfm : null;
    const airflowDeltaTerminalsVsManJ = assignedRooms.length > 0 ? terminalSupplyCfm - raw.cfm : 0;

    // Nominal connection ratio for VRF outdoor units
    let connectedCapRatio: number | null = null;
    if (unit.kind === "outdoor-vrf" && catalogEntry && catalogEntry.nominalBtu > 0) {
      const childNominalSum = children.reduce((sum, c) => {
        const cm = catalogByModel.get(c.model);
        return sum + (cm ? cm.nominalBtu * Math.max(1, c.qty) : 0);
      }, 0);
      if (childNominalSum > 0) {
        connectedCapRatio = childNominalSum / (catalogEntry.nominalBtu * qty);
      }
    }

    const overrideEntries = Object.values(ov).filter(Boolean);
    const overrideCount = overrideEntries.length;
    const staleOverrideCount = overrideEntries.filter((o) => o?.stale).length;

    const diagnostics: UnitDiagnostic[] = [];

    if (combination?.invalidated) {
      diagnostics.push({
        code: "COMBO_INVALIDATED",
        severity: "alarm",
        label: "Combo invalidated",
        detail: combination.detail,
      });
    }
    if (!unit.inRhvac && !isParent && unit.kind !== "plant-boiler") {
      diagnostics.push({
        code: "MISSING_IN_RHVAC",
        severity: "alarm",
        label: "No RHVAC system",
        detail: `${unit.tag} is placed in Revit but no RHVAC system name contains "${unit.tag}" as a whole word.`,
      });
    }
    if (!unit.inRevit) {
      diagnostics.push({
        code: "MISSING_IN_REVIT",
        severity: "alarm",
        label: "Not in Revit",
        detail: `${unit.tag} appears in RHVAC Load Preview but has no matching Mechanical Equipment Mark in Revit.`,
      });
    }
    if (capSource === "missing") {
      diagnostics.push({
        code: "UNKNOWN_MODEL",
        severity: "alarm",
        label: "Unknown model",
        detail: `Model "${unit.model || "blank"}" is absent from DSB and catalog.`,
      });
    }
    if (sensRatio !== null && sensRatio < constants.ratioFloor) {
      diagnostics.push({
        code: "UNDER_SENS",
        severity: "alarm",
        label: `Sens ${sensRatio.toFixed(2)}×`,
        detail: `Sensible capacity (${fmtNum(sensCap)} Btu/h) is below ${constants.ratioFloor}× load (${fmtNum(sensLoad)} Btu/h).`,
      });
    }
    if (netRatio !== null && netRatio < constants.ratioFloor) {
      diagnostics.push({
        code: "UNDER_NET",
        severity: "alarm",
        label: `Net ${netRatio.toFixed(2)}×`,
        detail: `Net cooling capacity (${fmtNum(netCap)} Btu/h) is below ${constants.ratioFloor}× load (${fmtNum(netLoad)} Btu/h).`,
      });
    }
    if (heatRatio !== null && heatRatio < constants.ratioFloor) {
      diagnostics.push({
        code: "UNDER_HEAT",
        severity: "alarm",
        label: `Heat ${heatRatio.toFixed(2)}×`,
        detail: `Heating capacity (${fmtNum(heatCap)} Btu/h) is below ${constants.ratioFloor}× load (${fmtNum(heatLoad)} Btu/h)${heatStripsKw > 0 ? ` — needs ${heatStripsKw} kW aux strips` : ""}.`,
      });
    }
    if (
      sensRatio !== null &&
      sensRatio > constants.oversizeWarnRatio &&
      unit.kind !== "wine" &&
      unit.kind !== "unit-heater" &&
      !unit.areaServed.toLowerCase().includes("a/v")
    ) {
      diagnostics.push({
        code: "OVERSIZED",
        severity: "caution",
        label: `High ${sensRatio.toFixed(2)}×`,
        detail: `Sensible ratio exceeds ${constants.oversizeWarnRatio.toFixed(2)}× — review turndown or party load.`,
      });
    }
    if (airflowDeltaManJVsEquip !== null && Math.abs(airflowDeltaManJVsEquip) >= 5) {
      diagnostics.push({
        code: "UPDATE_MANJ_AIRFLOW",
        severity: "caution",
        label: "Update ManJ Airflows",
        detail: `RHVAC CFM (${raw.cfm}) ≠ selected fan CFM (${equipmentFanCfm}) by ${fmtSigned(airflowDeltaManJVsEquip)} CFM.`,
      });
    }
    if (staleOverrideCount > 0) {
      diagnostics.push({
        code: "STALE_OVERRIDE",
        severity: "caution",
        label: `${staleOverrideCount} stale override`,
        detail: "RHVAC re-import shifted the underlying load beneath an active manual override.",
      });
    }
    if (assignedRooms.length > 0 && Math.abs(airflowDeltaTerminalsVsManJ) > 25) {
      diagnostics.push({
        code: "TERMINAL_IMBALANCE",
        severity: "caution",
        label: `Term ${fmtSigned(airflowDeltaTerminalsVsManJ)} CFM`,
        detail: `Modeled supply terminals (${terminalSupplyCfm} CFM) differ from RHVAC design (${raw.cfm} CFM).`,
      });
    }
    const driftedRooms = assignedRooms.filter((r) => r.revitSystemTag !== r.rhvacSystemTag);
    if (driftedRooms.length > 0) {
      diagnostics.push({
        code: "ZONE_DRIFT",
        severity: "caution",
        label: `${driftedRooms.length} zone drift`,
        detail: `Revit Space vs RHVAC system mismatch on: ${driftedRooms.map((r) => r.revitName).join(", ")}.`,
      });
    }

    const status: EvaluatedUnit["status"] = diagnostics.some((d) => d.severity === "alarm")
      ? "alarm"
      : diagnostics.some((d) => d.severity === "caution") || overrideCount > 0
        ? "caution"
        : "ok";

    return {
      unit,
      childTags: children.map((c) => c.tag),
      rooms: assignedRooms,
      isParent,
      areaServed: unit.areaServed,
      areaSf: raw.area,
      coolOdtDb,
      coolIdtDb,
      coolIdtWb,
      heatOdt: heatOdtDefault,
      heatIdt,
      sensLoad,
      netLoad,
      heatLoad,
      rawSensLoad: raw.sens,
      rawNetLoad: raw.net,
      rawHeatLoad: raw.heat,
      sensCap,
      netCap,
      heatCap,
      capSource,
      combination,
      sensRatio,
      netRatio,
      heatRatio,
      latSenConvBtu,
      partySensLoad,
      partyNetLoad,
      partySensRatio,
      partyNetRatio,
      heatStripsKw,
      rhvacCfm: raw.cfm,
      equipmentFanCfm,
      terminalSupplyCfm,
      terminalReturnCfm,
      terminalExhaustCfm,
      oaSupplyCfm,
      airflowDeltaManJVsEquip,
      airflowDeltaTerminalsVsManJ,
      connectedCapRatio,
      overrideCount,
      staleOverrideCount,
      diagnostics,
      status,
    };
  });
}

/* ============================================================================
 * RHVAC TSV Paste Parser & Diff Builder (Preserves Retained Systems)
 * ========================================================================== */

function parseNum(raw?: string): number | null {
  if (!raw) return null;
  const cleaned = raw.replaceAll(",", "").trim();
  if (!cleaned || cleaned === "-" || cleaned === "None") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function parseRhvacTsv(text: string): ParsedRhvacRow[] {
  const lines = text.split(/\r?\n/);
  const rows: ParsedRhvacRow[] = [];
  let activeSystemTag: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;

    const cols = trimmed.includes("\t")
      ? trimmed.split("\t").map((c) => c.trim())
      : trimmed.split(/\s{2,}/).map((c) => c.trim());

    const label = cols[0] ?? "";
    if (!label || /^(scope|paste your|\(sf\))/i.test(label)) continue;

    const isFull = cols.length >= 10;
    const areaSf = parseNum(isFull ? cols[4] : cols[1]);
    const sensGain = parseNum(isFull ? cols[5] : cols[2]);
    const latGain = parseNum(isFull ? cols[6] : cols[3]);
    const netGain = parseNum(isFull ? cols[7] : cols[4]);
    const sensLoss = parseNum(isFull ? cols[8] : cols[5]);
    const htgCfm = isFull ? parseNum(cols[9]) : null;
    const clgCfm = isFull ? parseNum(cols[10]) : null;
    const actCfm = parseNum(isFull ? cols[11] : cols[6]);

    let kind: ParsedRhvacRow["kind"] = "room";
    let extractedTags: string[] = [];

    if (/^building$/i.test(label)) {
      kind = "building";
      activeSystemTag = null;
    } else if (/^system\s+\d+/i.test(label)) {
      kind = "system";
      extractedTags = extractTagsFromText(label);
      activeSystemTag = extractedTags[0] ?? null;
    } else if (/^ventilation$/i.test(label)) {
      kind = "ventilation";
    } else if (/^misc\.\s*return/i.test(label)) {
      kind = "misc-return";
    } else if (/^zone\s+\d+/i.test(label)) {
      kind = "zone";
    } else {
      kind = "room";
    }

    rows.push({
      lineNo: i + 1,
      kind,
      label,
      systemTag: activeSystemTag,
      extractedTags,
      areaSf,
      sensGain,
      latGain,
      netGain,
      sensLoss,
      htgCfm,
      clgCfm,
      actCfm,
    });
  }

  return rows;
}

export function buildReconcileDiffs(
  parsed: ParsedRhvacRow[],
  evaluated: EvaluatedUnit[],
  rooms: RoomRecord[],
  ordinalMismatch?: OrdinalMismatchCase,
): { diffs: RhvacDiffItem[]; retainedTags: string[]; matchedTags: string[] } {
  const diffs: RhvacDiffItem[] = [];
  const evalByTag = new Map(evaluated.map((e) => [e.unit.tag, e]));
  const parsedSystemsByTag = new Map<string, ParsedRhvacRow>();

  // 0. Ordinal refusal proof (e.g., Cleremont System 1 Family Room vs DSB System 1 Garage)
  if (ordinalMismatch) {
    diffs.push({
      id: "ordinal-refusal-sys1",
      kind: "ordinal-refusal",
      severity: "alarm",
      subject: ordinalMismatch.systemOrdinal,
      field: "Ordinal Join Refused",
      before: `RHVAC: ${ordinalMismatch.rhvacLabel.split("(")[0]!.trim()}`,
      after: `DSB: ${ordinalMismatch.dsbRoomName}`,
      detail: ordinalMismatch.reason,
    });
  }

  // Track system rows without whole-word Mark
  for (const row of parsed) {
    if (row.kind === "system") {
      if (row.extractedTags.length === 0) {
        diffs.push({
          id: `no-mark-${row.lineNo}`,
          kind: "ordinal-refusal",
          severity: "caution",
          subject: row.label,
          field: "Missing Whole-Word Mark",
          before: "No Revit Mark in RHVAC title",
          after: "Refused ordinal guess",
          detail: `Line ${row.lineNo} ("${row.label}") has no equipment Mark. Add whole-word Mark (e.g. HP-1) or link via Takeoffs rather than joining by System number.`,
        });
      }
      for (const tag of row.extractedTags) {
        parsedSystemsByTag.set(tag, row);
      }
    }
  }

  const matchedTags: string[] = [];

  // 1. Compare parsed RHVAC systems against existing Revit/project units
  for (const [tag, pRow] of parsedSystemsByTag) {
    const existing = evalByTag.get(tag);
    if (!existing || !existing.unit.inRevit) {
      diffs.push({
        id: `missing-revit-${tag}`,
        kind: "missing-in-revit",
        severity: "alarm",
        subject: tag,
        field: "Not in Revit",
        before: "missing Mark",
        after: pRow.label,
        detail: `RHVAC defines "${pRow.label}" (${fmtNum(pRow.netGain)} Btu/h net), but no Mechanical Equipment Mark "${tag}" exists in Revit.`,
      });
      continue;
    }

    matchedTags.push(tag);
    const u = existing.unit;

    if (
      (pRow.sensGain !== null && Math.abs(pRow.sensGain - u.rhvacSensLoad) > 1) ||
      (pRow.netGain !== null && Math.abs(pRow.netGain - u.rhvacNetLoad) > 1)
    ) {
      const hasOverride = existing.overrideCount > 0;
      diffs.push({
        id: `load-changed-${tag}`,
        kind: hasOverride ? "stale-override" : "load-changed",
        severity: "caution",
        subject: tag,
        field: hasOverride ? "Load Shift Under Override" : "RHVAC Load Changed",
        before: `${fmtNum(u.rhvacSensLoad)} / ${fmtNum(u.rhvacNetLoad)} Btu/h`,
        after: `${fmtNum(pRow.sensGain)} / ${fmtNum(pRow.netGain)} Btu/h`,
        detail: hasOverride
          ? `RHVAC re-import shifted ${tag} loads beneath ${existing.overrideCount} active override(s). Applying will flag overrides stale for review.`
          : `RHVAC re-import shifted ${tag} cooling load (${fmtSigned((pRow.netGain ?? u.rhvacNetLoad) - u.rhvacNetLoad)} Btu/h net).`,
        resolvableAction: {
          label: "Apply Load",
          kind: "apply-rhvac-loads",
          targetTag: tag,
        },
      });
    }

    if (
      pRow.actCfm !== null &&
      existing.equipmentFanCfm !== null &&
      Math.abs(pRow.actCfm - existing.equipmentFanCfm) >= 5
    ) {
      diffs.push({
        id: `cfm-drift-${tag}`,
        kind: "cfm-drift",
        severity: "caution",
        subject: tag,
        field: "Update ManJ Airflows",
        before: `RHVAC ${pRow.actCfm} CFM`,
        after: `Fan ${existing.equipmentFanCfm} CFM`,
        detail: `RHVAC system airflow (${pRow.actCfm} CFM) differs from selected equipment fan (${existing.equipmentFanCfm} CFM).`,
        resolvableAction: {
          label: `Sync ${existing.equipmentFanCfm} CFM`,
          kind: "sync-manj-cfm",
          targetTag: tag,
          numericValue: existing.equipmentFanCfm,
        },
      });
    }
  }

  // 2. Existing units: missing in RHVAC, stale overrides, invalidated multi-head combinations
  for (const ev of evaluated) {
    if (ev.combination?.invalidated && ev.isParent) {
      diffs.push({
        id: `combo-inv-${ev.unit.tag}`,
        kind: "combo-invalidated",
        severity: "alarm",
        subject: ev.unit.tag,
        field: "Combo Invalidated",
        before: Object.entries(ev.unit.dsbCombinationBaseline ?? {})
          .map(([t, m]) => `${t}:${m}`)
          .join(" + "),
        after: "Re-rate in DSB",
        detail: ev.combination.detail,
        resolvableAction: {
          label: `Inspect ${ev.unit.tag}`,
          kind: "inspect-unit",
          targetTag: ev.unit.tag,
        },
      });
    }

    if (
      !ev.unit.inRhvac &&
      !ev.isParent &&
      ev.unit.kind !== "plant-boiler" &&
      !parsedSystemsByTag.has(ev.unit.tag)
    ) {
      diffs.push({
        id: `missing-rhvac-${ev.unit.tag}`,
        kind: "missing-in-rhvac",
        severity: "alarm",
        subject: ev.unit.tag,
        field: "Missing in RHVAC",
        before: `Revit ${ev.unit.revitMark}`,
        after: "unmatched",
        detail: `Revit Mark ${ev.unit.revitMark} (${ev.unit.areaServed}) has no whole-word tag match in RHVAC Load Preview.`,
      });
    }

    for (const [field, ov] of Object.entries(ev.unit.overrides) as [
      OverrideField,
      NonNullable<UnitRecord["overrides"][OverrideField]>,
    ][]) {
      if (ov?.stale) {
        diffs.push({
          id: `stale-ov-${ev.unit.tag}-${field}`,
          kind: "stale-override",
          severity: "caution",
          subject: ev.unit.tag,
          field: `Stale Override · ${field}`,
          before: `${ov.originalValue} → ${ov.value}`,
          after: "recheck basis",
          detail: ov.staleDetail ?? `Override "${ov.reason}" flagged stale after RHVAC revision.`,
          resolvableAction: {
            label: "Confirm Basis",
            kind: "verify-override",
            targetTag: ev.unit.tag,
            overrideField: field,
          },
        });
      }
    }
  }

  // 3. Room thermal zoning vs RHVAC drift
  for (const room of rooms) {
    if (room.revitSystemTag !== room.rhvacSystemTag) {
      diffs.push({
        id: `zone-drift-${room.id}`,
        kind: "zone-drift",
        severity: "caution",
        subject: `${room.revitNumber} ${room.revitName}`,
        field: "Zoning Disagreement",
        before: `RHVAC ${room.rhvacSystemTag}`,
        after: `Revit ${room.revitSystemTag}`,
        detail: `Revit Space belongs to ${room.revitSystemTag} while RHVAC places "${room.rhvacRoomName}" under ${room.rhvacSystemTag}. Stage a Takeoffs zoning proposal for Manual J rerun (never fabricate a peak).`,
        resolvableAction: {
          label: "Stage Proposal",
          kind: "stage-zoning-proposal",
          targetTag: room.revitSystemTag,
          roomId: room.id,
        },
      });
    }
  }

  // Retained units outside partial paste
  const retainedTags = evaluated
    .filter(
      (e) =>
        !e.isParent &&
        e.unit.kind !== "plant-boiler" &&
        e.unit.inRhvac &&
        !parsedSystemsByTag.has(e.unit.tag),
    )
    .map((e) => e.unit.tag);

  return { diffs, retainedTags, matchedTags };
}

/* ============================================================================
 * Staged Revit Parameter Write-Back Plan (Simulated Document — Proof Owed)
 * ========================================================================== */

export function buildRevitSyncPlan(
  evaluated: EvaluatedUnit[],
  rooms: RoomRecord[],
  scopes: ScopeRecord[],
  conditions: ProjectConditions,
  selectedTag: string,
  proposals: ZoningProposal[],
): RevitParamWriteRow[] {
  const rows: RevitParamWriteRow[] = [];

  // Put selected unit first, then top units
  const ordered = [
    ...evaluated.filter((e) => e.unit.tag === selectedTag),
    ...evaluated.filter((e) => e.unit.tag !== selectedTag).slice(0, 8),
  ];

  for (const ev of ordered) {
    const modelChanged = ev.unit.model !== ev.unit.originalModel;
    rows.push({
      id: `eq-${ev.unit.tag}-model`,
      targetCategory: "Mechanical Equipment",
      elementTag: ev.unit.tag,
      revitElementId: ev.unit.revitElementId,
      parameterName: "PE_SelectedModel",
      currentValue: ev.unit.originalModel,
      stagedValue: ev.unit.model,
      unit: "",
      changed: modelChanged,
    });
    rows.push({
      id: `eq-${ev.unit.tag}-ratio`,
      targetCategory: "Mechanical Equipment",
      elementTag: ev.unit.tag,
      revitElementId: ev.unit.revitElementId,
      parameterName: "PE_SensNetHeatRatio",
      currentValue: "unwritten",
      stagedValue: `${fmtRatio(ev.sensRatio)} / ${fmtRatio(ev.netRatio)} / ${fmtRatio(ev.heatRatio)}`,
      unit: "",
      changed: true,
    });
    if (ev.heatStripsKw > 0) {
      rows.push({
        id: `eq-${ev.unit.tag}-strips`,
        targetCategory: "Mechanical Equipment",
        elementTag: ev.unit.tag,
        revitElementId: ev.unit.revitElementId,
        parameterName: "PE_Auxiliary_kW",
        currentValue: "0",
        stagedValue: `${ev.heatStripsKw}`,
        unit: "kW",
        changed: true,
      });
    }
  }

  const focusRooms = rooms.filter((r) => r.revitSystemTag === selectedTag);
  const shownRooms = (focusRooms.length > 0 ? focusRooms : rooms).slice(0, 6);
  for (const room of shownRooms) {
    const pendingMove = proposals.find((p) => p.roomId === room.id);
    rows.push({
      id: `sp-${room.id}-cool`,
      targetCategory: "MEP Space",
      elementTag: `${room.revitNumber} ${room.revitName}`,
      revitElementId: room.revitSpaceId,
      parameterName: "Space.DesignCoolingLoad",
      currentValue: `${fmtNum(Math.round(room.netGain * 0.96))}`,
      stagedValue: pendingMove
        ? `${fmtNum(room.netGain)} (hold: zoning rerun)`
        : `${fmtNum(room.netGain)}`,
      unit: "Btu/h",
      changed: true,
    });
    rows.push({
      id: `sp-${room.id}-cfm`,
      targetCategory: "MEP Space",
      elementTag: `${room.revitNumber} ${room.revitName}`,
      revitElementId: room.revitSpaceId,
      parameterName: "Space.DesignSupplyAirflow",
      currentValue: `${room.rhvacCfm}`,
      stagedValue: `${room.terminalSupplyCfm}`,
      unit: "CFM",
      changed: room.terminalSupplyCfm !== room.rhvacCfm,
    });
  }

  for (const scope of scopes) {
    const cfm50 = calcBlowerDoorCfm50(scope.volumeCf, scope.ach50);
    rows.push({
      id: `bod-${scope.id}`,
      targetCategory: "BoD Scope",
      elementTag: scope.name,
      revitElementId: `PE_Scope:${scope.id}`,
      parameterName: "PE_BoD_Basis",
      currentValue: `${conditions.station} · ${conditions.climateZone}`,
      stagedValue: `${fmtNum(scope.areaSf)} sf · ${scope.bedrooms} bd · ${fmtNum(cfm50)} CFM50`,
      unit: "",
      changed: true,
    });
  }

  return rows;
}
