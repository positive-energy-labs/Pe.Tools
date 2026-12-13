/**
 * The prototype's stand-in for Host Work over the fixture project: one store every variant reads,
 * so an edit staged in one variant is the same edit in the next.
 *
 * The unit of an edit is a write target (one parameter on one element or one type), never a grid
 * cell. A cell names the targets an edit to it would write, which is where a type edit's reach, a
 * grouped row's fan-out and `<varies>` all come from.
 */
import { useSyncExternalStore } from "react";
import {
  ELEMENTS,
  PARAMS,
  PDFS,
  READINGS,
  SHEETS,
  TYPES,
  type El,
  type PdfReading,
} from "./fixtures/project.ts";
import {
  INITIAL_TEXTS,
  LIBRARY,
  compose,
  defOf,
  headerOf,
  planOf,
  type ComposedField,
  type Plan,
  type ProjectDef,
  type Texts,
} from "./spec.ts";

export type TargetKey = `t|${string}|${string}` | `e|${string}|${string}`;
export type By = "human" | "pea";
export interface Staged {
  readonly value: string;
  readonly by: By;
  /** Pea's reading off a PDF, with its box. Open until a person accepts it. */
  readonly source?: PdfReading;
  readonly open?: boolean;
}
export interface Step {
  readonly id: number;
  readonly by: By;
  readonly says: string;
  /** Each target's staged entry before the step; undo puts these back. */
  readonly before: readonly (readonly [TargetKey, Staged | undefined])[];
}
export interface Receipt {
  readonly id: number;
  readonly kind: "write" | "spec";
  readonly ok: boolean;
  readonly says: string;
  readonly lines: readonly string[];
}
export interface ProjectSchedule {
  readonly id: string;
  /** The firm spec this schedule answers to, when one exists. */
  readonly spec: string | null;
  readonly def: ProjectDef;
}
export interface State {
  /** Writes committed over the fixture's values. */
  readonly written: ReadonlyMap<TargetKey, string>;
  readonly staged: ReadonlyMap<TargetKey, Staged>;
  /** Revit's value now, where it moved after this Work read it. */
  readonly drift: ReadonlyMap<TargetKey, string>;
  readonly steps: readonly Step[];
  readonly receipts: readonly Receipt[];
  readonly texts: Texts;
  readonly schedules: readonly ProjectSchedule[];
  readonly seq: number;
}

const tKey = (typeId: string, param: string): TargetKey => `t|${typeId}|${param}`;
const eKey = (elId: string, param: string): TargetKey => `e|${elId}|${param}`;
const hasParam = (name: string) => PARAMS[name] !== undefined && PARAMS[name]!.inProject !== false;
const idOf = (path: string) =>
  path
    .slice(path.lastIndexOf("/") + 1)
    .toLowerCase()
    .replaceAll(" ", "-");

/* ------------------------------------------------------------------ the seeded project */

/** Batch members the project does not have yet: the batch creates them. */
const ABSENT = new Set(["BB", "DS", "HU", "IU Hydronic Perf", "IU VRF Perf", "MUAS", "WS"]);

function seedSchedules(texts: Texts): ProjectSchedule[] {
  const out: ProjectSchedule[] = [];
  for (const entry of LIBRARY) {
    if (entry.kind !== "schedule" || ABSENT.has(entry.path.slice(entry.path.lastIndexOf("/") + 1)))
      continue;
    const spec = compose(texts, entry.path);
    if (!spec) continue;
    let def = defOf(
      spec,
      spec.fields.flatMap((f) =>
        hasParam(f.ParameterName) || f.CombinedParameters || f.ParameterName === "Count"
          ? []
          : [f.ParameterName],
      ),
    );
    if (entry.path === "MechEquip/Fan")
      // The project's fan schedule predates the standard: no Filter column, and an older CFM head.
      def = {
        ...def,
        fields: def.fields
          .filter((f) => f.ParameterName !== "PE_M_Fan_Filter")
          .map((f) =>
            f.ParameterName === "PE_M_Fan_AirFlowDesign"
              ? { ...f, ColumnHeaderOverride: "CFM" }
              : f,
          ),
      };
    if (entry.path === "AirTerminals/Grd") def = { ...def, sort: ["PE_G___TagInstance"] };
    out.push({ id: idOf(entry.path), spec: entry.path, def });
  }
  const header = compose(texts, "MechEquip/Fan")!.fields.filter(
    (f) => f.origin === "Header" || f.origin === "Performance",
  );
  out.push({
    id: "kitchen-hood",
    spec: null,
    def: {
      name: "Kitchen Hood Schedule",
      category: "Mechanical Equipment",
      itemized: true,
      fields: [
        ...header,
        { ParameterName: "PE_G___NotesInstance", ColumnHeaderOverride: "Remarks", origin: null },
      ],
      filters: [{ FieldName: "PE_G___TagInstance", FilterType: "Contains", Value: "KH-" }],
      sort: ["PE_G___TagInstance"],
    },
  });
  return out.toSorted((a, b) => a.def.name.localeCompare(b.def.name));
}

