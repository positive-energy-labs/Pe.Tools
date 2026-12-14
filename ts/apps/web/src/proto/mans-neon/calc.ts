import type {
  Ashrae621Row,
  AvClosetCalcState,
  EvaluatedUnit,
  ModelCatalogEntry,
  OverrideField,
  ParsedRhvacRow,
  ProjectConditions,
  RevitParamWriteRow,
  RhvacDiffItem,
  RoomRecord,
  SaunaCalcState,
  ScopeRecord,
  UnitDiagnostic,
  UnitRecord,
} from "./types";

const TAG_REGEX =
  /\b(WWHP-\d+(?:-\d+)?|B-\d+(?:-\d+)?|OU-\d+|IU-\d+[A-Z]?|FC-\d+|WS-\d+|UH-\d+(?:-\d+)?)\b/g;

export function extractTagsFromText(text: string): string[] {
  const matches = text.match(TAG_REGEX);
  return matches ? Array.from(new Set(matches)) : [];
}

/**
 * 2021 IRC Table M1505.4.3(1) — Continuous Whole-House Mechanical Ventilation System Airflow Rate (CFM)
 */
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

export function calcAshrae622Cfm(areaSf: number, bedrooms: number): number {
  return Number((0.03 * areaSf + 7.5 * (bedrooms + 1)).toFixed(2));
}

export function calcBlowerDoorCfm50(volumeCf: number, ach50: number): number {
  return Math.floor((volumeCf * ach50) / 60);
}

export function calcMiscReturnLatentCredit(ventLatGain: number): number {
  return Math.round(ventLatGain * -0.5);
}

export function calcSaunaLoad(sauna: SaunaCalcState) {
  const totalInputBtu = Math.round(sauna.inputKw * 3412.14);
  const spaceSensibleBtu = Math.round(totalInputBtu * sauna.spaceFraction);
  return { totalInputBtu, spaceSensibleBtu };
}

export function calcAvCloset(av: AvClosetCalcState) {
  const deltaT = Math.max(1, av.maxEquipTempF - av.roomSetpointF);
  if (av.mode === "solve-load") {
    const heatBtu = Math.round(1.08 * av.assumedCfm * deltaT);
    return { deltaT, heatBtu, requiredCfm: av.assumedCfm };
  }
  const requiredCfm = Math.ceil(av.equipHeatBtu / (1.08 * deltaT));
  return { deltaT, heatBtu: av.equipHeatBtu, requiredCfm };
}

export function evaluateAshrae621Row(row: Ashrae621Row) {
  const oaReqCfm = Number(
    (row.occupancy * row.rpCfmPerPerson + row.areaSf * row.raCfmPerSf).toFixed(2),
  );
  const actualOaReqCfm = Number((oaReqCfm / Math.max(0.1, row.ez)).toFixed(2));
  const compliant = row.designVentCfm >= actualOaReqCfm;
  return { oaReqCfm, actualOaReqCfm, compliant };
}

