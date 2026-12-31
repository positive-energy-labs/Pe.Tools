import type { Immutable } from "@pe/host-contracts/agent/immutable";
import type { DuctUnitKind } from "@pe/ducts/contract/vocabulary.neutral";
import type { DuctSnapshot } from "./types.ts";

export interface FanPort {
  unitId: number;
  portIndex: number;
  tag: string;
  side: "supply" | "return" | "exhaust" | "outdoor";
  kind: DuctUnitKind;
  source: "base-equipment" | "ruling" | "heuristic";
  inletPortIndex?: number;
}

export interface RosterRuling {
  unitId: number;
  portIndex: number;
  decision: "fan" | "not-fan";
  side?: FanPort["side"];
  at: string;
}

export interface Roster {
  fans: FanPort[];
  suggestions: FanPort[];
}

export type RosterSnapshot = Pick<DuctSnapshot, "nodes"> & Partial<Pick<DuctSnapshot, "systems">>;
type Node = DuctSnapshot["nodes"][number];
type Port = Node["connectors"][number];
const key = (port: Pick<FanPort, "unitId" | "portIndex">) => `${port.unitId}:${port.portIndex}`;
const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const name = (node: Immutable<Node>) => words(`${node.family ?? ""} ${node.type ?? ""}`);
const passiveName = (node: Immutable<Node>) =>
  /\b(filter|chassis|silencer|heater|damper)\b/.test(name(node));

function nameKind(node: Immutable<Node>): FanPort["kind"] | null {
  const text = name(node);
  if (/\b(fan coil|fancoil|fcu)\b/.test(text)) return "fan-coil";
  if (/\b(muas?|make up air|makeup air)\b/.test(text)) return "muas";
  if (/\b(ahu|air handler|air handling|suntherm|mortex)\b/.test(text)) return "air-handler";
  if (/\b(erv|broan|renewaire)\b/.test(text)) return "erv";
  if (/\b(dehumidifier|aprilaire|santa fe)\b/.test(text)) return "dehumidifier";
  return null;
}

export function suggestKind(node: Immutable<Node>): { kind: FanPort["kind"]; ref: string } {
  const classes = new Set(
    node.connectors.flatMap((p) => {
      const side = sideOf(p);
      return side ? [side] : [];
    }),
  );
  const hint = nameKind(node);
  const has = (c: FanPort["side"]) => classes.has(c);
  if (has("supply") && has("return") && (has("exhaust") || has("outdoor")))
    return { kind: "erv", ref: "ports" };
  if (has("supply") && has("outdoor") && !has("return")) return { kind: "muas", ref: "ports" };
  if (has("supply") && has("return"))
    return hint && hint !== "fan-coil"
      ? { kind: hint, ref: "ports+name" }
      : { kind: "fan-coil", ref: "ports" };
  return hint ? { kind: hint, ref: "name" } : { kind: "other", ref: "none" };
}

export function suggestRole(node: Immutable<Node>, kind: FanPort["kind"]): "fan" | "passive" {
  return passiveName(node) || kind === "other" ? "passive" : "fan";
}

export interface RosterInputs {
  kinds?: Readonly<Record<string, FanPort["kind"]>>;
  roles?: Readonly<Record<string, "fan" | "passive">>;
}

function sideOf(port: Immutable<Port>): FanPort["side"] | undefined {
  switch (words(port.classification ?? "").replaceAll(" ", "")) {
    case "supplyair":
      return "supply";
    case "returnair":
      return "return";
    case "exhaustair":
      return "exhaust";
    case "outdoorair":
      return "outdoor";
    default:
      return undefined;
  }
}

function fanPort(
  node: Node,
  port: Port,
  side: FanPort["side"],
  source: FanPort["source"],
  kindOf: (node: Node) => FanPort["kind"],
): FanPort {
  const kind = kindOf(node);
  const inlets = node.connectors.filter(
    (p) =>
      p.direction === "in" &&
      (kind !== "erv" ||
        (side === "exhaust"
          ? sideOf(p) === "exhaust" || sideOf(p) === "return"
          : sideOf(p) === "supply" || sideOf(p) === "outdoor")),
  );
  const tag = node.facts.find((f) => f.key === "mark")?.text?.trim() ?? "";
  return {
    unitId: node.id,
    portIndex: port.index,
    tag,
    side,
    kind,
    source,
    ...(inlets.length === 1 ? { inletPortIndex: inlets[0]!.index } : {}),
  };
}

function inferredPorts(
  node: Node,
  source: FanPort["source"],
  kindOf: (node: Node) => FanPort["kind"],
): FanPort[] {
  const outlets = node.connectors.filter((p) => p.direction === "out");
  if (kindOf(node) === "erv") {
    return (["supply", "exhaust"] as const).flatMap((side) => {
      const matches = node.connectors.filter(
        (p) =>
          sideOf(p) === side &&
          (p.direction === "out" ||
            (side === "exhaust" &&
              p.direction === "bidirectional" &&
              node.connectors.some((c) => c.direction === "in" && sideOf(c) === "return"))),
      );
      return matches.length === 1 ? [fanPort(node, matches[0]!, side, source, kindOf)] : [];
    });
  }
  const outlet = outlets.length === 1 ? outlets[0] : undefined;
  const side = outlet && sideOf(outlet);
  return outlet && side ? [fanPort(node, outlet, side, source, kindOf)] : [];
}

