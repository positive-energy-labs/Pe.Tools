/**
 * Target-keyed Values Work store shared across all three lenses (`Sheet`, `Loom`, `Loaded Families`).
 *
 * Key Muse Round 2 upgrades:
 * 1. Every edit addresses a Revit write target (`t|<typeId>|<param>` or `e|<elId>|<param>`), so
 *    editing a type value in `Loaded Families`, `Loom`, or `Sheet` updates the exact same target.
 * 2. Target-owned PDF Evidence (`evidence`) lives beside the Target and **outlives commit** —
 *    committing a reviewed Pea reading keeps a persistent provenance marker on the target cell.
 * 3. Cross-schedule reach counts how many schedules list elements of a Type so the Binding Bar can
 *    state `type · reaches 6 elements across 2 schedules` accurately before the keystroke.
 */
import { useSyncExternalStore } from "react";
import {
  ELEMENTS,
  PARAMS,
  PARAM_MISSING_FAMILIES,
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
  readonly source?: PdfReading;
  readonly open?: boolean;
}

/**
 * Target-owned evidence (Muse insight #4): belongs to `(owner/type, param)` and persists after commit.
 */
export interface TargetEvidence {
  readonly doc: string;
  readonly item: string;
  readonly printed: string;
  readonly value: string;
  readonly confidence: number;
  readonly status: "open" | "accepted" | "committed";
}

export interface Step {
  readonly id: number;
  readonly by: By;
  readonly says: string;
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
  readonly spec: string | null;
  readonly def: ProjectDef;
}

export interface State {
  readonly written: ReadonlyMap<TargetKey, string>;
  readonly staged: ReadonlyMap<TargetKey, Staged>;
  readonly drift: ReadonlyMap<TargetKey, string>;
  /** Target-owned PDF provenance that survives commit (never evaporates on write). */
  readonly evidence: ReadonlyMap<TargetKey, TargetEvidence>;
  readonly steps: readonly Step[];
  readonly receipts: readonly Receipt[];
  readonly texts: Texts;
  readonly schedules: readonly ProjectSchedule[];
  readonly seq: number;
}

export const tKey = (typeId: string, param: string): TargetKey => `t|${typeId}|${param}`;
export const eKey = (elId: string, param: string): TargetKey => `e|${elId}|${param}`;
export const hasParam = (name: string) =>
  PARAMS[name] !== undefined && PARAMS[name]!.inProject !== false;

const idOf = (path: string) =>
  path
    .slice(path.lastIndexOf("/") + 1)
    .toLowerCase()
    .replaceAll(" ", "-");

const ABSENT = new Set(["BB", "DS", "HU", "MUAS", "WS"]);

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

const printedOf = (docId: string, itemId: string): string =>
  PDFS.find((d) => d.id === docId)?.items.find((i) => i.id === itemId)?.text ?? "";

const proposals = (doc: string): [TargetKey, Staged][] =>
  READINGS.filter((r) => r.doc === doc).map((r) => [
    targetOf(r),
    { value: r.value, by: "pea", source: r, open: true },
  ]);

function initial(): State {
  const texts = INITIAL_TEXTS;
  const awhpProposals = proposals("awhp-submittal");
  const evidence = new Map<TargetKey, TargetEvidence>();
  // Pre-seed one already-committed evidence marker on AWHP-3 Heating Capacity so users immediately
  // see that Target-owned PDF evidence outlives commit, plus live open evidence for Pea's proposals.
  for (const [key, st] of awhpProposals) {
    if (st.source) {
      evidence.set(key, {
        doc: st.source.doc,
        item: st.source.item,
        printed: printedOf(st.source.doc, st.source.item),
        value: st.value,
        confidence: st.source.confidence,
        status: "open",
      });
    }
  }
  // Also seed a persistent committed evidence marker on F-8 AirFlow from a prior submittal commit
  const f8Key = eKey(elByTag("F-8").id, "PE_M_Fan_AirFlowDesign");
  evidence.set(f8Key, {
    doc: "fan-markup",
    item: "fm:F-8:cfm",
    printed: "1200",
    value: "1200",
    confidence: 0.98,
    status: "committed",
  });

  return {
    written: new Map(),
    staged: new Map<TargetKey, Staged>([
      [eKey(elByTag("F-3").id, "PE_M_Fan_ExternalStaticPressure"), { value: "0.625", by: "human" }],
      [tKey("fan:sq100", "PE_E___MOCP"), { value: "20", by: "human" }],
      ...awhpProposals,
    ]),
    drift: new Map<TargetKey, string>([
      [eKey(elByTag("F-3").id, "PE_M_Fan_ExternalStaticPressure"), "0.75"],
      [eKey(elByTag("F-7").id, "PE_M_Fan_AirFlowDesign"), "150"],
      [tKey("grd:ecr2412", "PE_M_Grd_MinFreeArea"), "1.38"],
    ]),
    evidence,
    steps: [],
    receipts: [],
    texts,
    schedules: seedSchedules(texts),
    seq: 1,
  };
}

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
export const resetWork = () => set(initial());

