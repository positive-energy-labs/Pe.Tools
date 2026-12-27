import { elementSubject } from "./work-subject.ts";
import {
  DUCTS_CRITERIA_CELLS,
  DUCTS_DEFAULT_CRITERIA,
  type DuctsCriteriaCell,
  type DuctsFirm,
  type DuctsInputs,
} from "@pe/ducts-contract/duct-inputs";
import type { DuctUnitKind } from "@pe/ducts-contract/vocabulary.neutral";
import { catalogLinkKey } from "./catalog.ts";
import type { DuctSnapshot } from "./types.ts";
import type { CalcSnapshot } from "./input-snapshot.ts";
import { coverageOf } from "./calc/coverage.ts";
import {
  END_KEY,
  FITTING_DROP_CELL,
  JOIN_KEY,
  resolveInputs,
  type WorkCell,
  type WorkLayer,
} from "./calc/inputs.ts";

export const TEST_WALK: NonNullable<DuctSnapshot["walk"]> = {
  startId: 0,
  hops: 0,
  elementsReached: 0,
  openEnds: 0,
  candidates: [],
  truncated: false,
  elapsedMs: 0,
  uncoveredPeers: [],
};

export const TEST_COVERAGE = coverageOf({ nodes: [], segments: [], walk: TEST_WALK }, new Set());

export const cell = <T>(
  value: T,
  by: WorkCell<T>["by"] = "human",
  ref = "work:test",
): WorkCell<T> => ({
  value,
  by,
  ref,
});
export const stamped = (
  criteria: NonNullable<WorkLayer["criteria"]>,
): Pick<WorkLayer, "criteria" | "criteriaMeta"> => ({
  criteria,
  criteriaMeta: Object.fromEntries(
    Object.entries(DUCTS_CRITERIA_CELLS).flatMap(
      ([
        name,
        {
          layer: [key, side],
        },
      ]) => {
        const at = (criteria as Record<string, unknown>)[key];
        const value = side ? (at as Record<string, unknown> | undefined)?.[side] : at;
        return value === undefined
          ? []
          : [[name as DuctsCriteriaCell, { by: "human", ref: "work:test" }] as const];
      },
    ),
  ),
});

export const TEST_SLOTS: DuctSnapshot["slots"] = {
  requiredEsp: "",
  fanFlow: "",
  componentDrop: "",
  terminalDrop: "PE_M_Grd_ExternalStaticPressure",
  fittingCoefficient: "",
  terminalFlow: "",
  label: "",
};

export const TEST_FIRM: DuctsFirm = {
  version: "test",
  criteria: structuredClone(DUCTS_DEFAULT_CRITERIA),
};

export interface InputsShorthand {
  endCfm?: Readonly<Record<number, number>>;
  drops?: Readonly<Record<number, number>>;
  fittingDrops?: Readonly<Record<string, number>>;
  assignments?: Readonly<Record<string, string>>;
  rulings?: readonly { pair: readonly [string, string]; verdict: "accept" | "reject" }[];
  endRulings?: readonly { end: { elementId: number; connector: number }; verdict: "capped" }[];
  slot?: string;
  splitPolicy?: "even" | "proportional";
  terminalDropInWg?: number;
  allowanceInWg?: { supply?: number; return?: number };
  kinds?: Readonly<Record<number, DuctUnitKind>>;
  roles?: Readonly<Record<number, "fan" | "passive">>;
  choices?: Readonly<Record<string, string>>;
  firm?: DuctsFirm;
}

