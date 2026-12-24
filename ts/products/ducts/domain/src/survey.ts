import { neutralFansWork } from "@pe/ducts-contract/fans/fans";
import {
  ductsDesign,
  stagedValues,
  workingPhaseOf,
  type DuctsDesign,
} from "@pe/ducts-contract/system-work";
import type { DuctTerminalFlowSource } from "@pe/ducts-contract/duct-systems/ducts-read";
import { type DuctFinding } from "@pe/ducts-contract/duct-systems/ducts-pricing-read";

import { passThrough } from "./pass-through.ts";
import { phased } from "./phases.ts";
import { subjectKey } from "@pe/ducts-contract/finding-key.neutral";
import { byUniqueId, tolerate, type InferredLink } from "./proximity.ts";
import { resolveFlow } from "./calc/inputs.ts";
import { workLayer } from "./input-layers.ts";
import { ROOM_FLOW } from "./room-terminals.ts";
import { elementSubject } from "./work-subject.ts";
import { passiveOf, unitRoles, type EquipmentFlow, type UnitRole } from "./unit-roles.ts";
import type { Capture } from "./capture.ts";
import type { DuctSnapshot } from "./types.ts";
import { elementLabeler } from "./element-label.ts";

interface TerminalFlow {
  cfm: number | null;
  source: DuctTerminalFlowSource | null;
  finding?: "no-flow";
}

export interface Survey {
  snapshot: DuctSnapshot;
  flows: Map<number, TerminalFlow>;
  equipmentFlows: Map<number, EquipmentFlow>;
  fanFlows: Map<string, Map<number, EquipmentFlow>>;
  roles: Map<number, UnitRole>;
  findings: DuctFinding[];
  inferred: InferredLink[];
}

const PERSON = new Set(["open-end", "no-terminal-flow"]);

function noFanFindings(snapshot: DuctSnapshot, passive: ReadonlySet<number>): DuctFinding[] {
  const firstIn = new Map<string, { uniqueId: string }>();
  for (const e of [...snapshot.nodes, ...snapshot.segments].sort(byUniqueId))
    if (e.groupId && !firstIn.has(e.groupId)) firstIn.set(e.groupId, e);
  const firstOf = (group: string) => {
    const first = firstIn.get(group);
    if (!first) throw Error(`Duct group ${group} has no elements in this read`);
    return first;
  };
  return snapshot.groups
    .filter((g) => !g.rootIds.some((id) => !passive.has(id)))
    .map((g) => ({
      id: subjectKey("no-fan", firstOf(g.id)),
      kind: "no-fan",
      elementIds: snapshot.nodes
        .filter((n) => n.groupId === g.id && n.kind === "terminal")
        .map((n) => n.id),
      groupId: g.id,
      note: ((inline) =>
        g.rootIds.length || inline.length
          ? `no duct path to a fan: ${g.id} is fed only by passive ${[...g.rootIds, ...inline].join(", ")}`
          : `no duct path to a fan: ${g.id} has no equipment connected to it`)(
        snapshot.nodes.filter((n) => n.groupId === g.id && n.kind === "equipment").map((n) => n.id),
      ),
      assumed: null,
      clearer: "person" as const,
    }));
}
const ASSUMES = new Set([
  "joined-by-proximity",
  "tap-by-proximity",
  "inline-by-inference",
  "out-of-phase",
]);

const flowFinding = (
  node: DuctSnapshot["nodes"][number],
  name: string,
  invalid: string | undefined,
): DuctFinding => ({
  id: subjectKey("flow:no-flow", node),
  kind: "no-flow",
  elementIds: [node.id],
  note: `${name} has no design flow: ${invalid ?? "no override, no rooms share, no positive Revit flow"}`,
  assumed: null,
  clearer: invalid ? "person" : "pea",
});

const sourceOf = ({ source, ref }: ReturnType<typeof resolveFlow>) =>
  source === "Work"
    ? ref.startsWith(ROOM_FLOW)
      ? (ref as `rooms:${string}`)
      : ("override" as const)
    : ("revit" as const);

const verdictKey = (work: DuctsDesign | null) =>
  Object.entries(work?.assumptions ?? {})
    .flatMap(([key, cell]) => {
      const v = cell.edit?.value;
      return key.startsWith("proximity:") && v?.kind === "verdict" ? [`${key}=${v.verdict}`] : [];
    })
    .sort()
    .concat(`phase=${workingPhaseOf(work) ?? ""}`)
    .join("|");