const elByTag = (tag: string) => ELEMENTS.find((e) => e.params.PE_G___TagInstance === tag)!;
const targetOf = (r: PdfReading): TargetKey =>
  "type" in r.subject ? tKey(r.subject.type, r.param) : eKey(elByTag(r.subject.tag).id, r.param);

const proposals = (doc: string): [TargetKey, Staged][] =>
  READINGS.filter((r) => r.doc === doc).map((r) => [
    targetOf(r),
    { value: r.value, by: "pea", source: r, open: true },
  ]);

function initial(): State {
  const texts = INITIAL_TEXTS;
  return {
    written: new Map(),
    staged: new Map<TargetKey, Staged>([
      [eKey(elByTag("F-3").id, "PE_M_Fan_ExternalStaticPressure"), { value: "0.625", by: "human" }],
      [tKey("fan:sq100", "PE_E___MOCP"), { value: "20", by: "human" }],
      ...proposals("awhp-submittal"),
    ]),
    drift: new Map<TargetKey, string>([
      [eKey(elByTag("F-3").id, "PE_M_Fan_ExternalStaticPressure"), "0.75"],
      [eKey(elByTag("F-7").id, "PE_M_Fan_AirFlowDesign"), "150"],
      [tKey("grd:ecr2412", "PE_M_Grd_MinFreeArea"), "1.38"],
    ]),
    steps: [],
    receipts: [],
    texts,
    schedules: seedSchedules(texts),
    seq: 1,
  };
}

/* ------------------------------------------------------------------ store */

let state = initial();
const listeners = new Set<() => void>();
const set = (next: State) => {
  state = next;
  listeners.forEach((f) => f());
};
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));
export const useWork = (): State =>
  useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
export const getWork = () => state;
export const resetWork = () => set(initial());

/* ------------------------------------------------------------------ reads */

const baseOf = (key: TargetKey): string => {
  const [kind, id, param] = key.split("|") as [string, string, string];
  if (kind === "t") return TYPES.get(id)?.params[param] ?? "";
  return ELEMENTS.find((e) => e.id === id)?.params[param] ?? "";
};
/** The value this Work read from the model. */
export const readOf = (s: State, key: TargetKey) => s.written.get(key) ?? baseOf(key);

export interface Row {
  readonly id: string;
  readonly tag: string;
  readonly members: readonly El[];
  /** A member of a grouped row, shown when the group is opened. */
  readonly within?: string;
}

const passes = (el: El, def: ProjectDef) =>
  TYPES.get(el.typeId)?.category === def.category &&
  def.filters.every((f) => {
    const v = el.params[f.FieldName] ?? "";
    return f.FilterType === "Contains"
      ? v.includes(f.Value)
      : f.FilterType === "NotContains"
        ? !v.includes(f.Value)
        : v === f.Value;
  });
const collator = new Intl.Collator(undefined, { numeric: true });

const rowCache = new WeakMap<ProjectDef, readonly Row[]>();
/** The schedule's rows: one per element when itemized, else one per sort-group value. */
export function rowsOf(def: ProjectDef): readonly Row[] {
  const hit = rowCache.get(def);
  if (hit) return hit;
  const tag = (el: El) => el.params.PE_G___TagInstance ?? "";
  const members = ELEMENTS.filter((el) => passes(el, def)).toSorted((a, b) =>
    collator.compare(tag(a), tag(b)),
  );
  const rows: Row[] = def.itemized
    ? members.map((el) => ({ id: el.id, tag: tag(el), members: [el] }))
    : [...Map.groupBy(members, tag)].map(([t, group]) => ({
        id: `g:${t}`,
        tag: t,
        members: group,
      }));
  rowCache.set(def, rows);
  return rows;
}

