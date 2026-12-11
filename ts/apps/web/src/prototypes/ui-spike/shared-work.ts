/**
 * The spike's one source of truth: a simulated Host Work store over a 350-row MEP family
 * parameter matrix. Both variants read it through `useWork` and write only through
 * `applyPatches` (async, 220 ms, refusable). Nothing here is on trial; it exists so the grids
 * and controls of A and B are judged against identical data and identical commit physics.
 */
import { useSyncExternalStore } from "react";

export type Family = "Air Terminal" | "VAV Box" | "AHU" | "Exhaust Fan";
export type System = "Supply" | "Return" | "Exhaust" | "Outside Air";
export type ColKey =
  | "typeMark"
  | "system"
  | "airflow"
  | "staticPressure"
  | "velocity"
  | "ductSize"
  | "voltage"
  | "material"
  | "insulation"
  | "status"
  | "notes"
  | "cost";

export interface Column {
  key: ColKey;
  label: string;
  unit?: string;
  kind: "text" | "number" | "enum";
  options?: readonly string[];
  width: number;
}

export const SYSTEMS: readonly System[] = ["Supply", "Return", "Exhaust", "Outside Air"];
export const FAMILIES: readonly Family[] = ["Air Terminal", "VAV Box", "AHU", "Exhaust Fan"];

export const COLUMNS: readonly Column[] = [
  { key: "typeMark", label: "Type Mark", kind: "text", width: 104 },
  { key: "system", label: "System", kind: "enum", options: SYSTEMS, width: 104 },
  { key: "airflow", label: "Airflow", unit: "CFM", kind: "number", width: 92 },
  { key: "staticPressure", label: "Static", unit: "in-wg", kind: "number", width: 84 },
  { key: "velocity", label: "Velocity", unit: "fpm", kind: "number", width: 88 },
  { key: "ductSize", label: "Duct", unit: "in", kind: "text", width: 84 },
  {
    key: "voltage",
    label: "Volt",
    unit: "V",
    kind: "enum",
    options: ["120", "208", "277", "480"],
    width: 64,
  },
  {
    key: "material",
    label: "Material",
    kind: "enum",
    options: ["Galvanized", "Stainless", "Aluminum", "PVC"],
    width: 104,
  },
  { key: "insulation", label: "Insulation", kind: "text", width: 104 },
  { key: "status", label: "Status", kind: "enum", options: ["New", "Existing", "Demo"], width: 80 },
  { key: "notes", label: "Notes", kind: "text", width: 200 },
  { key: "cost", label: "Cost", unit: "$", kind: "number", width: 88 },
];
export const COL_INDEX: Readonly<Record<ColKey, number>> = Object.fromEntries(
  COLUMNS.map((c, i) => [c.key, i]),
) as Record<ColKey, number>;

export type By = "human" | "pea";
export interface Cell {
  /** What Revit holds now (the model's truth, as last synchronized or drifted). */
  revit: string;
  /** What Work holds: equal to `revit` unless staged. */
  work: string;
  /** Who staged the edit, or null when work agrees with Revit. */
  by: By | null;
  /** Revit changed under a staged edit: the value Revit had when the edit was staged. */
  driftedFrom: string | null;
}
export interface Row {
  id: string;
  family: Family;
  locked: boolean;
  cells: Cell[];
}
export interface Patch {
  rowId: string;
  col: ColKey;
  value: string;
  by: By;
}
export type Refusal = { rowId: string; col: ColKey; text: string; reason: string };
export type HeldAct = { act: "synchronize"; staged: number; reason: string } | null;

export interface WorkState {
  rev: number;
  rows: Row[];
  rowIndex: Record<string, number>;
  pending: Record<string, true>;
  refusals: Record<string, Refusal>;
  undo: Patch[][];
  redo: Patch[][];
  held: HeldAct;
  log: { at: number; text: string; tone?: "alarm" | "pea" | "commit" | "done" }[];
}

export const cellKey = (rowId: string, col: ColKey) => `${rowId}:${col}`;
export const APPLY_DELAY_MS = 220;
const ROWS = 350;