/* ------------------------------------------------------------------ reads */

const baseOf = (key: TargetKey): string => {
  const [kind, id, param] = key.split("|") as [string, string, string];
  if (kind === "t") return TYPES.get(id)?.params[param] ?? "";
  return ELEMENTS.find((e) => e.id === id)?.params[param] ?? "";
};

export const readOf = (s: State, key: TargetKey) => s.written.get(key) ?? baseOf(key);

export interface Row {
  readonly id: string;
  readonly tag: string;
  readonly members: readonly El[];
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
  readonly elements: number;
  readonly beyondRow: number;
  readonly beyondSchedule: number;
  readonly scheduleCount: number;
  readonly scheduleNames: readonly string[];
  readonly typeNames: readonly string[];
}

export interface CellRead {
  readonly field: ComposedField;
  readonly home: CellHome;
  readonly text: string;
  readonly read: string;
  readonly targets: readonly TargetKey[];
  readonly reach: Reach;
  readonly varies: boolean;
  readonly spread: readonly (readonly [value: string, count: number])[];
  readonly staged: {
    readonly by: By;
    readonly open: boolean;
    readonly source?: PdfReading;
    readonly count: number;
  } | null;
  readonly evidence: TargetEvidence | null;
  readonly drift: string | null;
  readonly lock: string | null;
  readonly parts: readonly {
    readonly param: string;
    readonly sep: string;
    readonly cell: CellRead;
  }[];
  readonly unit?: string;
  readonly kind: "text" | "number";
  /** True when the underlying Revit family lacks this firm parameter (void cell). */
  readonly missingOnFamily?: boolean;
}

export const VARIES = "<varies>";
const NO_REACH: Reach = {
  elements: 0,
  beyondRow: 0,
  beyondSchedule: 0,
  scheduleCount: 0,
  scheduleNames: [],
  typeNames: [],
};
const one = (values: readonly string[]) => (new Set(values).size <= 1 ? (values[0] ?? "") : VARIES);
const tally = (values: readonly string[]) =>
  [...Map.groupBy(values, (v) => v)]
    .map(([v, hits]) => [v, hits.length] as const)
    .toSorted((a, b) => b[1] - a[1]);
const symbolOf = (field: ComposedField | undefined) => field?.FormatOptions?.SymbolTypeId ?? "";

/** How many loaded families lack a given firm parameter (for void-cell → Standards handoff). */
export function missingFamilyCountOf(paramName: string): number {
  return PARAM_MISSING_FAMILIES[paramName] ?? 12;
}

export function schedulesTouching(
  s: State,
  elements: readonly El[],
  paramName: string,
): readonly string[] {
  const elIds = new Set(elements.map((e) => e.id));
  const names: string[] = [];
  for (const sch of s.schedules) {
    const showsParam = sch.def.fields.some(
      (f) =>
        f.ParameterName === paramName ||
        f.CombinedParameters?.some((p) => p.ParameterName === paramName),
    );
    if (!showsParam) continue;
    if (rowsOf(sch.def).some((r) => r.members.some((m) => elIds.has(m.id)))) {
      names.push(sch.def.name);
    }
  }
  return names;
}