export function evaluateUnits(
  units: UnitRecord[],
  rooms: RoomRecord[],
  conditions: ProjectConditions,
  catalog: ModelCatalogEntry[],
): EvaluatedUnit[] {
  const catalogByModel = new Map(catalog.map((m) => [m.model, m]));
  const roomsBySystem = new Map<string, RoomRecord[]>();
  for (const room of rooms) {
    const bucket = roomsBySystem.get(room.revitSystemTag) ?? [];
    bucket.push(room);
    roomsBySystem.set(room.revitSystemTag, bucket);
  }

  const childrenByParent = new Map<string, UnitRecord[]>();
  for (const unit of units) {
    if (unit.parentTag) {
      const list = childrenByParent.get(unit.parentTag) ?? [];
      list.push(unit);
      childrenByParent.set(unit.parentTag, list);
    }
  }

  // First compute effective child raw loads (incorporating room re-zoning + weird-load injections)
  const rawLoadByTag = new Map<
    string,
    { sens: number; net: number; heat: number; area: number; cfm: number }
  >();

  for (const unit of units) {
    const assignedRooms = roomsBySystem.get(unit.tag) ?? [];
    const hasChildUnits = (childrenByParent.get(unit.tag)?.length ?? 0) > 0;
    if (hasChildUnits) {
      continue;
    }

    // Incremental delta for rooms explicitly re-zoned in/out relative to RHVAC baseline
    const rezonedIn = assignedRooms.filter((r) => r.rhvacSystemTag !== unit.tag);
    const rezonedOut = rooms.filter(
      (r) => r.rhvacSystemTag === unit.tag && r.revitSystemTag !== unit.tag,
    );
    const deltaSens =
      rezonedIn.reduce((s, r) => s + r.sensGain, 0) -
      rezonedOut.reduce((s, r) => s + r.sensGain, 0);
    const deltaNet =
      rezonedIn.reduce((s, r) => s + r.netGain, 0) - rezonedOut.reduce((s, r) => s + r.netGain, 0);
    const deltaHeat =
      rezonedIn.reduce((s, r) => s + r.sensLoss, 0) -
      rezonedOut.reduce((s, r) => s + r.sensLoss, 0);
    const deltaArea =
      rezonedIn.reduce((s, r) => s + r.areaSf, 0) - rezonedOut.reduce((s, r) => s + r.areaSf, 0);
    const deltaCfm =
      rezonedIn.reduce((s, r) => s + r.rhvacCfm, 0) -
      rezonedOut.reduce((s, r) => s + r.rhvacCfm, 0);

    const injected = unit.miscSensInjectedBtu ?? 0;

    rawLoadByTag.set(unit.tag, {
      sens: Math.max(0, unit.rhvacSensLoad + deltaSens + injected),
      net: Math.max(0, unit.rhvacNetLoad + deltaNet + injected),
      heat: Math.max(0, unit.rhvacHeatLoad + deltaHeat),
      area: Math.max(0, unit.rhvacAreaSf + deltaArea),
      cfm: Math.max(0, unit.rhvacCfm + deltaCfm),
    });
  }

  // Second pass: rollup parent plants & outdoor units from children
  for (const unit of units) {
    const children = childrenByParent.get(unit.tag);
    if (!children || children.length === 0) continue;
    let sens = 0;
    let net = 0;
    let heat = 0;
    let area = 0;
    let cfm = 0;
    for (const child of children) {
      const childRaw = rawLoadByTag.get(child.tag);
      if (childRaw) {
        sens += childRaw.sens;
        net += childRaw.net;
        heat += childRaw.heat;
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

    if (useDsb && unit.dsb) {
      capSource = "dsb";
      sensCap = Math.round(unit.dsb.sensCap * qty);
      netCap = Math.round(unit.dsb.netCap * qty);
      heatCap = Math.round(unit.dsb.heatCap * qty);
    } else if (catalogEntry) {
      capSource = "catalog";
      sensCap = catalogEntry.sensCap !== null ? Math.round(catalogEntry.sensCap * qty) : null;
      netCap = catalogEntry.netCap !== null ? Math.round(catalogEntry.netCap * qty) : null;
      heatCap = catalogEntry.heatCap !== null ? Math.round(catalogEntry.heatCap * qty) : null;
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

    const sensRatio = sensCap && sensLoad > 0 ? sensCap / sensLoad : null;
    const netRatio = netCap && netLoad > 0 ? netCap / netLoad : null;
    const heatRatio = heatCap && heatLoad > 0 ? heatCap / heatLoad : null;

    const latSenConvBtu =
      sensRatio !== null && sensRatio < 1 && netCap !== null && sensCap !== null && netCap > sensCap
        ? Math.round((netCap - sensCap) / 2 + sensCap)
        : null;

    const partySensLoad =
      unit.people > 0 ? sensLoad + unit.people * constants.partySensPerPerson : null;
    const partyNetLoad =
      unit.people > 0 ? netLoad + unit.people * constants.partyNetPerPerson : null;
    const partySensRatio = partySensLoad && sensCap ? sensCap / partySensLoad : null;
    const partyNetRatio = partyNetLoad && netCap ? netCap / partyNetLoad : null;

    const heatDeficit = heatCap !== null && heatLoad > 0 ? heatLoad - heatCap : 0;
    const heatStripsKw =
      unit.kind !== "plant-boiler" &&
      unit.kind !== "plant-wwhp" &&
      unit.kind !== "wine" &&
      heatDeficit > constants.stripThresholdBtu
        ? Math.ceil(heatDeficit / constants.btuPerKw)
        : 0;

    // Airflow three-truth reconciliation
    const equipmentFanCfm =
      useDsb && unit.dsb ? unit.dsb.fanCfm : catalogEntry ? catalogEntry.ratedCfm * qty : null;
    const terminalSupplyCfm = assignedRooms.reduce((s, r) => s + r.terminalSupplyCfm, 0);
    const terminalReturnCfm = assignedRooms.reduce((s, r) => s + r.terminalReturnCfm, 0);
    const terminalExhaustCfm = assignedRooms.reduce((s, r) => s + r.terminalExhaustCfm, 0);
    const oaSupplyCfm = assignedRooms.reduce((s, r) => s + r.oaSupplyCfm, 0);

    const airflowDeltaManJVsEquip =
      equipmentFanCfm !== null && raw.cfm > 0 && !isParent ? raw.cfm - equipmentFanCfm : null;
    const airflowDeltaTerminalsVsManJ = assignedRooms.length > 0 ? terminalSupplyCfm - raw.cfm : 0;

    // Connected capacity ratio for multi-head VRF outdoor units
    let connectedCapRatio: number | null = null;
    if (unit.kind === "outdoor-vrf" && catalogEntry && catalogEntry.nominalBtu > 0) {
      const childNominalSum = children.reduce((sum, c) => {
        const cm = catalogByModel.get(c.model);
        return sum + (cm ? cm.nominalBtu * Math.max(1, c.qty) : 0);
      }, 0);
      if (childNominalSum > 0) {
        connectedCapRatio = Number((childNominalSum / (catalogEntry.nominalBtu * qty)).toFixed(2));
      } else if (unit.dsb?.connectedRatio) {
        connectedCapRatio = unit.dsb.connectedRatio;
      }
    }

    const overrideEntries = Object.values(ov).filter(Boolean);
    const overrideCount = overrideEntries.length;
    const staleOverrideCount = overrideEntries.filter((o) => o?.stale).length;

    const diagnostics: UnitDiagnostic[] = [];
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
        detail: `Model "${unit.model || "blank"}" is absent from both DSB export and project catalog.`,
      });
    }
    if (sensRatio !== null && sensRatio < constants.sensRatioMin) {
      diagnostics.push({
        code: "UNDER_SENS",
        severity: "alarm",
        label: `Sens ${sensRatio.toFixed(2)}×`,
        detail: `Sensible capacity (${sensCap?.toLocaleString()} Btu/h) is below ${constants.sensRatioMin}× load (${sensLoad.toLocaleString()} Btu/h).`,
      });
    }
    if (netRatio !== null && netRatio < constants.netRatioMin) {
      diagnostics.push({
        code: "UNDER_NET",
        severity: "alarm",
        label: `Net ${netRatio.toFixed(2)}×`,
        detail: `Net cooling capacity (${netCap?.toLocaleString()} Btu/h) is below ${constants.netRatioMin}× load (${netLoad.toLocaleString()} Btu/h).`,
      });
    }
    if (heatRatio !== null && heatRatio < constants.heatRatioMin) {
      diagnostics.push({
        code: "UNDER_HEAT",
        severity: "alarm",
        label: `Heat ${heatRatio.toFixed(2)}×`,
        detail: `Heating capacity (${heatCap?.toLocaleString()} Btu/h) is below ${constants.heatRatioMin}× load (${heatLoad.toLocaleString()} Btu/h)${heatStripsKw > 0 ? ` — needs ${heatStripsKw} kW aux strips` : ""}.`,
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
        detail: `Sensible ratio exceeds ${constants.oversizeWarnRatio.toFixed(2)}× — check part-load turndown or party load justification.`,
      });
    }
    if (airflowDeltaManJVsEquip !== null && Math.abs(airflowDeltaManJVsEquip) >= 5 && unit.dsb) {
      diagnostics.push({
        code: "UPDATE_MANJ_AIRFLOW",
        severity: "caution",
        label: "Update ManJ Airflows",
        detail: `RHVAC CFM (${raw.cfm}) ≠ DSB fan CFM (${equipmentFanCfm}) by ${airflowDeltaManJVsEquip > 0 ? "+" : ""}${airflowDeltaManJVsEquip} CFM.`,
      });
    }
    if (staleOverrideCount > 0) {
      diagnostics.push({
        code: "STALE_OVERRIDE",
        severity: "caution",
        label: `${staleOverrideCount} stale override`,
        detail:
          "RHVAC re-import changed the underlying load/condition under an active manual override.",
      });
    }
    if (assignedRooms.length > 0 && Math.abs(airflowDeltaTerminalsVsManJ) > 25) {
      diagnostics.push({
        code: "TERMINAL_IMBALANCE",
        severity: "caution",
        label: `Term ${airflowDeltaTerminalsVsManJ > 0 ? "+" : ""}${airflowDeltaTerminalsVsManJ} CFM`,
        detail: `Revit placed supply terminals (${terminalSupplyCfm} CFM) differ from RHVAC design (${raw.cfm} CFM).`,
      });
    }
    const driftedRooms = assignedRooms.filter((r) => r.revitSystemTag !== r.rhvacSystemTag);
    if (driftedRooms.length > 0) {
      diagnostics.push({
        code: "ZONE_DRIFT",
        severity: "caution",
        label: `${driftedRooms.length} zone drift`,
        detail: `Room membership differs between Revit HVAC Zone and RHVAC for: ${driftedRooms.map((r) => r.revitName).join(", ")}.`,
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

function parseNum(raw?: string): number | null {
  if (!raw) return null;
  const cleaned = raw.replaceAll(",", "").trim();
  if (!cleaned || cleaned === "-" || cleaned === "None") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Pure RHVAC Load Preview clipboard parser (tab-separated or multi-space delimited).
 * Replaces columns AC-AM in HVAC.xlsx.
 */
export function parseRhvacPreview(text: string): ParsedRhvacRow[] {
  const lines = text.split(/\r?\n/);
  const rows: ParsedRhvacRow[] = [];
  let activeSystemTag: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Split on tabs if present, otherwise 2+ spaces
    const cols = trimmed.includes("\t")
      ? trimmed.split("\t").map((c) => c.trim())
      : trimmed.split(/\s{2,}/).map((c) => c.trim());

    const label = cols[0] ?? "";
    if (
      !label ||
      label.toLowerCase() === "scope" ||
      label.toLowerCase().startsWith("paste your") ||
      label.toLowerCase().startsWith("(sf)")
    ) {
      continue;
    }

    // Standard RHVAC 12-column layout:
    // 0:Scope 1:NetTon 2:RecTon 3:sf/Ton 4:Area 5:SenGain 6:LatGain 7:NetGain 8:SenLoss 9:HtgCFM 10:ClgCFM 11:ActCFM
    // Also support compact 7-column layout:
    // 0:Scope 1:Area 2:SenGain 3:LatGain 4:NetGain 5:SenLoss 6:ActCFM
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

export function buildRhvacDiff(
  parsed: ParsedRhvacRow[],
  evaluated: EvaluatedUnit[],
  rooms: RoomRecord[],
): RhvacDiffItem[] {
  const diffs: RhvacDiffItem[] = [];
  const evalByTag = new Map(evaluated.map((e) => [e.unit.tag, e]));
  const parsedSystemsByTag = new Map<string, ParsedRhvacRow>();

  for (const row of parsed) {
    if (row.kind === "system") {
      for (const tag of row.extractedTags) {
        parsedSystemsByTag.set(tag, row);
      }
    }
  }

  // 1. Compare parsed RHVAC systems against existing Revit/project units
  for (const [tag, pRow] of parsedSystemsByTag) {
    const existing = evalByTag.get(tag);
    if (!existing || !existing.unit.inRevit) {
      diffs.push({
        id: `missing-revit-${tag}`,
        kind: "missing-in-revit",
        severity: "alarm",
        subject: tag,
        field: "Revit Mark",
        before: "missing in Revit",
        after: pRow.label,
        detail: `RHVAC defines "${pRow.label}" (${pRow.netGain?.toLocaleString() ?? "—"} Btu/h net), but no Mechanical Equipment Mark "${tag}" exists in Revit.`,
      });
      continue;
    }

    const u = existing.unit;
    if (pRow.sensGain !== null && Math.abs(pRow.sensGain - u.rhvacSensLoad) > 10) {
      const hasOverride = Boolean(u.overrides.sensLoad || u.overrides.netLoad);
      diffs.push({
        id: `load-sens-${tag}`,
        kind: hasOverride ? "stale-override" : "load-changed",
        severity: hasOverride ? "caution" : "caution",
        subject: tag,
        field: "Sensible Gain",
        before: `${u.rhvacSensLoad.toLocaleString()} Btu/h`,
        after: `${pRow.sensGain.toLocaleString()} Btu/h`,
        detail: hasOverride
          ? `RHVAC sensible load shifted (${u.rhvacSensLoad.toLocaleString()} → ${pRow.sensGain.toLocaleString()}) beneath an active override.`
          : `RHVAC re-import shifted sensible cooling gain by ${pRow.sensGain > u.rhvacSensLoad ? "+" : ""}${(pRow.sensGain - u.rhvacSensLoad).toLocaleString()} Btu/h.`,
        resolvableAction: {
          label: "Apply RHVAC Load",
          kind: "apply-rhvac-loads",
          targetTag: tag,
          numericValue: pRow.sensGain,
        },
      });
    }

    if (
      pRow.actCfm !== null &&
      existing.equipmentFanCfm !== null &&
      Math.abs(pRow.actCfm - existing.equipmentFanCfm) >= 5 &&
      u.dsb
    ) {
      diffs.push({
        id: `cfm-drift-${tag}`,
        kind: "cfm-drift",
        severity: "caution",
        subject: tag,
        field: "Update ManJ Airflows",
        before: `RHVAC ${pRow.actCfm} CFM`,
        after: `DSB ${existing.equipmentFanCfm} CFM`,
        detail: `RHVAC system airflow (${pRow.actCfm} CFM) differs from DSB fan curve (${existing.equipmentFanCfm} CFM).`,
        resolvableAction: {
          label: `Sync to ${existing.equipmentFanCfm} CFM`,
          kind: "sync-manj-cfm",
          targetTag: tag,
          numericValue: existing.equipmentFanCfm,
        },
      });
    }
  }

  // 2. Units in Revit missing from RHVAC
  for (const ev of evaluated) {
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
        field: "RHVAC System",
        before: ev.unit.revitMark,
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
          field: `Override · ${field}`,
          before: `${ov.value}`,
          after: "needs review",
          detail:
            ov.staleDetail ?? `Override "${ov.reason}" may be stale after latest RHVAC import.`,
          resolvableAction: {
            label: "Mark Verified",
            kind: "verify-override",
            targetTag: ev.unit.tag,
            overrideField: field,
          },
        });
      }
    }
  }

  // 3. Room-to-system zoning drift
  for (const room of rooms) {
    if (room.revitSystemTag !== room.rhvacSystemTag) {
      diffs.push({
        id: `zone-drift-${room.id}`,
        kind: "zone-drift",
        severity: "caution",
        subject: `${room.revitNumber} ${room.revitName}`,
        field: "Zone Binding",
        before: `RHVAC: ${room.rhvacSystemTag}`,
        after: `Revit: ${room.revitSystemTag}`,
        detail: `Revit Space belongs to ${room.revitSystemTag} while RHVAC Load Preview places "${room.rhvacRoomName}" under ${room.rhvacSystemTag}.`,
        resolvableAction: {
          label: `Adopt Revit (${room.revitSystemTag})`,
          kind: "adopt-revit-zone",
          targetTag: room.revitSystemTag,
          roomId: room.id,
        },
      });
    }
  }

  return diffs;
}

export function buildRevitSyncPlan(
  evaluated: EvaluatedUnit[],
  rooms: RoomRecord[],
  scopes: ScopeRecord[],
  conditions: ProjectConditions,
): RevitParamWriteRow[] {
  const rows: RevitParamWriteRow[] = [];

  for (const ev of evaluated.slice(0, 14)) {
    const baseSensStr = `${ev.unit.rhvacSensLoad.toLocaleString()}`;
    const newSensStr = `${ev.sensLoad.toLocaleString()}`;
    rows.push({
      id: `eq-${ev.unit.tag}-model`,
      targetCategory: "Mechanical Equipment",
      elementTag: ev.unit.tag,
      revitElementId: ev.unit.revitElementId,
      parameterName: "PE_SelectedModel",
      currentValue: ev.unit.model,
      stagedValue: ev.unit.model,
      unit: "",
      changed: false,
      selected: true,
    });
    rows.push({
      id: `eq-${ev.unit.tag}-sens`,
      targetCategory: "Mechanical Equipment",
      elementTag: ev.unit.tag,
      revitElementId: ev.unit.revitElementId,
      parameterName: "PE_SensibleRatio",
      currentValue:
        baseSensStr !== newSensStr ? "stale" : ev.sensRatio ? `${ev.sensRatio.toFixed(2)}` : "—",
      stagedValue: ev.sensRatio ? `${ev.sensRatio.toFixed(2)}` : "—",
      unit: "×",
      changed: true,
      selected: true,
    });
    if (ev.heatStripsKw > 0) {
      rows.push({
        id: `eq-${ev.unit.tag}-strips`,
        targetCategory: "Mechanical Equipment",
        elementTag: ev.unit.tag,
        revitElementId: ev.unit.revitElementId,
        parameterName: "PE_HeatStripsKw",
        currentValue: "0",
        stagedValue: `${ev.heatStripsKw}`,
        unit: "kW",
        changed: true,
        selected: true,
      });
    }
  }

  for (const room of rooms.slice(0, 10)) {
    rows.push({
      id: `sp-${room.id}-cool`,
      targetCategory: "MEP Space",
      elementTag: `${room.revitNumber} ${room.revitName}`,
      revitElementId: room.revitSpaceId,
      parameterName: "Design Cooling Load",
      currentValue: `${Math.round(room.netGain * 0.94).toLocaleString()}`,
      stagedValue: `${room.netGain.toLocaleString()}`,
      unit: "Btu/h",
      changed: true,
      selected: true,
    });
    rows.push({
      id: `sp-${room.id}-cfm`,
      targetCategory: "MEP Space",
      elementTag: `${room.revitNumber} ${room.revitName}`,
      revitElementId: room.revitSpaceId,
      parameterName: "Design Supply Airflow",
      currentValue: `${room.terminalSupplyCfm}`,
      stagedValue: `${room.rhvacCfm}`,
      unit: "CFM",
      changed: room.terminalSupplyCfm !== room.rhvacCfm,
      selected: true,
    });
  }

  for (const scope of scopes) {
    const cfm50 = calcBlowerDoorCfm50(scope.volumeCf, scope.ach50);
    rows.push({
      id: `bod-${scope.id}`,
      targetCategory: "BoD Scope",
      elementTag: scope.name,
      revitElementId: `BOD-${scope.id.toUpperCase()}`,
      parameterName: "PE_BoD_Summary",
      currentValue: `${conditions.station} · ${conditions.climateZone}`,
      stagedValue: `${conditions.coolOdtDb}°F / ${conditions.heatOdtDb}°F · ${cfm50.toLocaleString()} CFM50`,
      unit: "",
      changed: true,
      selected: true,
    });
  }

  return rows;
}

export function formatBtu(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

export function formatRatio(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return `${value.toFixed(2)}×`;
}