export function inputsFor(snapshot: CalcSnapshot, s: InputsShorthand = {}): DuctsInputs {
  const elements = new Map([...snapshot.nodes, ...snapshot.segments].map((e) => [e.id, e]));
  const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));
  type Cells<K extends Exclude<keyof WorkLayer, "criteria" | "criteriaMeta">> = Record<
    string,
    NonNullable<WorkLayer[K]>[string]
  >;
  const flows: Cells<"flows"> = {};
  const equipmentFlows: Cells<"equipmentFlows"> = {};
  const terminalDrops: Cells<"terminalDrops"> = {};
  const componentDrops: Cells<"componentDrops"> = {};
  const roles: Cells<"roles"> = {};
  const kinds: Cells<"kinds"> = {};
  const assumptions: Cells<"assumptions"> = {};
  const work: WorkLayer = {
    flows,
    equipmentFlows,
    terminalDrops,
    componentDrops,
    roles,
    kinds,
    assumptions,
    rules: Object.fromEntries(
      Object.entries(s.choices ?? {}).map(([k, table]) => [k, cell(table)]),
    ),
    ruleAssignments: Object.fromEntries(
      Object.entries(s.assignments ?? {}).map(([family, rule]) => [family, cell(rule)]),
    ),
    ...stamped({
      ...(s.splitPolicy ? { splitPolicy: s.splitPolicy } : {}),
      ...(s.terminalDropInWg != null ? { terminalDropInWg: s.terminalDropInWg } : {}),
      ...(s.allowanceInWg
        ? {
            allowanceInWg: {
              supply: s.allowanceInWg.supply ?? 0,
              return: s.allowanceInWg.return ?? 0,
            },
          }
        : {}),
    }),
  };
  for (const [key, inWg] of Object.entries(s.fittingDrops ?? {}))
    assumptions[FITTING_DROP_CELL(key)] = cell({ kind: "component-drop", inWg });
  for (const [id, cfm] of Object.entries(s.endCfm ?? {}))
    (byId.get(Number(id))?.kind === "equipment" ? equipmentFlows : flows)[
      elementSubject(byId.get(Number(id))!)
    ] = cell(cfm);
  for (const [id, inWg] of Object.entries(s.drops ?? {}))
    (byId.get(Number(id))?.kind === "terminal" ? terminalDrops : componentDrops)[
      elementSubject([...snapshot.nodes, ...snapshot.segments].find((e) => e.id === Number(id))!)
    ] = cell(inWg);
  for (const r of s.rulings ?? [])
    assumptions[JOIN_KEY(elements, r.pair)] = cell({
      kind: "verdict",
      verdict: r.verdict === "accept" ? "connect" : "ignore",
    });
  for (const r of s.endRulings ?? [])
    assumptions[END_KEY(elements, r.end)] = cell({ kind: "verdict", verdict: "capped" });
  for (const [id, role] of Object.entries(s.roles ?? {}))
    roles[elementSubject(byId.get(Number(id))!)] = cell(role);
  for (const [id, kind] of Object.entries(s.kinds ?? {})) {
    const n = byId.get(Number(id));
    if (n) kinds[catalogLinkKey(n.family, n.type)] = cell<DuctUnitKind>(kind);
  }
  const snap = s.slot
    ? { ...snapshot, slots: { ...snapshot.slots, terminalFlow: s.slot } }
    : snapshot;
  return resolveInputs({ snapshot: snap, work, firm: s.firm ?? TEST_FIRM });
}

export const withPeersRead = <S extends CalcSnapshot>(snapshot: S): S =>
  snapshot.walk ? { ...snapshot, walk: { ...snapshot.walk, uncoveredPeers: [] } } : snapshot;

export const withAssumedVacantUnresolved = <S extends CalcSnapshot>(snapshot: S): S => ({
  ...snapshot,
  nodes: snapshot.nodes.map((n) => ({
    ...n,
    connectors: n.connectors.map((c) =>
      c.peer.kind === "unresolved" ? { ...c, peer: { kind: "vacant" as const } } : c,
    ),
  })),
  segments: snapshot.segments.map((s) => ({
    ...s,
    connectors: s.connectors.map((c) =>
      c.peer.kind === "unresolved" ? { ...c, peer: { kind: "vacant" as const } } : c,
    ),
  })),
});

export const withFamilyFlipped = <S extends CalcSnapshot>(snapshot: S, unitId: number): S => ({
  ...snapshot,
  nodes: snapshot.nodes.map((n) =>
    n.id !== unitId
      ? n
      : {
          ...n,
          connectors: n.connectors.map((c) => ({
            ...c,
            direction: c.direction === "in" ? "out" : c.direction === "out" ? "in" : c.direction,
          })),
        },
  ),
});