export type CellHome = "instance" | "type" | "combined" | "count" | "absent";
export interface Reach {
  /** Elements one edit to this cell writes. */
  readonly elements: number;
  /** Of those, the ones not in this row: same type, another row or another schedule. */
  readonly beyondRow: number;
  /** Of those, the ones this schedule does not list at all. */
  readonly beyondSchedule: number;
  readonly typeNames: readonly string[];
}
export interface CellRead {
  readonly field: ComposedField;
  readonly home: CellHome;
  /** What the cell shows: the staged value when one is staged, else the read. */
  readonly text: string;
  /** What the model held when read. */
  readonly read: string;
  readonly targets: readonly TargetKey[];
  readonly reach: Reach;
  /** The targets disagree. `spread` counts each value. */
  readonly varies: boolean;
  readonly spread: readonly (readonly [value: string, count: number])[];
  readonly staged: {
    readonly by: By;
    readonly open: boolean;
    readonly source?: PdfReading;
    readonly count: number;
  } | null;
  readonly drift: string | null;
  /** Why the cell cannot be typed into, when it cannot. */
  readonly lock: string | null;
  readonly parts: readonly {
    readonly param: string;
    readonly sep: string;
    readonly cell: CellRead;
  }[];
  readonly unit?: string;
  readonly kind: "text" | "number";
}

export const VARIES = "<varies>";
const NO_REACH: Reach = { elements: 0, beyondRow: 0, beyondSchedule: 0, typeNames: [] };
const one = (values: readonly string[]) => (new Set(values).size <= 1 ? (values[0] ?? "") : VARIES);
const tally = (values: readonly string[]) =>
  [...Map.groupBy(values, (v) => v)]
    .map(([v, hits]) => [v, hits.length] as const)
    .toSorted((a, b) => b[1] - a[1]);
const symbolOf = (field: ComposedField | undefined) => field?.FormatOptions?.SymbolTypeId ?? "";

export function cellOf(s: State, def: ProjectDef, row: Row, field: ComposedField): CellRead {
  const base = {
    field,
    parts: [],
    spread: [],
    varies: false,
    staged: null,
    drift: null,
    kind: "text" as const,
  };
  if (field.ParameterName === "Count")
    return {
      ...base,
      home: "count",
      text: String(row.members.length),
      read: String(row.members.length),
      targets: [],
      reach: NO_REACH,
      lock: "Revit counts the elements in the row",
      kind: "number",
    };
  if (field.CombinedParameters) {
    const parts = field.CombinedParameters.map((p) => ({
      param: p.ParameterName,
      sep: p.Separator,
      cell: cellOf(
        s,
        def,
        row,
        def.fields.find((f) => f.ParameterName === p.ParameterName && !f.CombinedParameters) ?? {
          ParameterName: p.ParameterName,
          origin: null,
        },
      ),
    }));
    const join = (pick: (c: CellRead) => string) =>
      parts.some((p) => pick(p.cell) === VARIES)
        ? VARIES
        : parts.every((p) => pick(p.cell) === "")
          ? ""
          : parts.map((p) => `${pick(p.cell)}${symbolOf(p.cell.field)}${p.sep}`).join("");
    const staged = parts.map((p) => p.cell.staged).filter((x) => x !== null);
    const cells = parts.map((p) => p.cell);
    return {
      ...base,
      home: "combined",
      text: join((c) => c.text),
      read: join((c) => c.read),
      targets: cells.flatMap((c) => c.targets),
      reach: cells.reduce((a, c) => (c.reach.elements > a.elements ? c.reach : a), NO_REACH),
      varies: cells.some((c) => c.varies),
      staged: staged[0]
        ? { ...staged[0], open: staged.some((x) => x.open), count: staged.length }
        : null,
      drift: cells.some((c) => c.drift !== null) ? join((c) => c.drift ?? c.read) : null,
      lock: cells.find((c) => c.lock)?.lock ?? null,
      parts,
    };
  }
  const param = PARAMS[field.ParameterName];
  if (!param || param.inProject === false)
    return {
      ...base,
      home: "absent",
      text: "",
      read: "",
      targets: [],
      reach: NO_REACH,
      lock: `${field.ParameterName} is not a parameter in this project`,
    };
  const typeIds = [...new Set(row.members.map((el) => el.typeId))];
  const targets =
    param.home === "type"
      ? typeIds.map((id) => tKey(id, field.ParameterName))
      : row.members.map((el) => eKey(el.id, field.ParameterName));
  const reads = targets.map((k) => readOf(s, k));
  const shown = targets.map((k, i) => s.staged.get(k)?.value ?? reads[i]!);
  const stagedHits = targets.map((k) => s.staged.get(k)).filter((x) => x !== undefined);
  const driftHits = targets.filter((k) => s.drift.has(k));
  let reach: Reach = {
    elements: row.members.length,
    beyondRow: 0,
    beyondSchedule: 0,
    typeNames: [],
  };
  if (param.home === "type") {
    const all = ELEMENTS.filter((el) => typeIds.includes(el.typeId));
    const listed = new Set(rowsOf(def).flatMap((r) => r.members.map((m) => m.id)));
    reach = {
      elements: all.length,
      beyondRow: all.length - row.members.length,
      beyondSchedule: all.filter((el) => !listed.has(el.id)).length,
      typeNames: typeIds.map((id) => TYPES.get(id)!.name),
    };
  }
  return {
    ...base,
    home: param.home,
    text: one(shown),
    read: one(reads),
    targets,
    reach,
    varies: new Set(shown).size > 1,
    spread: new Set(shown).size > 1 ? tally(shown) : [],
    staged: stagedHits[0]
      ? {
          by: stagedHits[0].by,
          open: stagedHits.some((x) => x.open),
          source: stagedHits.find((x) => x.source)?.source,
          count: stagedHits.length,
        }
      : null,
    drift: driftHits.length ? one(targets.map((k, i) => s.drift.get(k) ?? reads[i]!)) : null,
    lock:
      field.ParameterName === "PE_G___TagInstance" && row.id.startsWith("g:")
        ? "The row is grouped by Tag; open the group to rename one element"
        : null,
    unit: param.unit,
    kind: param.kind,
  };
}