export function cellOf(s: State, def: ProjectDef, row: Row, field: ComposedField): CellRead {
  const base = {
    field,
    parts: [],
    spread: [],
    varies: false,
    staged: null,
    evidence: null,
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
      evidence: cells.find((c) => c.evidence)?.evidence ?? null,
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
      missingOnFamily: true,
      lock: `${field.ParameterName} is not a shared parameter in this project`,
    };

  const typeIds = [...new Set(row.members.map((el) => el.typeId))];
  const missingOnFamily = typeIds.some((id) =>
    TYPES.get(id)?.missingParams?.includes(field.ParameterName),
  );
  if (missingOnFamily)
    return {
      ...base,
      home: "absent",
      text: "",
      read: "",
      targets: [],
      reach: NO_REACH,
      missingOnFamily: true,
      lock: `${field.ParameterName} is not authored in this family`,
    };

  const targets =
    param.home === "type"
      ? typeIds.map((id) => tKey(id, field.ParameterName))
      : row.members.map((el) => eKey(el.id, field.ParameterName));
  const reads = targets.map((k) => readOf(s, k));
  const shown = targets.map((k, i) => s.staged.get(k)?.value ?? reads[i]!);
  const stagedHits = targets.map((k) => s.staged.get(k)).filter((x) => x !== undefined);
  const evidenceHit = targets.map((k) => s.evidence.get(k)).find((x) => x !== undefined) ?? null;
  const driftHits = targets.filter((k) => s.drift.has(k));

  let reach: Reach = {
    elements: row.members.length,
    beyondRow: 0,
    beyondSchedule: 0,
    scheduleCount: 1,
    scheduleNames: [def.name],
    typeNames: [],
  };
  if (param.home === "type") {
    const all = ELEMENTS.filter((el) => typeIds.includes(el.typeId));
    const listed = new Set(rowsOf(def).flatMap((r) => r.members.map((m) => m.id)));
    const scheduleNames = schedulesTouching(s, all, field.ParameterName);
    reach = {
      elements: all.length,
      beyondRow: all.length - row.members.length,
      beyondSchedule: all.filter((el) => !listed.has(el.id)).length,
      scheduleCount: Math.max(1, scheduleNames.length),
      scheduleNames: scheduleNames.length ? scheduleNames : [def.name],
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
    evidence: evidenceHit,
    drift: driftHits.length ? one(targets.map((k, i) => s.drift.get(k) ?? reads[i]!)) : null,
    lock:
      field.ParameterName === "PE_G___TagInstance" && row.id.startsWith("g:")
        ? "The row is grouped by Tag; open the group to rename one element"
        : null,
    unit: param.unit,
    kind: param.kind,
  };
}

/** Read a single type-target cell directly (used by the Loaded Families lens). */
export function typeCellOf(s: State, typeId: string, paramName: string) {
  const elType = TYPES.get(typeId);
  const param = PARAMS[paramName];
  const missing =
    !param || param.inProject === false || Boolean(elType?.missingParams?.includes(paramName));
  if (missing || !elType) {
    return {
      key: tKey(typeId, paramName),
      text: "",
      read: "",
      missing: true,
      staged: null,
      evidence: null,
      drift: null,
      unit: param?.unit,
      kind: param?.kind ?? ("text" as const),
      elements: ELEMENTS.filter((e) => e.typeId === typeId).length,
      scheduleNames: [] as readonly string[],
    };
  }
  const key = tKey(typeId, paramName);
  const read = readOf(s, key);
  const staged = s.staged.get(key) ?? null;
  const evidence = s.evidence.get(key) ?? null;
  const drift = s.drift.get(key) ?? null;
  const els = ELEMENTS.filter((e) => e.typeId === typeId);
  const scheduleNames = schedulesTouching(s, els, paramName);
  return {
    key,
    text: staged?.value ?? read,
    read,
    missing: false,
    staged,
    evidence,
    drift,
    unit: param.unit,
    kind: param.kind,
    elements: els.length,
    scheduleNames,
  };
}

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
  return param.replace(/^PE_[A-Z]_[^_]*_/, "").replace(/^PE_[A-Z]___/, "");
};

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

