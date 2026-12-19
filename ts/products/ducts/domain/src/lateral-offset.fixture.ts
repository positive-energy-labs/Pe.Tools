/**
 * Test-only: the canonical laterally-offset pair for `maxLateralOffsetIn`. Fan coil 100 feeds two
 * opposed 8" round supply ducts (1, 2) whose facing open ends sit 1.0 in ahead and 1.5 in off-axis
 * (gap 1.803 in), then a 400 cfm diffuser (4); its return runs through a 10" duct (5) to a 400 cfm
 * grille (6). The open ends' neighbourhoods come from C# `DuctHealth.Assess` via `withHealth`.
 */
import { withHealth } from "./health.fixture.ts";
import { TEST_WALK } from "./test-inputs.ts";
import {
  connOf,
  ductOf,
  factOf,
  nodeOf,
  round,
  slots,
  snapshotOf,
  type Connector,
  uniqueIdOf,
} from "./test-snapshot.ts";
import type { DuctSnapshot } from "./types.ts";

const Z = 10;
const OFFSET = { axialFt: 1.0 / 12, lateralFt: 1.5 / 12 };
const port = (
  index: number,
  point: number[],
  facing: number[],
  to: readonly [number, number] | null,
  diameterIn: number,
  classification: string,
  direction: Connector["direction"] = "bidirectional",
): Connector =>
  connOf(index, to, { ...round(diameterIn), point, facing, classification, direction });
const line = (id: number, a: number[], b: number[], diameterIn: number, ports: Connector[]) =>
  ductOf(id, {
    ...round(diameterIn),
    polyline: [a, b],
    lengthFt: Math.hypot(...a.map((v, i) => v - b[i]!)),
    roughness: { valueFt: 0.0003, provenance: "revit-default" },
    classification: ports[0]!.classification,
    connectors: ports,
  });

const p1 = [21, 0, Z];
const p2 = [21 + OFFSET.axialFt, OFFSET.lateralFt, Z];
const p2end = [p2[0]! + 20, p2[1]!, Z];

/** The canonical capture, with C#'s measured neighbourhood of each open end. */
export function lateralOffsetSnapshot(): DuctSnapshot {
  const readAt = "2026-12-19T00:00:00Z";
  const graph = snapshotOf({
    document: { title: "lateral offset", readAt, elapsedMs: 0, networkBasedCalculations: true },
    // A native walk from the fan coil that read every peer.
    walk: { ...TEST_WALK, startId: 100 },
    // The fan's required-ESP slot, read whole at this capture's instant, so a complete claim can mint its write.
    parameterCohorts: [
      {
        parameter: slots.requiredEsp!,
        owner: { kind: "instance", id: 100 },
        members: [{ elementId: 100, uniqueId: uniqueIdOf(100) }],
        complete: true,
        basis: readAt,
      },
    ],
    slots: { ...slots, terminalFlow: "flow" },
    nodes: [
      nodeOf(100, "equipment", {
        family: "Fan Coil Unit",
        type: "FCU",
        connectors: [
          port(0, [1, 0, Z], [1, 0, 0], [1, 0], 8, "SupplyAir", "out"),
          port(1, [-1, 0, Z], [-1, 0, 0], [5, 0], 10, "ReturnAir", "in"),
        ],
      }),
      nodeOf(4, "terminal", {
        facts: [factOf("flow", 400)],
        connectors: [port(0, p2end, [-1, 0, 0], [2, 1], 8, "SupplyAir")],
      }),
      nodeOf(6, "terminal", {
        facts: [factOf("flow", 400)],
        connectors: [port(0, [-21, 0, Z], [1, 0, 0], [5, 1], 10, "ReturnAir")],
      }),
    ],
    segments: [
      line(1, [1, 0, Z], p1, 8, [
        port(0, [1, 0, Z], [-1, 0, 0], [100, 0], 8, "SupplyAir"),
        port(1, p1, [1, 0, 0], null, 8, "SupplyAir"),
      ]),
      line(2, p2, p2end, 8, [
        port(0, p2, [-1, 0, 0], null, 8, "SupplyAir"),
        port(1, p2end, [1, 0, 0], [4, 0], 8, "SupplyAir"),
      ]),
      line(5, [-1, 0, Z], [-21, 0, Z], 10, [
        port(0, [-1, 0, Z], [1, 0, 0], [100, 1], 10, "ReturnAir"),
        port(1, [-21, 0, Z], [-1, 0, 0], [6, 0], 10, "ReturnAir"),
      ]),
    ],
  });
  return withHealth(graph);
}

export const LATERAL_OFFSET_FAN = { unitId: 100, portIndex: 0 } as const;