/** A human name for a write target: the element's tag, or the type's name. */
export function subjectOf(key: TargetKey): {
  name: string;
  param: string;
  home: "instance" | "type";
  elements: readonly El[];
} {
  const [kind, id, param] = key.split("|") as [string, string, string];
  if (kind === "t")
    return {
      name: TYPES.get(id)?.name ?? "type",
      param,
      home: "type",
      elements: ELEMENTS.filter((e) => e.typeId === id),
    };
  const el = ELEMENTS.find((e) => e.id === id)!;
  return {
    name: el.params.PE_G___TagInstance ?? "element",
    param,
    home: "instance",
    elements: [el],
  };
}

export const labelOf = (s: State, param: string) => {
  for (const sch of s.schedules) {
    const f = sch.def.fields.find((x) => x.ParameterName === param);
    if (f) return headerOf(f);
  }
  return param;
};

/** The first cell that shows a target: where a link to a change lands. */
export function locate(
  s: State,
  key: TargetKey,
  prefer?: string,
): { schedule: string; rowId: string; columnKey: string } | null {
  const { param, elements } = subjectOf(key);
  const ids = new Set(elements.map((e) => e.id));
  const order = prefer
    ? s.schedules.toSorted((a, b) => +(b.id === prefer) - +(a.id === prefer))
    : s.schedules;
  for (const sch of order) {
    const field = sch.def.fields.find(
      (f) =>
        !f.IsHidden &&
        (f.ParameterName === param || f.CombinedParameters?.some((p) => p.ParameterName === param)),
    );
    if (!field) continue;
    const row = rowsOf(sch.def).find((r) => r.members.some((m) => ids.has(m.id)));
    if (row) return { schedule: sch.id, rowId: row.id, columnKey: field.ParameterName };
  }
  return null;
}

export interface ScheduleFacts {
  readonly rows: number;
  readonly sheets: readonly string[];
  readonly staged: number;
  readonly pea: number;
  readonly drift: number;
}
export function factsOf(s: State, sch: ProjectSchedule): ScheduleFacts {
  const rows = rowsOf(sch.def);
  const keys = new Set<TargetKey>();
  for (const row of rows)
    for (const f of sch.def.fields)
      if (!f.CombinedParameters) for (const k of cellOf(s, sch.def, row, f).targets) keys.add(k);
  let [staged, pea, drift] = [0, 0, 0];
  for (const k of keys) {
    const st = s.staged.get(k);
    if (st?.by === "human") staged++;
    if (st?.by === "pea") pea++;
    if (s.drift.has(k)) drift++;
  }
  return { rows: rows.length, sheets: SHEETS[sch.def.name] ?? [], staged, pea, drift };
}

