import { describe, expect, test } from "vite-plus/test";
import { portWalkSystems } from "./system-reads.ts";
import { connOf, ductOf, nodeOf, snapshotOf, systemOf } from "./snapshot.fixture.ts";

describe("portWalkSystems", () => {
  test("isolates each port's connected systems from a single shared full-unit walk", () => {
    const walk = snapshotOf({
      nodes: [
        nodeOf(100, "equipment", {
          reason: "walked",
          connectors: [
            connOf(0, [1, 0], { direction: "out", classification: "Supply Air" }),
            connOf(1, [2, 0], { direction: "in", classification: "Return Air" }),
          ],
        }),
        nodeOf(10, "terminal", {
          reason: "walked",
          systemName: "SA-20",
          connectors: [connOf(0, [1, 1], { direction: "in", classification: "Supply Air" })],
        }),
        nodeOf(20, "terminal", {
          reason: "walked",
          systemName: "RA-20",
          connectors: [connOf(0, [2, 1], { direction: "out", classification: "Return Air" })],
        }),
      ],
      segments: [
        ductOf(1, {
          reason: "walked",
          systemName: "SA-20",
          connectors: [connOf(0, [100, 0]), connOf(1, [10, 0])],
        }),
        ductOf(2, {
          reason: "walked",
          systemName: "RA-20",
          connectors: [connOf(0, [100, 1]), connOf(1, [20, 0])],
        }),
      ],
      systems: [
        systemOf(900, { name: "SA-20", classification: "Supply Air" }),
        systemOf(901, { name: "RA-20", classification: "Return Air" }),
      ],
    });

    expect(portWalkSystems(walk, 100, 0, walk.systems)).toEqual(["SA-20"]);
    expect(portWalkSystems(walk, 100, 1, walk.systems)).toEqual(["RA-20"]);
  });
});
