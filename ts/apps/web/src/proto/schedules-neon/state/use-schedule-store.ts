import { useCallback, useMemo, useRef, useState } from "react";
import type { GridCellEdit, GridRefusal } from "@pe/ui/grid";
import type { Outcome } from "@pe/ui/write";
import {
  ALL_SCHEDULES,
  BATCH_ALL_MECH_ENTRIES,
  FRAGMENT_BY_ID,
  SCHEDULE_BY_ID,
  formatCombinedValue,
} from "../fixtures/schedules-data";
import type {
  BatchApplyReceipt,
  CellActor,
  ScheduleColumnDef,
  ScheduleDataset,
  ScheduleRowModel,
  ScheduleSpecDoc,
  SpecSyncStatus,
} from "../fixtures/types";

export interface CellOverlay {
  readonly value?: string;
  readonly stagedBy?: CellActor;
  readonly driftValue?: string;
  readonly driftReason?: string;
  readonly peaReason?: string;
  readonly pdfRefId?: string;
  readonly constituentValues?: Readonly<Record<string, string>>;
}

export interface StagedChangeSummary {
  readonly key: string;
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly rowId: string;
  readonly rowTag: string;
  readonly columnKey: string;
  readonly columnLabel: string;
  readonly paramName: string;
  readonly binding: ScheduleColumnDef["binding"];
  readonly from: string;
  readonly to: string;
  readonly unit?: string;
  readonly actor: CellActor;
  readonly affectedRowTags: readonly string[];
  readonly affectedElements: number;
  readonly hasDrift: boolean;
  readonly driftValue?: string;
  readonly pdfRefId?: string;
  readonly peaReason?: string;
  readonly crossSchedules: readonly string[];
}

interface WorkSnapshot {
  readonly label: string;
  readonly overlays: Readonly<Record<string, CellOverlay>>;
  readonly committedBase: Readonly<Record<string, string>>;
  readonly committedConstituents: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export const cellKeyOf = (scheduleId: string, rowId: string, columnKey: string) =>
  `${scheduleId}::${rowId}/${columnKey}`;

function seedOverlays(): Readonly<Record<string, CellOverlay>> {
  const out: Record<string, CellOverlay> = {};
  for (const ds of ALL_SCHEDULES) {
    for (const [rk, ov] of Object.entries(ds.seededOverlays)) {
      out[`${ds.id}::${rk}`] = ov;
    }
  }
  return out;
}

function seedSpecJson(): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const ds of ALL_SCHEDULES) {
    out[ds.id] = JSON.stringify(ds.spec, null, 2);
  }
  return out;
}

function seedRevitStatus(): Readonly<Record<string, { inRevit: boolean; status: SpecSyncStatus }>> {
  const out: Record<string, { inRevit: boolean; status: SpecSyncStatus }> = {};
  for (const ds of ALL_SCHEDULES) {
    out[ds.id] = { inRevit: ds.inRevit, status: ds.specStatus };
  }
  return out;
}

function validateValue(col: ScheduleColumnDef, value: string): string | null {
  if (col.binding === "system" || col.binding === "calculated") {
    return col.readOnlyReason ?? "Read-only Revit parameter";
  }
  if (col.binding === "combined") {
    return col.readOnlyReason ?? "Edit constituent dimensions for this combined parameter";
  }
  if (col.kind === "number" && value !== "" && value !== "<varies>") {
    const n = Number(value);
    if (Number.isNaN(n)) return `${col.label} requires a number`;
    if (col.range && (n < col.range.min || n > col.range.max)) {
      return `${col.label} ${value}${col.unit ? ` ${col.unit}` : ""} outside ${col.range.min}–${col.range.max}`;
    }
  }
  return null;
}