/* Deterministic generator so every reload and both variants show the same matrix. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}
const pick = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
const prefix: Record<Family, string> = {
  "Air Terminal": "AT",
  "VAV Box": "VAV",
  AHU: "AHU",
  "Exhaust Fan": "EF",
};
const notesPool = [
  "",
  "",
  "",
  "Verify with balancing report",
  "Coordinate with ceiling grid",
  "Owner-furnished",
  "Confirm static at design day",
  "Lined duct, first 10 ft",
  "Replace in phase 2",
  "Match existing finish",
];

function seedRows(): Row[] {
  const r = rng(2026);
  const counters: Record<Family, number> = {
    "Air Terminal": 0,
    "VAV Box": 0,
    AHU: 0,
    "Exhaust Fan": 0,
  };
  return Array.from({ length: ROWS }, (_, i) => {
    const family: Family =
      i % 23 === 0 ? "AHU" : i % 7 === 0 ? "Exhaust Fan" : i % 3 === 0 ? "VAV Box" : "Air Terminal";
    const n = ++counters[family];
    const airflow =
      family === "AHU"
        ? 8000 + Math.round(r() * 24) * 500
        : family === "Exhaust Fan"
          ? 300 + Math.round(r() * 30) * 50
          : 150 + Math.round(r() * 40) * 25;
    const velocity = Math.round((600 + r() * 1400) / 25) * 25;
    const dia = Math.max(
      6,
      Math.round(Math.sqrt(((airflow / velocity) * 144 * 4) / Math.PI) / 2) * 2,
    );
    const system: System =
      family === "Exhaust Fan"
        ? "Exhaust"
        : family === "AHU"
          ? pick(r, ["Supply", "Outside Air"])
          : pick(r, ["Supply", "Supply", "Return"]);
    const values: Record<ColKey, string> = {
      typeMark: `${prefix[family]}-${String(100 + n).padStart(3, "0")}`,
      system,
      airflow: String(airflow),
      staticPressure: (0.05 + r() * 1.2).toFixed(2),
      velocity: String(velocity),
      ductSize: family === "AHU" ? `${dia}x${Math.round(dia * 0.6)}` : `${dia}ø`,
      voltage: family === "Air Terminal" ? "120" : pick(r, ["208", "277", "480"]),
      material:
        family === "Exhaust Fan"
          ? pick(r, ["Galvanized", "Aluminum"])
          : pick(r, ["Galvanized", "Galvanized", "Stainless", "PVC"]),
      insulation: pick(r, ["None", '1" liner', '1.5" wrap', '2" wrap']),
      status: pick(r, ["New", "New", "New", "Existing", "Demo"]),
      notes: pick(r, notesPool),
      cost: String(
        Math.round(
          (family === "AHU"
            ? 42000
            : family === "VAV Box"
              ? 1800
              : family === "Exhaust Fan"
                ? 2600
                : 240) *
            (0.8 + r() * 0.5),
        ),
      ),
    };
    return {
      id: `el-${7000 + i * 3}`,
      family,
      locked: i % 41 === 0,
      cells: COLUMNS.map((c) => ({
        revit: values[c.key],
        work: values[c.key],
        by: null,
        driftedFrom: null,
      })),
    };
  });
}

/* ------------------------------------------------------------------ store */

type Listener = () => void;
type RefusalListener = (refusal: Refusal) => void;

