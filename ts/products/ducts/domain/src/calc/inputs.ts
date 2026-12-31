import type { ElementAddress } from "../element-label.ts";
import { elementSubject } from "../work-subject.ts";
import {
  collectCriteria,
  ductsInputsSchema,
  criteriaCellOf,
  type DuctsCriteriaCell,
} from "@pe/ducts/contract/duct-inputs";
import {
  resolveValue,
  type ValueCell,
  type ValueLayers,
  type ValueSource,
} from "@pe/host-contracts/agent/work-value";
import type { FanWriteCell } from "@pe/ducts/contract/work-cells.neutral";
import type { Immutable } from "@pe/host-contracts/agent/immutable";
import type {
  DuctsCriteriaLayer,
  DuctsFirm,
  DuctsInputs,
  Resolved,
} from "@pe/ducts/contract/duct-inputs";
import type { Author } from "@pe/host-contracts/agent/author";
import { DUCT_UNIT_KINDS, type DuctUnitKind } from "@pe/ducts/contract/vocabulary.neutral";
import { catalogLinkKey, catalogLoss, type Catalogs } from "../catalog.ts";
import type { SourcedValue } from "@pe/host-contracts/agent/work-value";
import { endOf, pairKey, subjectKey, subjectsOf } from "@pe/ducts/contract/finding-key.neutral";
import { connectorKey } from "../kernel/inferred-joins.ts";
import { ENCOUNTER_KEY, type EncounterRuling } from "../encounter-ruling.ts";
import { REVIT_FLOW_SLOT, slotFlowOf } from "../kernel/terminal-flow.ts";
import { suggestKind, suggestRole } from "../roster.ts";
import type { CalcSnapshot } from "../input-snapshot.ts";

type Node = CalcSnapshot["nodes"][number];

export interface WorkCell<T> {
  value: T;
  by: Author;
  ref: string;
  version?: string | number;
}
type InvalidCell = { invalid: string; ref: string };
type Cells<T> = Readonly<Record<string, WorkCell<T> | InvalidCell>>;
export interface WorkLayer {
  flows?: Cells<number>;
  terminalDrops?: Cells<number>;
  componentDrops?: Cells<number>;
  ratedEsp?: Cells<number>;
  equipmentFlows?: Cells<number>;
  roles?: Cells<"fan" | "passive">;
  kinds?: Cells<DuctUnitKind>;
  criteria?: DuctsCriteriaLayer;
  criteriaMeta?: Partial<
    Record<DuctsCriteriaCell, Pick<WorkCell<unknown>, "by" | "ref" | "version"> | InvalidCell>
  >;
  rules?: Cells<string>;
  ruleAssignments?: Cells<string>;
  catalogs?: Cells<string>;
  assumptions?: Cells<{ kind: string; verdict?: string; inWg?: number }>;
}

function staged<T>(cell: WorkCell<T> | InvalidCell | undefined): ValueCell<T>;
function staged<T, V>(
  cell: WorkCell<T> | InvalidCell | undefined,
  value: (v: T) => V | null | undefined,
): ValueCell<V>;
function staged<T>(
  cell: WorkCell<T> | InvalidCell | undefined,
  value: (v: T) => unknown = (v) => v,
): ValueCell<unknown> {
  if (cell && "invalid" in cell)
    return { value: null, invalid: cell.invalid, author: null, ref: cell.ref };
  return {
    value: cell ? value(cell.value) : undefined,
    author: cell?.by ?? null,
    ref: cell?.ref,
    ...(cell?.version == null ? {} : { version: cell.version }),
  };
}
const authored = <T>(
  layer: WorkLayer | null | undefined,
  cell: DuctsCriteriaCell,
  value: T | undefined,
): ValueCell<T> => {
  const meta = layer?.criteriaMeta?.[cell];
  return meta && "invalid" in meta
    ? { value: null, invalid: meta.invalid, author: null, ref: meta.ref }
    : {
        value,
        author: meta?.by ?? null,
        ref: meta?.ref ?? `work:duct-systems/${cell}`,
        ...(meta?.version == null ? {} : { version: meta.version }),
      };
};
export const observed = <T>(
  tier: string,
  at: string | number,
  value: T | null | undefined,
  version?: string | number,
): ValueCell<T> => ({
  value,
  author: null,
  ref: `${tier}:${at}`,
  ...(version == null ? {} : { version }),
});

const STORE = "_PE_DuctLosses";