export function useScheduleStore() {
  const [activeScheduleId, setActiveScheduleId] = useState<string>("fan");
  const [overlays, setOverlays] = useState<Readonly<Record<string, CellOverlay>>>(seedOverlays);
  const [committedBase, setCommittedBase] = useState<Readonly<Record<string, string>>>({});
  const [committedConstituents, setCommittedConstituents] = useState<
    Readonly<Record<string, Readonly<Record<string, string>>>>
  >({});
  const [past, setPast] = useState<readonly WorkSnapshot[]>([]);
  const [future, setFuture] = useState<readonly WorkSnapshot[]>([]);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [lastOutcome, setLastOutcome] = useState<Outcome>({
    kind: "ok",
    text: "Fixture Work loaded · 4 Pea proposals, 2 Revit drift marks",
  });
  const [specJsonBySchedule, setSpecJsonBySchedule] =
    useState<Readonly<Record<string, string>>>(seedSpecJson);
  const [revitStatusBySchedule, setRevitStatusBySchedule] = useState(seedRevitStatus);
  const [batchReceipts, setBatchReceipts] = useState<readonly BatchApplyReceipt[]>([]);
  const refusalCounter = useRef(0);

  const schedules = useMemo<readonly ScheduleDataset[]>(() => {
    return ALL_SCHEDULES.map((ds) => {
      const live = revitStatusBySchedule[ds.id];
      if (!live) return ds;
      return { ...ds, inRevit: live.inRevit, specStatus: live.status };
    });
  }, [revitStatusBySchedule]);

  const activeSchedule = useMemo(
    () => schedules.find((s) => s.id === activeScheduleId) ?? schedules[0]!,
    [schedules, activeScheduleId],
  );

  const pushSnapshot = useCallback(
    (label: string) => {
      setPast((prev) => [
        ...prev.slice(-39),
        { label, overlays, committedBase, committedConstituents },
      ]);
      setFuture([]);
    },
    [overlays, committedBase, committedConstituents],
  );

  const getBaseValue = useCallback(
    (scheduleId: string, row: ScheduleRowModel, col: ScheduleColumnDef): string => {
      const k = cellKeyOf(scheduleId, row.id, col.key);
      if (k in committedBase) return committedBase[k]!;
      if (col.binding === "combined") {
        const cKey = `${scheduleId}::${row.id}`;
        const parts = committedConstituents[cKey] ?? row.constituentValues;
        return formatCombinedValue(col, parts, row.values[col.key] ?? "");
      }
      return row.values[col.key] ?? "";
    },
    [committedBase, committedConstituents],
  );

  const getConstituents = useCallback(
    (
      scheduleId: string,
      row: ScheduleRowModel,
      colKey?: string,
    ): Readonly<Record<string, string>> => {
      const cKey = `${scheduleId}::${row.id}`;
      const base = { ...row.constituentValues, ...committedConstituents[cKey] };
      if (colKey) {
        const ov = overlays[cellKeyOf(scheduleId, row.id, colKey)];
        if (ov?.constituentValues) return { ...base, ...ov.constituentValues };
      }
      // Also merge any staged combined overlays on this row
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      if (ds) {
        for (const col of ds.columns) {
          if (col.binding === "combined") {
            const ov = overlays[cellKeyOf(scheduleId, row.id, col.key)];
            if (ov?.constituentValues) Object.assign(base, ov.constituentValues);
          }
        }
      }
      return base;
    },
    [committedConstituents, overlays],
  );

  const getOverlay = useCallback(
    (scheduleId: string, rowId: string, colKey: string): CellOverlay | undefined =>
      overlays[cellKeyOf(scheduleId, rowId, colKey)],
    [overlays],
  );

  const getDisplayValue = useCallback(
    (scheduleId: string, row: ScheduleRowModel, col: ScheduleColumnDef): string => {
      const ov = overlays[cellKeyOf(scheduleId, row.id, col.key)];
      if (ov?.value !== undefined) return ov.value;
      return getBaseValue(scheduleId, row, col);
    },
    [overlays, getBaseValue],
  );

  const getSiblingRows = useCallback((ds: ScheduleDataset, row: ScheduleRowModel) => {
    return ds.rows.filter((r) => r.typeKey === row.typeKey);
  }, []);

  /** Commit inline edits or TSV paste into Shared Work (with Type blast-radius propagation). */
  const stageEdits = useCallback(
    (scheduleId: string, edits: readonly GridCellEdit[], actor: CellActor = "human") => {
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      if (!ds || edits.length === 0) return;
      const colByKey = new Map(ds.columns.map((c) => [c.key, c]));
      const rowById = new Map(ds.rows.map((r) => [r.id, r]));

      let firstRefusal: GridRefusal | null = null;
      const valid: { row: ScheduleRowModel; col: ScheduleColumnDef; value: string }[] = [];

      for (const e of edits) {
        const row = rowById.get(e.rowId);
        const col = colByKey.get(e.columnKey);
        if (!row || !col) continue;
        const err = validateValue(col, e.value);
        if (err) {
          if (!firstRefusal) {
            firstRefusal = {
              id: ++refusalCounter.current,
              rowId: e.rowId,
              columnKey: e.columnKey,
              text: e.value,
              reason: err,
            };
          }
          continue;
        }
        valid.push({ row, col, value: e.value });
      }

      if (firstRefusal) {
        setRefusal(firstRefusal);
        setLastOutcome({ kind: "refused", text: firstRefusal.reason });
      } else {
        setRefusal(null);
      }

      if (valid.length === 0) return;

      const labelParts: string[] = [];
      pushSnapshot(
        valid.length === 1
          ? `${valid[0]!.row.tag} ${valid[0]!.col.label} → ${valid[0]!.value}`
          : `Staged ${valid.length} cell edits in ${ds.shortName}`,
      );

      setOverlays((prev) => {
        const next: Record<string, CellOverlay> = { ...prev };
        for (const { row, col, value } of valid) {
          const targets =
            col.binding === "type" ? ds.rows.filter((r) => r.typeKey === row.typeKey) : [row];
          if (col.binding === "type" && targets.length > 1) {
            labelParts.push(`${col.label} (${targets.length} rows of ${row.typeName})`);
          }
          for (const target of targets) {
            const k = cellKeyOf(scheduleId, target.id, col.key);
            const base = getBaseValue(scheduleId, target, col);
            const existing = next[k];
            if (value === base && !existing?.driftValue) {
              delete next[k];
            } else {
              next[k] = {
                ...existing,
                value,
                stagedBy: actor,
                peaReason: actor === "pea" ? existing?.peaReason : undefined,
                pdfRefId: actor === "pea" ? existing?.pdfRefId : undefined,
              };
            }
          }
        }
        return next;
      });

      if (!firstRefusal) {
        setLastOutcome({
          kind: "ok",
          by: actor,
          text:
            labelParts.length > 0
              ? `Staged ${valid.length} edit(s) · Type blast: ${labelParts[0]}`
              : `Staged ${valid.length} cell edit(s) in Work`,
        });
      }
    },
    [getBaseValue, pushSnapshot],
  );

  /** Stage constituent edits for a Combined Parameter (e.g. Opening = OpenLength × OpenWidth). */
  const stageCombinedEdit = useCallback(
    (
      scheduleId: string,
      rowId: string,
      colKey: string,
      constituents: Readonly<Record<string, string>>,
    ) => {
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      const row = ds?.rows.find((r) => r.id === rowId);
      const col = ds?.columns.find((c) => c.key === colKey);
      if (!ds || !row || !col || !col.combinedParts) return;

      for (const part of col.combinedParts) {
        const raw = constituents[part.paramName] ?? "";
        const n = Number(raw);
        if (!raw || Number.isNaN(n)) {
          setLastOutcome({ kind: "refused", text: `${part.label} requires a numeric inch value` });
          return;
        }
        if (part.range && (n < part.range.min || n > part.range.max)) {
          setLastOutcome({
            kind: "refused",
            text: `${part.label} ${raw}" outside ${part.range.min}–${part.range.max}"`,
          });
          return;
        }
      }

      const formatted = formatCombinedValue(col, constituents, row.values[colKey] ?? "");
      pushSnapshot(`${row.tag} ${col.label} → ${formatted}`);

      setOverlays((prev) => {
        const next = { ...prev };
        const siblings = ds.rows.filter((r) => r.typeKey === row.typeKey);
        for (const sib of siblings) {
          const k = cellKeyOf(scheduleId, sib.id, colKey);
          next[k] = {
            ...next[k],
            value: formatted,
            stagedBy: "human",
            constituentValues: { ...next[k]?.constituentValues, ...constituents },
          };
          // Keep hidden formatting columns in sync too
          for (const part of col.combinedParts ?? []) {
            if (part.hiddenColumnKey && constituents[part.paramName] !== undefined) {
              const hk = cellKeyOf(scheduleId, sib.id, part.hiddenColumnKey);
              next[hk] = { ...next[hk], value: constituents[part.paramName], stagedBy: "human" };
            }
          }
          // Recalculate Min. Free Area when Opening changes on GRD
          if (colKey === "opening") {
            const l = Number(constituents["PE_M_Grd_OpenLength"]);
            const w = Number(constituents["PE_M_Grd_OpenWidth"]);
            if (!Number.isNaN(l) && !Number.isNaN(w)) {
              const area = ((0.72 * l * w) / 144).toFixed(2);
              const ak = cellKeyOf(scheduleId, sib.id, "minFreeArea");
              next[ak] = { ...next[ak], value: area, stagedBy: "human" };
            }
          }
        }
        return next;
      });

      setLastOutcome({
        kind: "ok",
        text: `Staged ${row.tag} ${col.label} → ${formatted} (${row.elementCount} element${row.elementCount === 1 ? "" : "s"})`,
      });
    },
    [pushSnapshot],
  );

  /** Revert a single staged cell (and its Type siblings if Type-bound). */
  const revertCell = useCallback(
    (scheduleId: string, rowId: string, colKey: string) => {
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      const row = ds?.rows.find((r) => r.id === rowId);
      const col = ds?.columns.find((c) => c.key === colKey);
      if (!ds || !row || !col) return;
      pushSnapshot(`Revert ${row.tag} ${col.label}`);
      setOverlays((prev) => {
        const next = { ...prev };
        const targets =
          col.binding === "type" || col.binding === "combined"
            ? ds.rows.filter((r) => r.typeKey === row.typeKey)
            : [row];
        for (const t of targets) {
          const k = cellKeyOf(scheduleId, t.id, colKey);
          const ov = next[k];
          if (!ov) continue;
          if (ov.driftValue) {
            next[k] = { driftValue: ov.driftValue, driftReason: ov.driftReason };
          } else {
            delete next[k];
          }
        }
        return next;
      });
      setLastOutcome({ kind: "ok", text: `Reverted ${row.tag} · ${col.label}` });
    },
    [pushSnapshot],
  );

  /** Accept a Pea proposal into human-approved staged state (or commit directly when reviewing). */
  const acceptPeaCell = useCallback(
    (scheduleId: string, rowId: string, colKey: string) => {
      const k = cellKeyOf(scheduleId, rowId, colKey);
      const ov = overlays[k];
      if (!ov || ov.stagedBy !== "pea" || ov.value === undefined) return;
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      const row = ds?.rows.find((r) => r.id === rowId);
      const col = ds?.columns.find((c) => c.key === colKey);
      if (!ds || !row || !col) return;
      pushSnapshot(`Accept Pea: ${row.tag} ${col.label} → ${ov.value}`);
      setOverlays((prev) => {
        const next = { ...prev };
        const targets =
          col.binding === "type" ? ds.rows.filter((r) => r.typeKey === row.typeKey) : [row];
        for (const t of targets) {
          const tk = cellKeyOf(scheduleId, t.id, colKey);
          next[tk] = { ...next[tk], value: ov.value, stagedBy: "human", driftValue: undefined };
        }
        return next;
      });
      setLastOutcome({
        kind: "ok",
        text: `Accepted Pea proposal: ${row.tag} ${col.label} → ${ov.value}`,
      });
    },
    [overlays, pushSnapshot],
  );

  const acceptAllPea = useCallback(
    (scheduleId: string) => {
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      if (!ds) return;
      const entries = Object.entries(overlays).filter(
        ([k, ov]) => k.startsWith(`${scheduleId}::`) && ov.stagedBy === "pea",
      );
      if (entries.length === 0) return;
      pushSnapshot(`Accept ${entries.length} Pea proposals in ${ds.shortName}`);
      setOverlays((prev) => {
        const next = { ...prev };
        for (const [k, ov] of entries) {
          next[k] = { ...ov, stagedBy: "human", driftValue: undefined };
        }
        return next;
      });
      setLastOutcome({
        kind: "ok",
        text: `Accepted ${entries.length} Pea proposal(s) into staged Work`,
      });
    },
    [overlays, pushSnapshot],
  );

  /** Resolve Revit model drift: adopt Revit's live value or overwrite Revit with staged value. */
  const resolveDrift = useCallback(
    (scheduleId: string, rowId: string, colKey: string, choice: "adopt-revit" | "keep-staged") => {
      const k = cellKeyOf(scheduleId, rowId, colKey);
      const ov = overlays[k];
      if (!ov?.driftValue) return;
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      const row = ds?.rows.find((r) => r.id === rowId);
      const col = ds?.columns.find((c) => c.key === colKey);
      if (!ds || !row || !col) return;

      pushSnapshot(
        choice === "adopt-revit"
          ? `Adopt Revit value ${ov.driftValue} on ${row.tag} ${col.label}`
          : `Keep staged value on ${row.tag} ${col.label}`,
      );

      if (choice === "adopt-revit") {
        setCommittedBase((prev) => ({ ...prev, [k]: ov.driftValue! }));
        setOverlays((prev) => {
          const next = { ...prev };
          delete next[k];
          return next;
        });
        setLastOutcome({
          kind: "ok",
          text: `Adopted Revit value (${ov.driftValue}) on ${row.tag}`,
        });
      } else {
        setOverlays((prev) => ({
          ...prev,
          [k]: {
            ...ov,
            value: ov.value ?? getBaseValue(scheduleId, row, col),
            stagedBy: ov.stagedBy ?? "human",
            driftValue: undefined,
            driftReason: undefined,
          },
        }));
        setLastOutcome({
          kind: "ok",
          text: `Cleared drift · staged edit will overwrite Revit on commit`,
        });
      }
    },
    [overlays, getBaseValue, pushSnapshot],
  );

  /** Commit all staged edits for a schedule (or all schedules) into Revit fixture base. */
  const commitToRevit = useCallback(
    (scheduleId?: string): Outcome => {
      const prefix = scheduleId ? `${scheduleId}::` : "";
      const toCommit = Object.entries(overlays).filter(
        ([k, ov]) => k.startsWith(prefix) && ov.stagedBy !== undefined && ov.value !== undefined,
      );
      if (toCommit.length === 0) {
        const res: Outcome = { kind: "refused", text: "Nothing staged to write to Revit" };
        setLastOutcome(res);
        return res;
      }
      const blockedByDrift = toCommit.filter(([, ov]) => Boolean(ov.driftValue));
      if (blockedByDrift.length > 0) {
        const res: Outcome = {
          kind: "refused",
          text: `Resolve ${blockedByDrift.length} drifted cell(s) before committing`,
        };
        setLastOutcome(res);
        return res;
      }

      pushSnapshot(`Commit ${toCommit.length} cell(s) to Revit`);

      setCommittedBase((prev) => {
        const next = { ...prev };
        for (const [k, ov] of toCommit) {
          next[k] = ov.value!;
        }
        return next;
      });
      setCommittedConstituents((prev) => {
        const next = { ...prev };
        for (const [k, ov] of toCommit) {
          if (ov.constituentValues) {
            const [sId, rest] = k.split("::");
            const rId = rest?.split("/")[0];
            if (sId && rId) {
              const cKey = `${sId}::${rId}`;
              next[cKey] = { ...next[cKey], ...ov.constituentValues };
            }
          }
        }
        return next;
      });
      setOverlays((prev) => {
        const next = { ...prev };
        for (const [k] of toCommit) delete next[k];
        return next;
      });

      const res: Outcome = {
        kind: "ok",
        text: `Committed ${toCommit.length} cell(s) to Revit (transaction PE-SCHED-${104 + past.length})`,
      };
      setLastOutcome(res);
      return res;
    },
    [overlays, past.length, pushSnapshot],
  );

  const undo = useCallback(() => {
    const last = past[past.length - 1];
    if (!last) return;
    setFuture((f) => [
      { label: last.label, overlays, committedBase, committedConstituents },
      ...f.slice(0, 39),
    ]);
    setPast((p) => p.slice(0, -1));
    setOverlays(last.overlays);
    setCommittedBase(last.committedBase);
    setCommittedConstituents(last.committedConstituents);
    setLastOutcome({ kind: "ok", text: `Undid: ${last.label}` });
  }, [past, overlays, committedBase, committedConstituents]);

  const redo = useCallback(() => {
    const nextSnap = future[0];
    if (!nextSnap) return;
    setPast((p) => [
      ...p.slice(-39),
      { label: nextSnap.label, overlays, committedBase, committedConstituents },
    ]);
    setFuture((f) => f.slice(1));
    setOverlays(nextSnap.overlays);
    setCommittedBase(nextSnap.committedBase);
    setCommittedConstituents(nextSnap.committedConstituents);
    setLastOutcome({ kind: "ok", text: `Redid: ${nextSnap.label}` });
  }, [future, overlays, committedBase, committedConstituents]);

  /** Trigger a simulated live Pea submittal proposal or Revit model drift for demoing. */
  const simulatePeaProposal = useCallback(
    (scheduleId: string) => {
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      if (!ds || ds.rows.length === 0) return;
      const targetRow = ds.rows[Math.min(2, ds.rows.length - 1)]!;
      const numericCol =
        ds.columns.find((c) => c.kind === "number" && c.binding === "instance") ??
        ds.columns.find((c) => c.binding === "type");
      if (!numericCol) return;
      const cur = Number(getDisplayValue(scheduleId, targetRow, numericCol));
      const proposed = Number.isNaN(cur) ? "Updated per submittal" : String(Math.round(cur * 1.08));
      pushSnapshot(`Pea proposes ${targetRow.tag} ${numericCol.label} → ${proposed}`);
      setOverlays((prev) => ({
        ...prev,
        [cellKeyOf(scheduleId, targetRow.id, numericCol.key)]: {
          value: proposed,
          stagedBy: "pea",
          peaReason: "Pea parsed revised equipment selection table (Rev 3)",
        },
      }));
      setLastOutcome({
        kind: "ok",
        by: "pea",
        text: `Proposed ${targetRow.tag} ${numericCol.label} → ${proposed}`,
      });
    },
    [getDisplayValue, pushSnapshot],
  );

  const simulateRevitDrift = useCallback(
    (scheduleId: string) => {
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      if (!ds || ds.rows.length === 0) return;
      const targetRow = ds.rows[0]!;
      const numericCol =
        ds.columns.find((c) => c.kind === "number" && c.binding === "instance") ??
        ds.columns.find((c) => c.binding === "type");
      if (!numericCol) return;
      const cur = Number(getDisplayValue(scheduleId, targetRow, numericCol));
      const drifted = Number.isNaN(cur) ? "Revit-Edited" : String(Math.round(cur * 0.94));
      pushSnapshot(`Revit drift on ${targetRow.tag} ${numericCol.label}`);
      setOverlays((prev) => {
        const k = cellKeyOf(scheduleId, targetRow.id, numericCol.key);
        return {
          ...prev,
          [k]: {
            ...prev[k],
            driftValue: drifted,
            driftReason: `Revit model updated to ${drifted} outside Pe.Tools`,
          },
        };
      });
      setLastOutcome({
        kind: "advisory",
        text: `Revit drifted ${targetRow.tag} ${numericCol.label} → ${drifted}`,
      });
    },
    [getDisplayValue, pushSnapshot],
  );

  /** Update portable spec JSON text and/or reorder $include fragments. */
  const setSpecJson = useCallback((scheduleId: string, text: string) => {
    setSpecJsonBySchedule((prev) => ({ ...prev, [scheduleId]: text }));
  }, []);

  const reorderSpecFragments = useCallback(
    (scheduleId: string, orderedFragmentIds: readonly string[]) => {
      const raw = specJsonBySchedule[scheduleId];
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as ScheduleSpecDoc;
        const nonIncludes = parsed.Fields.filter((f) => !f.$include);
        const includeItems = orderedFragmentIds.map((id) => ({
          $include:
            FRAGMENT_BY_ID.get(id)?.includeRef ??
            `@local/CmdScheduleManager/schedules/_fields/${id}`,
        }));
        const nextDoc: ScheduleSpecDoc = {
          ...parsed,
          Fields: [...includeItems, ...nonIncludes],
        };
        setSpecJsonBySchedule((prev) => ({
          ...prev,
          [scheduleId]: JSON.stringify(nextDoc, null, 2),
        }));
        setLastOutcome({ kind: "ok", text: `Reordered $include fragments in ${parsed.Name}` });
      } catch {
        setLastOutcome({
          kind: "refused",
          text: "Fix JSON syntax errors before reordering fragments",
        });
      }
    },
    [specJsonBySchedule],
  );

  const captureFromRevit = useCallback((scheduleId: string) => {
    const ds = SCHEDULE_BY_ID.get(scheduleId);
    if (!ds) return;
    setSpecJsonBySchedule((prev) => ({
      ...prev,
      [scheduleId]: JSON.stringify(ds.spec, null, 2),
    }));
    setLastOutcome({
      kind: "ok",
      text: `Captured live structure of ${ds.name} into portable JSON spec`,
    });
  }, []);

  const reconcileScheduleSpec = useCallback((scheduleId: string) => {
    const ds = SCHEDULE_BY_ID.get(scheduleId);
    if (!ds) return;
    setRevitStatusBySchedule((prev) => ({
      ...prev,
      [scheduleId]: { inRevit: true, status: "aligned" },
    }));
    setLastOutcome({
      kind: "ok",
      text: ds.inRevit
        ? `Reconciled ${ds.name} against firm spec (template & fields aligned)`
        : `Created ${ds.name} in Revit from portable spec`,
    });
  }, []);

  const runBatchApply = useCallback((selectedPaths: readonly string[]) => {
    const selectedSet = new Set(selectedPaths);
    const receipts: BatchApplyReceipt[] = [];
    const statusUpdates: Record<string, { inRevit: boolean; status: SpecSyncStatus }> = {};

    for (const entry of BATCH_ALL_MECH_ENTRIES) {
      if (!selectedSet.has(entry.filePath)) continue;
      if (entry.missingParams.length > 0) {
        receipts.push({
          filePath: entry.filePath,
          name: entry.name,
          action: "skipped",
          fieldsApplied: 0,
          fieldsSkipped: entry.missingParams,
          warnings: [`Missing shared parameter(s): ${entry.missingParams.join(", ")}`],
          durationMs: 42,
        });
        continue;
      }
      if (!entry.inRevit) {
        statusUpdates[entry.scheduleId] = { inRevit: true, status: "aligned" };
        receipts.push({
          filePath: entry.filePath,
          name: entry.name,
          action: "created",
          fieldsApplied: entry.fieldCount,
          fieldsSkipped: [],
          warnings: [],
          durationMs: 118,
        });
      } else if (entry.status === "drifted") {
        statusUpdates[entry.scheduleId] = { inRevit: true, status: "aligned" };
        receipts.push({
          filePath: entry.filePath,
          name: entry.name,
          action: "reconciled",
          fieldsApplied: entry.fieldCount,
          fieldsSkipped: [],
          warnings: entry.warnings,
          durationMs: 86,
        });
      } else {
        receipts.push({
          filePath: entry.filePath,
          name: entry.name,
          action: "unchanged",
          fieldsApplied: entry.fieldCount,
          fieldsSkipped: [],
          warnings: [],
          durationMs: 24,
        });
      }
    }

    setRevitStatusBySchedule((prev) => ({ ...prev, ...statusUpdates }));
    setBatchReceipts(receipts);
    const created = receipts.filter((r) => r.action === "created").length;
    const reconciled = receipts.filter((r) => r.action === "reconciled").length;
    const skipped = receipts.filter((r) => r.action === "skipped").length;
    setLastOutcome({
      kind: skipped > 0 ? "advisory" : "ok",
      text: `Batch complete · ${created} created, ${reconciled} reconciled, ${skipped} skipped`,
    });
  }, []);

  /** Derived summaries of every staged change (grouped/annotated with Type blast radius). */
  const stagedChanges = useMemo<readonly StagedChangeSummary[]>(() => {
    const list: StagedChangeSummary[] = [];
    const seenTypeKey = new Set<string>();
    for (const [k, ov] of Object.entries(overlays)) {
      if (!ov.stagedBy || ov.value === undefined) continue;
      const [scheduleId, rest] = k.split("::");
      const [rowId, columnKey] = (rest ?? "").split("/");
      if (!scheduleId || !rowId || !columnKey) continue;
      const ds = SCHEDULE_BY_ID.get(scheduleId);
      const row = ds?.rows.find((r) => r.id === rowId);
      const col = ds?.columns.find((c) => c.key === columnKey);
      if (!ds || !row || !col || col.isHidden) continue;

      // Collapse sibling rows of one Type edit into a single blast-radius summary row
      if (col.binding === "type" || col.binding === "combined") {
        const typeDedup = `${scheduleId}::${row.typeKey}::${columnKey}`;
        if (seenTypeKey.has(typeDedup)) continue;
        seenTypeKey.add(typeDedup);
      }

      const siblings =
        col.binding === "type" || col.binding === "combined"
          ? ds.rows.filter((r) => r.typeKey === row.typeKey)
          : [row];

      list.push({
        key: k,
        scheduleId,
        scheduleName: ds.shortName,
        rowId,
        rowTag: row.tag,
        columnKey,
        columnLabel: col.label,
        paramName: col.paramName,
        binding: col.binding,
        from: getBaseValue(scheduleId, row, col),
        to: ov.value,
        unit: col.unit,
        actor: ov.stagedBy,
        affectedRowTags: siblings.map((s) => s.tag),
        affectedElements: siblings.reduce((sum, s) => sum + s.elementCount, 0),
        hasDrift: Boolean(ov.driftValue),
        driftValue: ov.driftValue,
        pdfRefId: ov.pdfRefId,
        peaReason: ov.peaReason,
        crossSchedules: col.crossSchedules ?? [],
      });
    }
    return list;
  }, [overlays, getBaseValue]);

  /** Per-schedule counters for rosters, tabs, and the Atlas. */
  const countsBySchedule = useMemo(() => {
    const map = new Map<string, { human: number; pea: number; drift: number }>();
    for (const [k, ov] of Object.entries(overlays)) {
      const scheduleId = k.split("::")[0];
      if (!scheduleId) continue;
      const entry = map.get(scheduleId) ?? { human: 0, pea: 0, drift: 0 };
      if (ov.stagedBy === "human") entry.human++;
      if (ov.stagedBy === "pea") entry.pea++;
      if (ov.driftValue) entry.drift++;
      map.set(scheduleId, entry);
    }
    return map;
  }, [overlays]);

  return {
    schedules,
    activeScheduleId,
    activeSchedule,
    setActiveScheduleId,
    overlays,
    refusal,
    lastOutcome,
    setLastOutcome,
    past,
    future,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    undo,
    redo,
    getBaseValue,
    getConstituents,
    getOverlay,
    getDisplayValue,
    getSiblingRows,
    stageEdits,
    stageCombinedEdit,
    revertCell,
    acceptPeaCell,
    acceptAllPea,
    resolveDrift,
    commitToRevit,
    simulatePeaProposal,
    simulateRevitDrift,
    specJsonBySchedule,
    setSpecJson,
    reorderSpecFragments,
    captureFromRevit,
    reconcileScheduleSpec,
    batchReceipts,
    runBatchApply,
    stagedChanges,
    countsBySchedule,
  };
}

export type ScheduleStore = ReturnType<typeof useScheduleStore>;