export function stage(by: By, says: string, intents: readonly Intent[]): readonly Refused[] {
  const refused: Refused[] = [];
  const next = new Map(state.staged);
  const nextEvidence = new Map(state.evidence);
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
      if (value === readOf(state, key)) next.delete(key);
      else next.set(key, { value, by, source: was?.source });
      const ev = nextEvidence.get(key);
      if (ev) nextEvidence.set(key, { ...ev, value, status: "accepted" });
    }
  }
  if (before.length)
    set({
      ...state,
      staged: next,
      evidence: nextEvidence,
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
  onEvidence?: (ev: TargetEvidence) => TargetEvidence | undefined,
) => {
  const next = new Map(state.staged);
  const nextEvidence = new Map(state.evidence);
  const before: [TargetKey, Staged | undefined][] = [];
  for (const key of keys) {
    const was = state.staged.get(key);
    if (!was) continue;
    before.push([key, was]);
    const now = put(key, was);
    if (now) next.set(key, now);
    else next.delete(key);
    if (onEvidence) {
      const ev = nextEvidence.get(key);
      if (ev) {
        const updated = onEvidence(ev);
        if (updated) nextEvidence.set(key, updated);
        else nextEvidence.delete(key);
      }
    }
  }
  if (before.length)
    set({
      ...state,
      staged: next,
      evidence: nextEvidence,
      steps: [...state.steps, { id: state.seq, by, says, before }],
      seq: state.seq + 1,
    });
};

export const accept = (keys: readonly TargetKey[]) =>
  restep(
    `accepted ${keys.length} of Pea's readings`,
    "human",
    keys,
    (_, was) => ({ ...was, open: false }),
    (ev) => ({ ...ev, status: "accepted" }),
  );

export const unstage = (keys: readonly TargetKey[]) =>
  restep(
    `dropped ${keys.length} staged`,
    "human",
    keys,
    () => undefined,
    (ev) => (ev.status === "committed" ? ev : undefined),
  );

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
  readonly open: readonly TargetKey[];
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

/**
 * Commit reviewed edits. Crucially, target-owned PDF evidence transitions to `status: "committed"`
 * and STAYS attached to the target after commit (Muse insight #4).
 */
export function commit(only?: ReadonlySet<TargetKey>): Receipt {
  const plan = commitPlan(state, only);
  const [written, staged, evidence] = [
    new Map(state.written),
    new Map(state.staged),
    new Map(state.evidence),
  ];
  for (const key of plan.write) {
    const val = staged.get(key)!.value;
    written.set(key, val);
    staged.delete(key);
    const ev = evidence.get(key);
    if (ev) evidence.set(key, { ...ev, value: val, status: "committed" });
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
    evidence,
    steps: [],
    receipts: [receipt, ...state.receipts],
    seq: state.seq + 1,
  });
  return receipt;
}

export function peaReads(doc: string): number {
  const fresh = proposals(doc).filter(
    ([key, st]) => (state.staged.get(key)?.value ?? readOf(state, key)) !== st.value,
  );
  if (!fresh.length) return 0;
  const next = new Map(state.staged);
  const nextEvidence = new Map(state.evidence);
  const before = fresh.map(([key]): [TargetKey, Staged | undefined] => [
    key,
    state.staged.get(key),
  ]);
  for (const [key, st] of fresh) {
    next.set(key, st);
    if (st.source) {
      nextEvidence.set(key, {
        doc: st.source.doc,
        item: st.source.item,
        printed: printedOf(st.source.doc, st.source.item),
        value: st.value,
        confidence: st.source.confidence,
        status: "open",
      });
    }
  }
  const file = PDFS.find((d) => d.id === doc)?.file ?? doc;
  set({
    ...state,
    staged: next,
    evidence: nextEvidence,
    steps: [
      ...state.steps,
      { id: state.seq, by: "pea", says: `read ${fresh.length} values from ${file}`, before },
    ],
    seq: state.seq + 1,
  });
  return fresh.length;
}

export const setText = (path: string, text: string) =>
  set({ ...state, texts: { ...state.texts, [path]: text } });

export const scheduleFor = (s: State, path: string) => s.schedules.find((x) => x.spec === path);
export const planFor = (s: State, path: string): Plan =>
  planOf(s.texts, path, scheduleFor(s, path)?.def, hasParam);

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