type FlowReceipt = { cfm: number; parameter?: string | null };
export interface StoreLayer {
  rules?: Readonly<Record<string, { table?: string | null }>>;
  terminals?: Readonly<Record<string, { inWg: number }>>;
  terminalFlows?: Readonly<Record<string, FlowReceipt>>;
  equipmentFlows?: Readonly<Record<string, FlowReceipt>>;
}

export interface InputLayers {
  terminalFlow?: { slot: string; ref: string };
  snapshot: CalcSnapshot;
  run?: WorkLayer | null;
  work?: WorkLayer | null;
  firm: DuctsFirm;
  catalogs?: Catalogs;
  versions?: Partial<Record<ValueSource, string | number>>;
}

const factOf = (n: Immutable<Node>, key: string) =>
  n.facts.find((f) => f.key === key)?.value ?? null;
const positive = (v: number | null | undefined) => (v != null && v > 0 ? v : null);

type Slots = CalcSnapshot["slots"];
const written = (
  at: string,
  read: number | null | undefined,
  wrote: number | undefined,
  unit: string,
) => {
  const live = wrote == null ? positive(read) : (read ?? null);
  return { at, wrote, unit, live };
};
const writtenFlow = (at: string, read: number | null, receipt: FlowReceipt | undefined) =>
  written(at, read, receipt && receipt.parameter === at ? receipt.cfm : undefined, "cfm");
const WRITTEN = {
  componentDrops: null,
  flows: (n: Immutable<Node>, slots: Immutable<Slots>, store: Immutable<StoreLayer>) =>
    writtenFlow(
      slots.terminalFlow,
      slotFlowOf(n, slots.terminalFlow).cfm,
      store.terminalFlows?.[n.uniqueId],
    ),
  terminalDrops: (n: Immutable<Node>, slots: Immutable<Slots>, store: Immutable<StoreLayer>) => {
    const drop = n.terminalDrop;
    const wrote = store.terminals?.[n.uniqueId]?.inWg;
    if (
      wrote == null &&
      drop?.catalogDropInWg == null &&
      drop?.connectorLossMethod === "SpecificLoss"
    )
      return written(
        "Connector.AssignedPressureDrop",
        drop.assignedPressureDropInWg,
        undefined,
        "in-wg",
      );
    return written(slots.terminalDrop, drop?.catalogDropInWg, wrote, "in-wg");
  },
  equipmentFlows: (n: Immutable<Node>, slots: Immutable<Slots>, store: Immutable<StoreLayer>) => {
    const requested = writtenFlow(
      slots.fanFlow,
      factOf(n, "fanFlow"),
      store.equipmentFlows?.[n.uniqueId],
    );
    const alternative = factOf(n, "slot:Air Flow");
    return requested.wrote == null && requested.live == null && alternative != null
      ? writtenFlow("Air Flow", alternative, undefined)
      : requested;
  },
} satisfies Record<FanWriteCell, unknown>;
export function modelValue(
  snapshot: Immutable<Pick<CalcSnapshot, "nodes" | "slots"> & { store?: StoreLayer | null }>,
  cell: string,
  uniqueId: string,
): unknown {
  const node = snapshot.nodes.find((n) => n.uniqueId === uniqueId);
  if (!node) return undefined;
  const { slots, store } = snapshot;
  const drop = (inWg: number | null) => (inWg === null ? null : { inWg });
  switch (cell) {
    case "flows":
    case "equipmentFlows":
      return WRITTEN[cell](node, slots, store ?? {}).live;
    case "terminalDrops":
      return drop(WRITTEN.terminalDrops(node, slots, store ?? {}).live);
    case "componentDrops":
      return drop(factOf(node, "pressureDrop"));
    case "ratedEsp":
      return drop(slots.ratedEsp ? factOf(node, "ratedStatic") : null);
    case "roles":
      return { role: suggestRole(node, suggestKind(node).kind) };
    default:
      return undefined;
  }
}
type Drifting = {
  [K in FanWriteCell]: (typeof WRITTEN)[K] extends null ? never : K;
}[FanWriteCell];

export type ReceiptDrift =
  | { readonly drift: false }
  | { readonly drift: true; readonly note: string };