/* ------------------------------------------------------------------ writes */

export interface Intent {
  readonly targets: readonly TargetKey[];
  readonly value: string;
}
export interface Refused {
  readonly targets: readonly TargetKey[];
  readonly reason: string;
}

const refuse = (key: TargetKey, value: string): string | null => {
  const param = key.split("|")[2]!;
  if (PARAMS[param]?.kind === "number" && value.trim() !== "" && !Number.isFinite(Number(value)))
    return `${labelOf(state, param)} takes a number; “${value}” is not one`;
  if (param === "PE_G___TagInstance" && value.trim() === "") return "A tag cannot be blank";
  return null;
};

/** Stage edits as one undoable step. A refused intent stages nothing and says why. */
export function stage(by: By, says: string, intents: readonly Intent[]): readonly Refused[] {
  const refused: Refused[] = [];
  const next = new Map(state.staged);
  const before: [TargetKey, Staged | undefined][] = [];
  for (const intent of intents) {
    const value = intent.value.trim();
    const why = intent.targets.map((k) => refuse(k, value)).find(Boolean);
    if (why) {
      refused.push({ targets: intent.targets, reason: why });
      continue;
    }
    for (const key of intent.targets) {
      const was = state.staged.get(key);
      if ((was?.value ?? readOf(state, key)) === value && !was?.open) continue;
      before.push([key, was]);
      // Typing the read value back unstages; anything else replaces the stage, a Pea proposal included.
      if (value === readOf(state, key)) next.delete(key);
      else next.set(key, { value, by });
    }
  }
  if (before.length)
    set({
      ...state,
      staged: next,
      steps: [...state.steps, { id: state.seq, by, says, before }],
      seq: state.seq + 1,
    });
  return refused;
}

const restep = (
  says: string,
  by: By,
  keys: readonly TargetKey[],
  put: (key: TargetKey, was: Staged) => Staged | undefined,
) => {
  const next = new Map(state.staged);
  const before: [TargetKey, Staged | undefined][] = [];
  for (const key of keys) {
    const was = state.staged.get(key);
    if (!was) continue;
    before.push([key, was]);
    const now = put(key, was);
    if (now) next.set(key, now);
    else next.delete(key);
  }
  if (before.length)
    set({
      ...state,
      staged: next,
      steps: [...state.steps, { id: state.seq, by, says, before }],
      seq: state.seq + 1,
    });
};

export const accept = (keys: readonly TargetKey[]) =>
  restep(`accepted ${keys.length} of Pea's readings`, "human", keys, (_, was) => ({
    ...was,
    open: false,
  }));
export const unstage = (keys: readonly TargetKey[]) =>
  restep(`dropped ${keys.length} staged`, "human", keys, () => undefined);

export function undo(): Step | null {
  const step = state.steps.at(-1);
  if (!step) return null;
  const next = new Map(state.staged);
  for (const [key, was] of step.before) {
    if (was) next.set(key, was);
    else next.delete(key);
  }
  set({ ...state, staged: next, steps: state.steps.slice(0, -1) });
  return step;
}

/** Take Revit's newer value as the read. A staged edit on the cell stays staged over the new read. */
export function reread(keys: readonly TargetKey[]) {
  const [written, drift] = [new Map(state.written), new Map(state.drift)];
  for (const key of keys) {
    const now = drift.get(key);
    if (now === undefined) continue;
    written.set(key, now);
    drift.delete(key);
  }
  set({ ...state, written, drift });
}

export interface CommitPlan {
  readonly write: readonly TargetKey[];
  /** Pea's readings nobody accepted: they stay staged. */
  readonly open: readonly TargetKey[];
  /** Staged over a value Revit has since moved: refused until re-read. */
  readonly stale: readonly TargetKey[];
  readonly elements: number;
}
export function commitPlan(s: State, only?: ReadonlySet<TargetKey>): CommitPlan {
  const keys = [...s.staged.keys()].filter((k) => !only || only.has(k));
  const open = keys.filter((k) => s.staged.get(k)!.open);
  const stale = keys.filter((k) => !s.staged.get(k)!.open && s.drift.has(k));
  const write = keys.filter((k) => !open.includes(k) && !stale.includes(k));
  return {
    write,
    open,
    stale,
    elements: new Set(write.flatMap((k) => subjectOf(k).elements.map((e) => e.id))).size,
  };
}