let state: WorkState = (() => {
  const rows = seedRows();
  return {
    rev: 1,
    rows,
    rowIndex: Object.fromEntries(rows.map((row, i) => [row.id, i])),
    pending: {},
    refusals: {},
    undo: [],
    redo: [],
    held: null,
    log: [{ at: Date.now(), text: "Work opened at r1 · 350 elements · 12 parameters" }],
  };
})();
const listeners = new Set<Listener>();
const refusalListeners = new Set<RefusalListener>();
const emit = () => listeners.forEach((l) => l());
const set = (next: Partial<WorkState>) => {
  state = { ...state, ...next };
  emit();
};
const logLine = (text: string, tone?: WorkState["log"][number]["tone"]) =>
  [{ at: Date.now(), text, tone }, ...state.log].slice(0, 40);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export const work = {
  get: () => state,
  subscribe(l: Listener) {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
  onRefusal(l: RefusalListener) {
    refusalListeners.add(l);
    return () => {
      refusalListeners.delete(l);
    };
  },
  row: (rowId: string) => state.rows[state.rowIndex[rowId]!]!,
  cell: (rowId: string, col: ColKey) => state.rows[state.rowIndex[rowId]!]!.cells[COL_INDEX[col]]!,
  stagedCount: () => state.rows.reduce((n, row) => n + row.cells.filter((c) => c.by).length, 0),
  driftCount: () =>
    state.rows.reduce((n, row) => n + row.cells.filter((c) => c.driftedFrom !== null).length, 0),
  stagedPatches: (): Patch[] =>
    state.rows.flatMap((row) =>
      row.cells.flatMap((c, i) =>
        c.by ? [{ rowId: row.id, col: COLUMNS[i]!.key, value: c.work, by: c.by }] : [],
      ),
    ),

  /** Validates what the host would validate. Null means acceptable. */
  refuse(rowId: string, col: ColKey, value: string): string | null {
    const row = state.rows[state.rowIndex[rowId]!];
    if (!row) return "Unknown element";
    if (row.locked)
      return `${row.cells[0]!.work} is owned by another workset; Revit refuses the edit`;
    const column = COLUMNS[COL_INDEX[col]]!;
    if (column.kind === "number") {
      const n = Number(value.replace(/[$,\s]/g, ""));
      if (!Number.isFinite(n)) return `${column.label} needs a number`;
      if (n < 0) return `${column.label} cannot be negative (${value})`;
    }
    if (column.kind === "enum" && !column.options!.includes(value))
      return `${column.label} must be one of ${column.options!.join(", ")}`;
    return null;
  },

  /**
   * The one write. Rejects a stale revision, then asks the host (220 ms), which refuses the
   * whole batch if any patch is invalid. Refusals are published so an editor can reopen its draft.
   */
  async applyPatches(rev: number, patches: Patch[], { record = true } = {}) {
    if (patches.length === 0) return { ok: true as const, rev: state.rev };
    if (rev !== state.rev) {
      const r = {
        ...patches[0]!,
        text: patches[0]!.value,
        reason: `Stale revision r${rev}; Work is at r${state.rev}`,
      };
      set({ log: logLine(`Refused: ${r.reason}`, "alarm") });
      refusalListeners.forEach((l) => l(r));
      return { ok: false as const, refusal: r };
    }
    const keys = patches.map((p) => cellKey(p.rowId, p.col));
    set({
      pending: { ...state.pending, ...Object.fromEntries(keys.map((k) => [k, true as const])) },
    });
    await sleep(APPLY_DELAY_MS);
    const pending = { ...state.pending };
    keys.forEach((k) => delete pending[k]);
    for (const p of patches) {
      const reason = work.refuse(p.rowId, p.col, p.value);
      if (reason) {
        const r: Refusal = { rowId: p.rowId, col: p.col, text: p.value, reason };
        set({
          pending,
          refusals: { ...state.refusals, [cellKey(p.rowId, p.col)]: r },
          log: logLine(
            `Refused ${work.row(p.rowId).cells[0]!.work} ${COLUMNS[COL_INDEX[p.col]]!.label}: ${reason}`,
            "alarm",
          ),
        });
        refusalListeners.forEach((l) => l(r));
        return { ok: false as const, refusal: r };
      }
    }
    const inverse: Patch[] = [];
    const rows = state.rows.slice();
    const refusals = { ...state.refusals };
    for (const p of patches) {
      const i = state.rowIndex[p.rowId]!;
      const row = { ...rows[i]!, cells: rows[i]!.cells.slice() };
      const ci = COL_INDEX[p.col];
      const prev = row.cells[ci]!;
      inverse.push({ rowId: p.rowId, col: p.col, value: prev.work, by: p.by });
      const agrees = p.value === prev.revit;
      row.cells[ci] = {
        revit: prev.revit,
        work: p.value,
        by: agrees ? null : p.by,
        driftedFrom: agrees ? null : prev.driftedFrom,
      };
      rows[i] = row;
      delete refusals[cellKey(p.rowId, p.col)];
    }
    const rev2 = state.rev + 1;
    const who = patches.every((p) => p.by === "pea") ? "Pea" : "You";
    set({
      rev: rev2,
      rows,
      pending,
      refusals,
      undo: record ? [...state.undo, inverse] : state.undo,
      redo: record ? [] : state.redo,
      log: logLine(
        `${who} staged ${patches.length} value${patches.length === 1 ? "" : "s"} → r${rev2}`,
        who === "Pea" ? "pea" : "commit",
      ),
    });
    return { ok: true as const, rev: rev2 };
  },

  async undo() {
    const last = state.undo.at(-1);
    if (!last) return;
    const redo: Patch[] = last.map((p) => ({ ...p, value: work.cell(p.rowId, p.col).work }));
    set({ undo: state.undo.slice(0, -1), redo: [...state.redo, redo] });
    await work.applyPatches(state.rev, last, { record: false });
  },
  async redo() {
    const next = state.redo.at(-1);
    if (!next) return;
    const undo: Patch[] = next.map((p) => ({ ...p, value: work.cell(p.rowId, p.col).work }));
    set({ redo: state.redo.slice(0, -1), undo: [...state.undo, undo] });
    await work.applyPatches(state.rev, next, { record: false });
  },

  /** Revit moves under two staged edits (or two visible rows when nothing is staged). */
  simulateDrift() {
    const staged = state.rows.flatMap((row, ri) =>
      row.cells.flatMap((c, ci) =>
        c.by && COLUMNS[ci]!.kind === "number" ? [[ri, ci] as const] : [],
      ),
    );
    const targets =
      staged.length >= 2
        ? staged.slice(0, 2)
        : [[1, COL_INDEX.airflow] as const, [4, COL_INDEX.velocity] as const];
    const rows = state.rows.slice();
    const names: string[] = [];
    for (const [ri, ci] of targets) {
      const row = { ...rows[ri]!, cells: rows[ri]!.cells.slice() };
      const c = row.cells[ci]!;
      const bumped = String(Math.round(Number(c.revit) * 1.12 + 25));
      row.cells[ci] = c.by
        ? { ...c, driftedFrom: c.driftedFrom ?? c.revit, revit: bumped }
        : { revit: bumped, work: c.work, by: "human", driftedFrom: c.revit };
      rows[ri] = row;
      names.push(`${row.cells[0]!.work} ${COLUMNS[ci]!.label}`);
    }
    set({ rows, log: logLine(`Revit drifted: ${names.join(", ")}`, "alarm") });
  },

  /** Pea stages three edits of its own. */
  simulatePea() {
    const fresh = state.rows
      .filter((row, i) => !row.locked && i % 5 === 2 && !row.cells[COL_INDEX.notes]!.by)
      .slice(0, 3);
    const patches: Patch[] = fresh.map((row, i) => ({
      rowId: row.id,
      col: i === 1 ? "status" : "notes",
      value:
        i === 1
          ? "Existing"
          : `Pea: balance to ${Math.round(Number(row.cells[COL_INDEX.airflow]!.work) * 0.95)} CFM`,
      by: "pea",
    }));
    void work.applyPatches(state.rev, patches);
  },

  /** Synchronize is one of the two held acts: Pea or a button may propose it, only a person releases it. */
  synchronize(): HeldAct {
    const staged = work.stagedCount();
    const held: HeldAct = {
      act: "synchronize",
      staged,
      reason:
        staged === 0
          ? "Nothing is staged; Synchronize would write nothing."
          : `Writes ${staged} staged value${staged === 1 ? "" : "s"} into the model. Held for a person (ADR 0038).`,
    };
    set({ held, log: logLine(`Synchronize held: ${held.reason}`, "alarm") });
    return held;
  },
  async releaseHeld() {
    if (!state.held) return;
    set({ held: null, log: logLine("Synchronize released by a person…", "commit") });
    await sleep(APPLY_DELAY_MS);
    const rows = state.rows.map((row) => ({
      ...row,
      cells: row.cells.map((c) => ({ revit: c.work, work: c.work, by: null, driftedFrom: null })),
    }));
    set({
      rows,
      rev: state.rev + 1,
      undo: [],
      redo: [],
      log: logLine(`Synchronized → r${state.rev + 1}; Work agrees with Revit`, "done"),
    });
  },
  dropHeld() {
    set({ held: null, log: logLine("Synchronize withdrawn", undefined) });
  },
};

export const useWork = <T>(select: (s: WorkState) => T): T =>
  useSyncExternalStore(
    work.subscribe,
    () => select(state),
    () => select(state),
  );
export const useWorkState = () => useWork((s) => s);

/* ---------------------------------------------------- views both variants share */

export interface Filter {
  system: System | null;
  family: Family | null;
}
export const filterRows = (rows: Row[], f: Filter) =>
  rows.filter(
    (row) =>
      (!f.system || row.cells[COL_INDEX.system]!.work === f.system) &&
      (!f.family || row.family === f.family),
  );

export const formatCell = (col: Column, value: string) =>
  col.key === "cost" && value !== "" ? `$${Number(value).toLocaleString()}` : value;

/** The ten subjects the rules popovers point at, so chips and the rail share one list. */
export const PINNED = [0, 3, 6, 23, 46, 69, 92, 115, 138, 161] as const;

export interface Rule {
  id: string;
  text: string;
}
export const INITIAL_RULES: Rule[] = [
  { id: "r-velocity", text: "Velocity inside 600–1400 fpm" },
  { id: "r-static", text: "Static pressure ≤ 1.00 in-wg" },
  { id: "r-material", text: "Exhaust runs in galvanized" },
  { id: "r-notes", text: "Demo items carry a note" },
  { id: "r-cost", text: "Cost within ±15 % of estimate" },
];

// The drive script reads revisions and staged cells through this handle; dev only.
if (import.meta.env.DEV) (globalThis as { __spikeWork?: typeof work }).__spikeWork = work;