export function receiptDrift(
  snapshot: Immutable<Pick<CalcSnapshot, "nodes" | "slots"> & { store?: StoreLayer | null }>,
  segment: Drifting,
  id: number,
): ReceiptDrift | null {
  const node = snapshot.nodes.find((n) => n.id === id);
  if (!node) return null;
  const { at, live, wrote, unit } = WRITTEN[segment](node, snapshot.slots, snapshot.store ?? {});
  if (wrote == null) return null;
  if (live == null)
    return { drift: true, note: `Pe wrote ${wrote} ${unit} to ${at}, which no longer reads` };
  const tolerance =
    segment === "flows" &&
    at === REVIT_FLOW_SLOT &&
    node.flowParameter !== at &&
    !node.facts.some((f) => f.key === `slot:${at}`)
      ? 0.5e-3 * node.connectors.filter((c) => c.flowCfm != null).length
      : 0.5e-4;
  return Math.abs(live - wrote) <= tolerance + 1e-9
    ? { drift: false }
    : { drift: true, note: `Changed in Revit since Pe wrote ${wrote} ${unit}` };
}

type Keyed = ReadonlyMap<number, { readonly uniqueId: string }>;
const keyedAt = (elements: Keyed, id: number, on: string) => {
  const element = elements.get(id);
  if (!element)
    throw Error(`Element ${id} is not in this read, so nothing can be ruled on it (${on})`);
  return element;
};
const endAt = (elements: Keyed, end: string, on = end) => {
  const [id, connector] = end.split(":").map(Number);
  return endOf(keyedAt(elements, id!, on), connector);
};
const pairAt = (kind: string, elements: Keyed, [a, b]: readonly [string, string]) => {
  const on = `${kind} ${a} to ${b}`;
  return pairKey(kind, endAt(elements, a, on), endAt(elements, b, on));
};
export const JOIN_KEY = (elements: Keyed, pair: readonly [string, string]) =>
  pairAt("join", elements, pair);
const COMPONENT_DROP = "component-drop:";
const PROPOSED = "proposed:";
export const PROPOSED_KEY = (elements: Keyed, pair: readonly [string, string], toward: string) =>
  `${pairAt("proposed", elements, pair)}>${toward === "straight" ? toward : endAt(elements, toward, `proposed ${pair.join(" to ")} toward ${toward}`)}`;
export const FITTING_DROP_CELL = (key: string) => `${COMPONENT_DROP}${key}`;
export const END_KEY = (elements: Keyed, end: { elementId: number; connector: number }) =>
  subjectKey(
    "open-end",
    keyedAt(elements, end.elementId, `open-end ${end.elementId}:${end.connector}`),
    end.connector,
  );

function familyPlaceholders(snapshot: Pick<CalcSnapshot, "nodes">) {
  const values = new Map<string, (number | null)[]>();
  for (const n of snapshot.nodes)
    if (n.family && n.kind === "accessory")
      values.set(n.family, [...(values.get(n.family) ?? []), factOf(n, "pressureDrop")]);
  return new Map(
    [...values].flatMap(([family, vs]) =>
      vs.length > 1 && vs[0] != null && vs.every((v) => v === vs[0])
        ? [[family, { inWg: vs[0], count: vs.length }] as const]
        : [],
    ),
  );
}
const placeholderOf = (placeholders: ReturnType<typeof familyPlaceholders>, n: Node) =>
  n.family && n.kind === "accessory" && positive(factOf(n, "pressureDrop")) != null
    ? placeholders.get(n.family)
    : undefined;

export function resolveCriteria(
  work: WorkLayer | null | undefined,
  firm: DuctsFirm,
  run?: WorkLayer | null,
  versions?: InputLayers["versions"],
): DuctsInputs["criteria"] {
  return collectCriteria(ductsInputsSchema.shape.criteria, (cell, { layer: [key, side], unit }) => {
    const read = (layer?: DuctsCriteriaLayer) => {
      const value = layer?.[key];
      return typeof value === "object" ? value[side!] : value;
    };
    const tier = firm.served?.[cell] ?? "firm";
    const result = resolveValue(
      {
        run: authored(run, cell, read(run?.criteria)),
        Work: authored(work, cell, read(work?.criteria)),
        [tier]: observed(
          tier,
          cell,
          read(firm.criteria),
          tier === "firm" ? firm.version : undefined,
        ),
      },
      unit ?? null,
    );
    if (result.status !== "valid") throw new Error(`Invalid ducts criterion from ${result.source}`);
    return { ...result, version: result.version ?? versions?.[result.source] ?? null };
  });
}

