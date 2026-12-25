import { decisionBytes, personKeySchema, type DecisionKey } from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JOIN_KEY } from "../../../products/ducts/domain/src/calc/inputs.ts";
import { ductEnds } from "../../../products/ducts/domain/src/ruling-review.ts";
import { rulingDecision } from "../../../products/ducts/domain/src/rulings.ts";
import { connOf, ductOf } from "../../../products/ducts/domain/src/snapshot.fixture.ts";
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { fanWalk } from "./fans-put-back-world.ts";

export const JOIN_SET = "a".repeat(32);
const [unit, , terminal, back] = snapshot.nodes as [any, any, any, any];
type To = readonly [number, number] | null;
const end = (
  index: number,
  x: number,
  facing: number,
  to: To,
  air: string,
  direction = "bidirectional",
) =>
  connOf(index, to, {
    point: [x, 0, 0],
    facing: [facing, 0, 0],
    shape: "round",
    size: "8 in",
    diameterIn: 8,
    flowCfm: 100,
    classification: air,
    direction: direction as "bidirectional",
  });
const duct = (id: number, from: number, to: number, connectors: ReturnType<typeof end>[]) =>
  ductOf(id, {
    size: "8 in",
    diameterIn: 8,
    lengthFt: Math.abs(to - from),
    polyline: [
      [from, 0, 0],
      [to, 0, 0],
    ],
    levelId: 30,
    groupId: "g1",
    systemName: "SA",
    connectors,
  });
const open = (elementId: number, x: number, to: [number, number], gapIn: number) => ({
  id: `open-end:fixture-${elementId}:1`,
  kind: "open-end" as const,
  elementId,
  connector: 1,
  point: [x, 0, 0],
  note: "nothing attached",
  groupId: "g1",
  near: {
    ports: [
      {
        elementId: to[0],
        connector: to[1],
        gapIn,
        facingDot: -1,
        axialIn: gapIn,
        lateralIn: 0,
        partnerVacant: true,
      },
    ],
    faces: [],
    bodies: [],
  },
});

export const SUPPLY = ["11:1", "12:0"] as const;
export const RETURN = ["13:1", "14:0"] as const;

export function gapWalk(supplyIn: number, returnIn: number) {
  const s = 4 + supplyIn / 12;
  const r = -4 - returnIn / 12;
  const SA = "Supply Air";
  const RA = "Return Air";
  return {
    ...fanWalk,
    nodes: [
      {
        ...fanWalk.nodes[0]!,
        connectors: [end(0, 0, 1, [11, 0], SA, "out"), end(1, 0, -1, [13, 0], RA, "in")],
      },
      {
        ...terminal,
        point: [8, 0, 0],
        connectors: [end(0, 8, -1, [12, 1], SA, "in")],
      },
      {
        ...back,
        point: [-8, 0, 0],
        connectors: [end(0, -8, 1, [14, 1], RA, "out")],
      },
    ],
    segments: [
      duct(11, 0, 4, [end(0, 0, -1, [unit.id, 0], SA), end(1, 4, 1, null, SA)]),
      duct(12, s, 8, [end(0, s, -1, null, SA), end(1, 8, 1, [terminal.id, 0], SA)]),
      duct(13, 0, -4, [end(0, 0, 1, [unit.id, 1], RA), end(1, -4, -1, null, RA)]),
      duct(14, r, -8, [end(0, r, 1, null, RA), end(1, -8, -1, [back.id, 0], RA)]),
    ],
    issues: [open(11, 4, [12, 0], supplyIn), open(13, -4, [14, 0], returnIn)],
    walk: { ...fanWalk.walk, elementsReached: 7, openEnds: 2 },
  };
}

export function joinKey(walk: ReturnType<typeof gapWalk>, pair: readonly [string, string]) {
  const elements = new Map([...walk.nodes, ...walk.segments].map((e) => [e.id, e]));
  return rulingDecision("assumptions", JOIN_KEY(elements, pair));
}

export function writeJoin(
  project: string,
  walk: ReturnType<typeof gapWalk>,
  key: DecisionKey,
  by: "person" | "pea",
  at = "2026-12-25T12:00:00.000Z",
) {
  const files = join(project, "Pe.Tools", ".pe", "decisions", JOIN_SET);
  mkdirSync(files, { recursive: true });
  const ben = personKeySchema.parse("ben@firm");
  const bytes = decisionBytes({
    v: 1,
    kind: "value",
    key,
    label: "A join",
    value: "connect",
    why: "",
    proposedBy: by === "pea" ? { kind: "pea" } : { kind: "person", key: ben },
    recordedBy: ben,
    recordedAt: at,
    replaces: [],
    ...ductEnds(walk).evidence(key),
  });
  writeFileSync(join(files, `${sha256Hex(bytes)}.json`), bytes);
}
