/**
 * Test support: the maximum-lateral-offset canonical geometry. Fan coil 100 feeds supply duct 1,
 * whose open end 1:1 faces supply duct 2's open end 2:0 one inch ahead and 1.5 in off axis; duct 2
 * feeds 400 cfm diffuser 4. Return duct 5 brings 400 cfm grille 6 back to the unit.
 * The open ends' neighbourhoods are written here with `DuctHealth.cs`'s formulas (gap, facing,
 * signed axial, perpendicular lateral); a Revit readback of the same model is what proves C# agrees.
 */
import { TEST_WALK } from "../test-inputs.ts";
import {
  connOf,
  ductOf,
  issueOf,
  nodeOf,
  round,
  snapshotOf,
  systemOf,
  uniqueIdOf,
} from "../test-snapshot.ts";
import type { DuctSnapshot } from "../types.ts";

type P = readonly [number, number, number];
const A: P = [21, 0, 10];
const B: P = [21 + 1 / 12, 1.5 / 12, 10];
const sub = (a: P, b: P) => a.map((v, i) => v - b[i]!);
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, v, i) => s + v * b[i]!, 0);

/** `DuctHealth.cs` near-port measurement from `self` (outward axis `axis`) to `other`. */
const nearPort = (self: P, axis: P, other: P, elementId: number, connector: number) => {
  const d = sub(other, self);
  const axialFt = dot(d, axis);
  const lateral = d.map((v, i) => v - axialFt * axis[i]!);
  return {
    elementId,
    connector,
    gapIn: Math.hypot(...d) * 12,
    facingDot: -1,
    axialIn: axialFt * 12,
    lateralIn: Math.hypot(...lateral) * 12,
    partnerVacant: true,
  };
};

const supply = { classification: "Supply Air", ...round(8) };
const back = { classification: "Return Air", ...round(10) };
const duct = (
  id: number,
  from: P,
  to: P,
  size: ReturnType<typeof round>,
  classification: string,
  ends: [DuctSnapshot["segments"][number]["connectors"][number]["peer"], P][],
) =>
  ductOf(id, {
    ...size,
    lengthFt: Math.hypot(...sub(to, from)),
    polyline: [[...from], [...to]],
    classification,
    systemName: classification === "Supply Air" ? "SA" : "RA",
    roughness: { valueFt: 0.0003, provenance: "revit-default" },
    connectors: ends.map(([peer, facing], index) =>
      connOf(index, null, {
        ...size,
        classification,
        point: [...(index === 0 ? from : to)],
        facing: [...facing],
        peer,
      }),
    ),
  });
const to = (elementId: number, connector: number) =>
  ({ kind: "element", target: { elementId, connector } }) as const;
const vacant = { kind: "vacant" } as const;

const READ_AT = "2026-12-19T00:00:00Z";
const REQUIRED_ESP = "PE_M_Fan_ExternalStaticPressure";

export const lateralOffsetSnapshot = (): DuctSnapshot =>
  snapshotOf({
    document: {
      title: "lateral offset",
      readAt: READ_AT,
      elapsedMs: 0,
      networkBasedCalculations: false,
    },
    walk: TEST_WALK,
    nodes: [
      nodeOf(100, "equipment", {
        category: "Mechanical Equipment",
        family: "Fan Coil Unit",
        type: "FCU",
        point: [0, 0, 10],
        connectors: [
          connOf(0, [1, 0], { ...supply, point: [1, 0, 10], facing: [1, 0, 0], direction: "out" }),
          connOf(1, [5, 0], { ...back, point: [-1, 0, 10], facing: [-1, 0, 0], direction: "in" }),
        ],
      }),
      nodeOf(4, "terminal", {
        category: "Air Terminals",
        point: [41 + 1 / 12, 1.5 / 12, 10],
        connectors: [
          connOf(0, [2, 1], {
            ...supply,
            point: [41 + 1 / 12, 1.5 / 12, 10],
            facing: [-1, 0, 0],
            direction: "in",
            flowCfm: 400,
          }),
        ],
      }),
      nodeOf(6, "terminal", {
        category: "Air Terminals",
        point: [-21, 0, 10],
        connectors: [
          connOf(0, [5, 1], {
            ...back,
            point: [-21, 0, 10],
            facing: [1, 0, 0],
            direction: "out",
            flowCfm: 400,
          }),
        ],
      }),
    ],
    segments: [
      duct(1, [1, 0, 10], A, round(8), "Supply Air", [
        [to(100, 0), [-1, 0, 0]],
        [vacant, [1, 0, 0]],
      ]),
      duct(2, B, [41 + 1 / 12, 1.5 / 12, 10], round(8), "Supply Air", [
        [vacant, [-1, 0, 0]],
        [to(4, 0), [1, 0, 0]],
      ]),
      duct(5, [-1, 0, 10], [-21, 0, 10], round(10), "Return Air", [
        [to(100, 1), [1, 0, 0]],
        [to(6, 0), [-1, 0, 0]],
      ]),
    ],
    systems: [
      systemOf(900, { name: "SA", classification: "Supply Air" }),
      systemOf(901, { name: "RA", classification: "Return Air" }),
    ],
    issues: [
      issueOf("open-end:1:1", "open-end", 1, {
        connector: 1,
        point: [...A],
        note: "nothing attached",
        near: { ports: [nearPort(A, [1, 0, 0], B, 2, 0)], faces: [], bodies: [] },
      }),
      issueOf("open-end:2:0", "open-end", 2, {
        connector: 0,
        point: [...B],
        note: "nothing attached",
        near: { ports: [nearPort(B, [-1, 0, 0], A, 1, 1)], faces: [], bodies: [] },
      }),
    ],
    tolerances: { candidateBoxIn: 36 },
    // The fan coil's instance ESP parameter, read with the walk: what a write preparation mints onto.
    parameterCohorts: [
      {
        parameter: REQUIRED_ESP,
        owner: { kind: "instance", id: 100 },
        members: [{ elementId: 100, uniqueId: uniqueIdOf(100) }],
        basis: READ_AT,
        complete: true,
      },
    ],
  });
