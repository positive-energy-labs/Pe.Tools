import { connOf, ductOf, issueOf } from "./snapshot.fixture.ts";
import { snapshot } from "./test-fixture.ts";
import type { DuctSnapshot } from "./types.ts";

type Network = Pick<DuctSnapshot, "nodes" | "segments">;
type Element = Network["nodes" | "segments"][number];
const near = (a: readonly number[], b: readonly number[]) =>
  a.every((value, axis) => Math.abs(value - b[axis]!) < 0.001);

export function portOf(network: Network, id: number, port: number) {
  const duct = network.segments.find((segment) => segment.id === id)!;
  return { duct, connector: duct.connectors.find(({ index }) => index === port)! };
}

export function openEnd<T extends Network>(network: T, id: number, port: number): T {
  const { point } = portOf(network, id, port).connector;
  const clear = <E extends Element>(elements: readonly E[]) =>
    elements.filter((e) => e.id === id || !e.connectors.some((c) => near(c.point, point)));
  return { ...network, nodes: clear(network.nodes), segments: clear(network.segments) };
}

export const NEW_HALF = 990_000_001;
export function splitDuct<T extends Network>(
  network: T,
  id: number,
  { keep, renumbered = false }: { readonly keep: number; readonly renumbered?: boolean },
): T {
  const { duct, connector: kept } = portOf(network, id, keep);
  const far = duct.connectors.find(({ index, kind }) => index !== keep && kind === "end")!;
  const cut = kept.point.map((value, axis) => value + (far.point[axis]! - value) * 0.4);
  const inner = { peer: { kind: "vacant" as const }, point: cut };
  const half = {
    ...duct,
    id: NEW_HALF,
    uniqueId: "new-half",
    lengthFt: duct.lengthFt * 0.6,
    polyline: [cut, far.point],
    connectors: [
      { ...far, index: renumbered ? kept.index : far.index },
      { ...kept, ...inner, index: renumbered ? far.index : kept.index },
    ],
  };
  return {
    ...network,
    segments: [
      ...network.segments.map((segment) =>
        segment === duct
          ? {
              ...duct,
              lengthFt: duct.lengthFt * 0.4,
              polyline: [kept.point, cut],
              connectors: [kept, { ...far, ...inner }],
            }
          : segment,
      ),
      half,
    ],
  };
}

const issueAt = (uniqueId: string, elementId: number) =>
  issueOf(`open-end:${uniqueId}:1`, "open-end", elementId, {
    connector: 1,
    note: "end 1 is open",
  });
const round = { size: "8 in", diameterIn: 8, classification: "Supply Air" };
const main = ductOf(5, {
  ...snapshot.segments.find(({ id }) => id === 5),
  lengthFt: 10,
  polyline: [
    [5, 0, 0],
    [15, 0, 0],
  ],
  connectors: [
    connOf(0, [2, 2], { ...round, point: [5, 0, 0] }),
    connOf(1, null, { ...round, point: [15, 0, 0] }),
  ],
});
export const openDuct = {
  ...snapshot,
  reach: { complete: true, uncoveredPeers: [] },
  nodes: snapshot.nodes.filter(({ id }) => id !== 6),
  segments: snapshot.segments.map((segment) => (segment.id === 5 ? main : segment)),
  issues: [issueAt("fixture-5", 5)],
};
export const SPLIT_END = "open-end:new-half:1";
export const splitOpenDuct = {
  ...splitDuct(openDuct, 5, { keep: 0 }),
  issues: [issueAt("new-half", NEW_HALF)],
};