const picker =
  (versions: InputLayers["versions"]) =>
  <T>(
    values: ValueLayers<T>,
    units: string | null = null,
    valid: (value: T) => boolean = (value) =>
      typeof value !== "number" || (Number.isFinite(value) && value >= 0),
  ): Resolved<T> =>
    resolveValue(
      Object.fromEntries(
        Object.entries(values).map(([source, cell]) => [
          source,
          { ...cell, version: cell.version ?? versions?.[source as ValueSource] },
        ]),
      ),
      units,
      valid,
    );

export function resolveFlow(
  n: Immutable<Node>,
  {
    snapshot,
    work,
    run,
    terminalFlow,
    versions,
  }: Pick<InputLayers, "work" | "run" | "terminalFlow" | "versions"> & {
    snapshot: Immutable<Pick<CalcSnapshot, "slots"> & { store?: StoreLayer | null }>;
  },
): Resolved<number> {
  const cell = n.kind === "terminal" ? "flows" : "equipmentFlows";
  const slots = terminalFlow
    ? { ...snapshot.slots, terminalFlow: terminalFlow.slot }
    : snapshot.slots;
  const { at, live } = WRITTEN[cell](n, slots, snapshot.store ?? {});
  const ref = (cell === "flows" && terminalFlow?.ref) || at;
  const key = elementSubject(n);
  return picker(versions)(
    {
      run: staged(run?.[cell]?.[key]),
      Work: staged(work?.[cell]?.[key]),
      model: observed("model", `${n.id}/${ref}`, live),
    },
    "cfm",
  );
}