/** Write the reviewed stage to the model. The fixture's Revit accepts every write it is sent. */
export function commit(only?: ReadonlySet<TargetKey>): Receipt {
  const plan = commitPlan(state, only);
  const [written, staged] = [new Map(state.written), new Map(state.staged)];
  for (const key of plan.write) {
    written.set(key, staged.get(key)!.value);
    staged.delete(key);
  }
  const receipt: Receipt = {
    id: state.seq,
    kind: "write",
    ok: plan.stale.length === 0,
    says: `wrote ${plan.write.length} values to ${plan.elements} elements${plan.stale.length ? ` · ${plan.stale.length} refused: Revit moved` : ""}`,
    lines: [
      ...plan.write.map(
        (k) =>
          `${subjectOf(k).name} · ${labelOf(state, subjectOf(k).param)} = ${state.staged.get(k)!.value || "blank"}`,
      ),
      ...plan.stale.map(
        (k) =>
          `refused ${subjectOf(k).name} · ${labelOf(state, subjectOf(k).param)}: Revit now has ${state.drift.get(k)}`,
      ),
    ],
  };
  set({
    ...state,
    written,
    staged,
    steps: [],
    receipts: [receipt, ...state.receipts],
    seq: state.seq + 1,
  });
  return receipt;
}

/** Pea reads a parsed PDF and stages one proposal per box. */
export function peaReads(doc: string): number {
  const fresh = proposals(doc).filter(
    ([key, st]) => (state.staged.get(key)?.value ?? readOf(state, key)) !== st.value,
  );
  if (!fresh.length) return 0;
  const next = new Map(state.staged);
  const before = fresh.map(([key]): [TargetKey, Staged | undefined] => [
    key,
    state.staged.get(key),
  ]);
  for (const [key, st] of fresh) next.set(key, st);
  const file = PDFS.find((d) => d.id === doc)?.file ?? doc;
  set({
    ...state,
    staged: next,
    steps: [
      ...state.steps,
      { id: state.seq, by: "pea", says: `read ${fresh.length} values from ${file}`, before },
    ],
    seq: state.seq + 1,
  });
  return fresh.length;
}

/* ------------------------------------------------------------------ specs against the project */

export const setText = (path: string, text: string) =>
  set({ ...state, texts: { ...state.texts, [path]: text } });

export const scheduleFor = (s: State, path: string) => s.schedules.find((x) => x.spec === path);
export const planFor = (s: State, path: string): Plan =>
  planOf(s.texts, path, scheduleFor(s, path)?.def, hasParam);

/** Create or update project schedules from their specs. Returns one receipt for the run. */
export function applySpecs(paths: readonly string[]): Receipt {
  let schedules = [...state.schedules];
  const lines: string[] = [];
  let ok = true;
  for (const path of paths) {
    const plan = planFor(state, path);
    const spec = compose(state.texts, path);
    if (plan.action === "invalid" || !spec) {
      ok = false;
      lines.push(`refused ${path}: ${plan.missing.join("; ")}`);
      continue;
    }
    const skipped = plan.missing.length
      ? ` · skipped ${plan.missing.join(", ")} (not in project)`
      : "";
    if (plan.action === "match") {
      lines.push(`unchanged ${plan.name}${skipped}`);
      continue;
    }
    const def = defOf(spec, plan.missing);
    const at = schedules.findIndex((x) => x.spec === path);
    if (at >= 0) schedules[at] = { ...schedules[at]!, def };
    else schedules.push({ id: idOf(path), spec: path, def });
    lines.push(
      `${plan.action === "create" ? "created" : `updated (${plan.diffs.length} changes)`} ${plan.name} · ${plan.fields} fields${skipped}`,
    );
  }
  schedules = schedules.toSorted((a, b) => a.def.name.localeCompare(b.def.name));
  const receipt: Receipt = {
    id: state.seq,
    kind: "spec",
    ok,
    says: `applied ${paths.length} ${paths.length === 1 ? "spec" : "specs"}`,
    lines,
  };
  set({ ...state, schedules, receipts: [receipt, ...state.receipts], seq: state.seq + 1 });
  return receipt;
}

/** Bind a captured spec to the schedule it was captured from. */
export function adoptSpec(scheduleId: string, path: string, text: string) {
  set({
    ...state,
    texts: { ...state.texts, [path]: text },
    schedules: state.schedules.map((x) => (x.id === scheduleId ? { ...x, spec: path } : x)),
  });
}

export { hasParam };