const cache = new WeakMap<Capture<DuctSnapshot>, Map<string, ReturnType<typeof tolerate>>>();
export function tolerated(snapshot: Capture<DuctSnapshot>, work: DuctsDesign | null) {
  const byVerdicts = cache.get(snapshot) ?? cache.set(snapshot, new Map()).get(snapshot)!;
  const key = verdictKey(work);
  const hit = byVerdicts.get(key);
  if (hit) return hit;
  const inPhase = phased(snapshot, work);
  const t = tolerate(inPhase.snapshot, work);
  const result = inPhase.findings.length
    ? { ...t, findings: [...inPhase.findings, ...t.findings] }
    : t;
  byVerdicts.set(key, result);
  return result;
}
const inline = new WeakMap<DuctSnapshot, Map<string, ReturnType<typeof passThrough>>>();
const last = new WeakMap<Capture<DuctSnapshot>, { work: DuctsDesign | null; survey: Survey }>();

export function survey(snapshot: Capture<DuctSnapshot>, work: DuctsDesign | null): Survey {
  const hit = last.get(snapshot);
  if (hit && hit.work === work) return hit.survey;
  const t = tolerated(snapshot, work);
  const design = work ?? ductsDesign(null, neutralFansWork);
  const layers = { snapshot: t.snapshot, work: workLayer(design) };
  const flowOf = (n: DuctSnapshot["nodes"][number]) => {
    const flow = resolveFlow(n, layers);
    return { cfm: flow.value, source: flow.status === "valid" ? sourceOf(flow) : null };
  };
  const units = new Map(
    t.snapshot.nodes.flatMap((n) =>
      n.kind === "equipment" ? [[n.id, flowOf(n) as EquipmentFlow] as const] : [],
    ),
  );
  const roles = unitRoles(t.snapshot, units, stagedValues(design, design).roles);
  const passive = passiveOf(roles);
  const key = [...passive].join(",");
  const byPassive = inline.get(t.snapshot) ?? inline.set(t.snapshot, new Map()).get(t.snapshot)!;
  const p = byPassive.get(key) ?? byPassive.set(key, passThrough(t.snapshot, passive)).get(key)!;
  const m = p.snapshot;
  const terminals = m.nodes.filter((n) => n.kind === "terminal");
  const flows = new Map(
    terminals.map((n): [number, TerminalFlow] => {
      const flow = flowOf(n);
      return [n.id, flow.cfm === null ? { ...flow, finding: "no-flow" } : flow];
    }),
  );
  const name = elementLabeler(snapshot);
  const noFan = noFanFindings(m, passive);
  const fanFlows = new Map<string, Map<number, EquipmentFlow>>();
  const findings: DuctFinding[] = [
    ...noFan,
    ...p.findings,
    ...t.findings.map((f) => ({
      ...f,
      assumed: ASSUMES.has(f.kind) ? f.note : null,
      clearer: "person" as const,
    })),
    ...terminals.flatMap((n) =>
      flows.get(n.id)?.finding
        ? [flowFinding(n, name(n.id), design.flows[elementSubject(n)]?.invalid)]
        : [],
    ),
    ...m.issues.map((i) => ({
      id: i.id,
      kind: i.kind,
      elementIds: [i.elementId],
      note: i.note,
      assumed: null,
      clearer: PERSON.has(i.kind) ? ("person" as const) : ("route" as const),
    })),
  ];
  const result = {
    snapshot: m,
    flows,
    equipmentFlows: units,
    fanFlows,
    roles,
    findings,
    inferred: t.links,
  };

  last.set(snapshot, { work, survey: result });
  return result;
}

export function unitFlowIn(
  surveyed: Pick<Survey, "equipmentFlows" | "fanFlows">,
  unit: number,
  groups: readonly string[] | null,
): EquipmentFlow {
  const flow = surveyed.equipmentFlows.get(unit) ?? { cfm: null, source: null };
  if (!groups || (flow.cfm != null && flow.source !== "derived")) return flow;
  const there = groups.flatMap((g) => {
    const f = surveyed.fanFlows.get(g)?.get(unit);
    return f?.source === "derived" && f.cfm != null ? [f] : [];
  });
  return there.length
    ? {
        cfm: there.reduce((a, f) => a + f.cfm!, 0),
        source: "derived",
        grilles: there.reduce((a, f) => a + (f.grilles ?? 0), 0),
      }
    : { cfm: null, source: null };
}

export const unitFlowsIn = (
  surveyed: Pick<Survey, "equipmentFlows" | "fanFlows">,
  groups: readonly string[] | null,
): Map<number, EquipmentFlow> =>
  new Map([...surveyed.equipmentFlows.keys()].map((id) => [id, unitFlowIn(surveyed, id, groups)]));