export function resolveInputs(layers: InputLayers): DuctsInputs {
  const { snapshot, firm, catalogs } = layers;
  const work = layers.work ?? {};
  const run = layers.run ?? {};
  const pick = picker(layers.versions);
  const store: StoreLayer = layers.snapshot.store ?? {};
  const slots: Slots = layers.terminalFlow
    ? { ...snapshot.slots, terminalFlow: layers.terminalFlow.slot }
    : snapshot.slots;

  const criteria = resolveCriteria(work, firm, run, layers.versions);
  const typedDropOf = (key: string, family: string | null | undefined): ValueCell<number> =>
    work.componentDrops?.[key]
      ? staged(work.componentDrops[key])
      : staged(family ? work.assumptions?.[`component-drop:${family}`] : undefined, (a) => a.inWg);

  const terminals: DuctsInputs["terminals"] = {};
  const units: DuctsInputs["units"] = {};
  const components: DuctsInputs["components"] = {};
  const placeholders = familyPlaceholders(snapshot);
  for (const n of snapshot.nodes) {
    const id = String(n.id),
      key = elementSubject(n);
    if (n.kind === "terminal") {
      const cfm = resolveFlow(n, layers);
      const dropCell = criteriaCellOf("terminalDropInWg")!;
      const tables = Object.fromEntries(
        Object.entries(work.catalogs ?? {}).flatMap(([k, c]) =>
          "value" in c ? [[k, { table: c.value }]] : [],
        ),
      );
      const parameter = WRITTEN.terminalDrops(n, slots, store);
      const catalog =
        parameter.wrote == null && catalogs && Object.keys(catalogs).length
          ? catalogLoss(n, cfm.value, catalogs, tables)
          : null;
      const model = observed("model", `${id}/${parameter.at}`, parameter.live);
      const served = firm.served?.terminalDropInWg ?? "firm";
      const catalogRung =
        catalog?.dp != null
          ? { [catalog.tier]: observed(catalog.tier, `${id}/${catalog.table}`, catalog.dp) }
          : null;
      const fallbackRung = {
        model,
        [served]: observed(served, dropCell, firm.criteria.terminalDropInWg, firm.version),
      };
      const drop = pick(
        {
          run: run.terminalDrops?.[key]
            ? staged(run.terminalDrops[key])
            : authored(run, dropCell, run.criteria?.terminalDropInWg),
          Work: work.terminalDrops?.[key]
            ? staged(work.terminalDrops[key])
            : authored(work, dropCell, work.criteria?.terminalDropInWg),
          ...(parameter.wrote != null ? { model } : (catalogRung ?? fallbackRung)),
        },
        "in-wg",
      );
      terminals[id] = { cfm, drop };
    } else if (n.kind === "equipment") {
      const kindKey = catalogLinkKey(n.family, n.type);
      const suggestion = suggestKind(n);
      const kind = pick<DuctUnitKind>(
        {
          run: staged(run.kinds?.[kindKey]),
          Work: staged(work.kinds?.[kindKey]),
          default: observed("default", `${id}/${suggestion.ref}`, suggestion.kind),
        },
        null,
        isKind,
      );
      const role = pick<"fan" | "passive">(
        {
          run: staged(run.roles?.[key]),
          Work: staged(work.roles?.[key]),
          default: observed("default", `${id}/name`, suggestRole(n, kind.value ?? suggestion.kind)),
        },
        null,
        isRole,
      );
      if (kind.value === "other" && role.value === "passive" && n.connectors.length === 2) {
        components[id] = {
          drop: pick(
            {
              run: staged(run.componentDrops?.[key]),
              Work: typedDropOf(key, n.family),
              model: observed(
                "model",
                `${id}/${slots.componentDrop}`,
                positive(factOf(n, "pressureDrop")),
              ),
            },
            "in-wg",
          ),
        };
        continue;
      }
      const cfm = resolveFlow(n, layers);
      const esp = pick(
        {
          run: staged(run.ratedEsp?.[key]),
          Work: staged(work.ratedEsp?.[key]),
          model: observed(
            "model",
            snapshot.slots.ratedEsp ?? "",
            snapshot.slots.ratedEsp ? factOf(n, "ratedStatic") : null,
          ),
        },
        "in-wg",
      );
      units[id] = { kind, role, cfm, esp };
      if (work.componentDrops?.[key] || run.componentDrops?.[key])
        components[id] = {
          drop: pick(
            { run: staged(run.componentDrops?.[key]), Work: staged(work.componentDrops?.[key]) },
            "in-wg",
          ),
        };
    } else {
      const typed = work.componentDrops?.[key];
      const familyCell = n.family ? work.assumptions?.[`component-drop:${n.family}`] : undefined;
      const family =
        familyCell && ("invalid" in familyCell || familyCell.value.inWg != null)
          ? familyCell
          : undefined;
      const stated = n.kind === "accessory" ? positive(factOf(n, "pressureDrop")) : null;
      const placeholder = placeholderOf(placeholders, n);
      if (
        typed != null ||
        family != null ||
        stated != null ||
        placeholder ||
        run.componentDrops?.[key]
      ) {
        const resolved = pick(
          {
            run: staged(run.componentDrops?.[key]),
            Work: typedDropOf(key, n.family),
            model: observed("model", `${id}/${slots.componentDrop}`, placeholder ? null : stated),
          },
          "in-wg",
        );
        components[id] = {
          drop:
            resolved.status === "missing" && placeholder
              ? {
                  status: "invalid",
                  value: null,
                  source: "model",
                  author: null,
                  version: null,
                  units: resolved.units,
                  ref: `family placeholder ${placeholder.inWg} on ${placeholder.count}`,
                }
              : resolved,
        };
      }
    }
  }

  for (const seg of snapshot.segments) {
    const at = elementSubject(seg);
    if (work.componentDrops?.[at] || run.componentDrops?.[at])
      components[String(seg.id)] = {
        drop: pick(
          { run: staged(run.componentDrops?.[at]), Work: staged(work.componentDrops?.[at]) },
          "in-wg",
        ),
      };
  }

  const verdictOf = (a: { kind: string; verdict?: string }) =>
    a.kind === "verdict" ? a.verdict : null;
  const verdictAt = (key: string) =>
    resolveValue({
      run: staged(run.assumptions?.[key], verdictOf),
      Work: staged(work.assumptions?.[key], verdictOf),
    }).value;
  const idOf = new Map([...snapshot.nodes, ...snapshot.segments].map((e) => [e.uniqueId, e.id]));
  const sessionEnd = ({ uniqueId, connector }: ReturnType<typeof subjectsOf>[number]) => {
    const elementId = idOf.get(uniqueId);
    return elementId === undefined ? [] : [{ elementId, connector }];
  };
  const handleOf = (end: { elementId: number; connector: number | null }) =>
    end.connector == null ? String(end.elementId) : connectorKey(end.elementId, end.connector);
  const joins: DuctsInputs["rulings"]["joins"] = [];
  const ends: DuctsInputs["rulings"]["ends"] = [];
  const keys = new Set([
    ...Object.keys(run.assumptions ?? {}),
    ...Object.keys(work.assumptions ?? {}),
  ]);
  for (const key of keys) {
    const verdict = verdictAt(key);
    if (!verdict) continue;
    const join = subjectsOf("join", key).flatMap(sessionEnd);
    const [end] = subjectsOf("open-end", key).flatMap(sessionEnd);
    if (join.length === 2) {
      if (verdict === "connect" || verdict === "ignore")
        joins.push({
          pair: [handleOf(join[0]!), handleOf(join[1]!)],
          verdict: verdict === "connect" ? "accept" : "reject",
        });
    } else if (end?.connector != null && verdict === "capped")
      ends.push({ end: { elementId: end.elementId, connector: end.connector }, verdict: "capped" });
  }

  const tables: DuctsInputs["tables"] = {};
  for (const key of new Set([
    ...Object.keys(run.rules ?? {}),
    ...Object.keys(work.rules ?? {}),
    ...Object.keys(store.rules ?? {}),
  ])) {
    const value = pick({
      run: staged(run.rules?.[key]),
      Work: staged(work.rules?.[key]),
      "model-store": observed("model-store", `${key}/${STORE}`, store.rules?.[key]?.table),
    });
    if (value.status === "valid") tables[key] = value;
  }
  const assignments: DuctsInputs["assignments"] = {};
  for (const family of new Set([
    ...Object.keys(run.ruleAssignments ?? {}),
    ...Object.keys(work.ruleAssignments ?? {}),
  ])) {
    const value = pick({
      run: staged(run.ruleAssignments?.[family]),
      Work: staged(work.ruleAssignments?.[family]),
    });
    if (value.status === "valid") assignments[family] = value;
  }
  const fittingDrops: DuctsInputs["fittingDrops"] = {};
  for (const key of new Set([
    ...Object.keys(run.assumptions ?? {}),
    ...Object.keys(work.assumptions ?? {}),
  ])) {
    if (!key.startsWith(`${COMPONENT_DROP}${PROPOSED}`)) continue;
    const value = pick(
      {
        run: staged(run.assumptions?.[key], (a) => a.inWg),
        Work: staged(work.assumptions?.[key], (a) => a.inWg),
      },
      "in-wg",
    );
    if (value.status === "valid") fittingDrops[key.slice(COMPONENT_DROP.length)] = value;
  }

  return {
    terminals,
    units,
    components,
    rulings: { joins, ends },
    criteria,
    tables,
    assignments,
    fittingDrops,
  };
}