export function familyDischarge(node: Node, a: number, b: number): number | null {
  const dir = (index: number) => node.connectors.find((p) => p.index === index)?.direction;
  return dir(a) === "out" && dir(b) === "in" ? a : dir(a) === "in" && dir(b) === "out" ? b : null;
}

export function kindFanPorts(node: Node, kind: FanPort["kind"]): FanPort[] {
  if (kind === "other" || kind === "dehumidifier") return [];
  return inferredPorts(node, "heuristic", () => kind);
}

export function kindStripsFanPort(node: Node, kind: FanPort["kind"]): boolean {
  return kind !== "other" && kind !== "dehumidifier" && kindFanPorts(node, kind).length === 0;
}

export function applyRulings(
  suggestions: readonly FanPort[],
  rulings: readonly RosterRuling[],
): Roster {
  const latest = new Map<string, RosterRuling>();
  for (const ruling of rulings) {
    const previous = latest.get(key(ruling));
    if (!previous || Date.parse(ruling.at) >= Date.parse(previous.at))
      latest.set(key(ruling), ruling);
  }
  const result: Roster = { fans: [], suggestions: [] };
  const seen = new Set<string>();
  for (const suggestion of suggestions) {
    const id = key(suggestion);
    if (seen.has(id)) continue;
    seen.add(id);
    const ruling = latest.get(id);
    if (ruling?.decision === "not-fan") continue;
    if (ruling?.decision === "fan") {
      result.fans.push({ ...suggestion, side: ruling.side ?? suggestion.side, source: "ruling" });
    } else result.suggestions.push({ ...suggestion });
  }
  return result;
}

const SOURCE_RANK: Record<FanPort["source"], number> = {
  ruling: 0,
  "base-equipment": 1,
  heuristic: 2,
};
const compareFanPort = (a: FanPort, b: FanPort) =>
  SOURCE_RANK[a.source] - SOURCE_RANK[b.source] || a.unitId - b.unitId || a.portIndex - b.portIndex;

export function suggestRoster(
  snapshot: RosterSnapshot,
  rulings: readonly RosterRuling[] = [],
  inputs: RosterInputs = {},
): Roster {
  const kindOf = (node: Node) => inputs.kinds?.[String(node.id)] ?? suggestKind(node).kind;
  const roleOf = (node: Node) => inputs.roles?.[String(node.id)] ?? suggestRole(node, kindOf(node));
  const equipment = snapshot.nodes
    .filter((node) => node.kind === "equipment" && roleOf(node) !== "passive")
    .sort((a, b) => a.id - b.id);
  const nodes = new Map(equipment.map((node) => [node.id, node]));
  const candidates = new Map<string, FanPort>();
  const add = (port: FanPort) => {
    if (!candidates.has(key(port))) candidates.set(key(port), port);
  };
  const systems = [...(snapshot.systems ?? [])].sort(
    (a, b) =>
      (a.baseEquipmentId ?? Infinity) - (b.baseEquipmentId ?? Infinity) ||
      (a.baseEquipmentConnector ?? Infinity) - (b.baseEquipmentConnector ?? Infinity) ||
      (a.classification ?? "").localeCompare(b.classification ?? ""),
  );
  for (const system of systems) {
    const node = system.baseEquipmentId == null ? undefined : nodes.get(system.baseEquipmentId);
    if (!node || kindOf(node) === "dehumidifier") continue;
    if (system.baseEquipmentConnector != null) {
      const port = node.connectors.find(
        (p) => p.index === system.baseEquipmentConnector && p.direction === "out",
      );
      const side =
        port && sideOf({ ...port, classification: port.classification ?? system.classification });
      if (port && side) add(fanPort(node, port, side, "base-equipment", kindOf));
    } else {
      for (const port of inferredPorts(node, "base-equipment", kindOf)) add(port);
    }
  }
  for (const ruling of rulings) {
    const node = nodes.get(ruling.unitId);
    const port = node?.connectors.find((p) => p.index === ruling.portIndex);
    const side = ruling.side ?? (port && sideOf(port));
    if (node && port && side && ruling.decision === "fan")
      add(fanPort(node, port, side, "ruling", kindOf));
  }
  for (const node of equipment) {
    const kind = kindOf(node);
    for (const port of kindFanPorts(node, kind)) add(port);
  }
  const applied = applyRulings([...candidates.values()], rulings);
  applied.fans.sort(compareFanPort);
  applied.suggestions.sort(compareFanPort);
  return applied;
}