export const sourced = (r: Resolved<number> | undefined): SourcedValue<number> =>
  r ?? {
    status: "missing",
    value: null,
    source: "none",
    author: null,
    ref: null,
    version: null,
    units: null,
  };

export function encounterRulings(layers: Pick<InputLayers, "run" | "work">): EncounterRuling[] {
  const [run, work] = [layers.run?.assumptions, layers.work?.assumptions];
  const verdict = (v: { verdict?: string }): EncounterRuling["verdict"] | null =>
    v.verdict === "connect" ? "accepted" : v.verdict === "ignore" ? "refused" : null;
  return Object.keys({ ...work, ...run }).flatMap((key): EncounterRuling[] => {
    const [subject] = subjectsOf("encounter", key);
    if (subject?.connector == null) return [];
    const at = { uniqueId: subject.uniqueId, connector: subject.connector };
    if (ENCOUNTER_KEY(at) !== key) return [];
    const r = resolveValue({
      run: staged(run?.[key], verdict),
      Work: staged(work?.[key], verdict),
    });
    return r.status === "valid" && r.author && r.ref
      ? [{ at, verdict: r.value, by: r.author, ref: r.ref }]
      : [];
  });
}

const isKind = (v: string | undefined): v is DuctUnitKind =>
  DUCT_UNIT_KINDS.some((kind) => kind === v);
const isRole = (v: string | undefined): v is "fan" | "passive" => v === "fan" || v === "passive";

export const terminalCfmOf = (inputs: DuctsInputs, elementId: number): number | null =>
  inputs.terminals[String(elementId)]?.cfm.value ?? null;

export function scopeInputs(
  inputs: DuctsInputs,
  ids: ReadonlySet<number>,
  at: (id: number) => ElementAddress,
): DuctsInputs {
  const within = <T>(record: Readonly<Record<string, T>>) =>
    Object.fromEntries(
      Object.entries(record)
        .filter(([id]) => ids.has(Number(id)))
        .map(([id, row]) => [id, { ...at(Number(id)), ...row }]),
    );
  const reaches = (end: string) => ids.has(Number(end.split(":")[0]));
  return {
    ...inputs,
    terminals: within(inputs.terminals),
    units: within(inputs.units),
    components: within(inputs.components),
    rulings: {
      joins: inputs.rulings.joins.filter((j) => j.pair.some(reaches)),
      ends: inputs.rulings.ends.filter((e) => ids.has(e.end.elementId)),
    },
  };
}
