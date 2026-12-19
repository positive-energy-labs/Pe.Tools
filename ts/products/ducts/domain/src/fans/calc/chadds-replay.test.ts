import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { ductsFanCalcSchema } from "@pe/ducts-contract/fans/fan-calc-data";
import { toCapture } from "../../capture.ts";
import { noRunBranches } from "../../duct-systems/no-runs.ts";
import { healPlan, HEAL_JOIN_GAP_IN } from "../../heal.ts";
import { withHealth } from "../../health.fixture.ts";
import { FIRM_SEED } from "../../input-layers.ts";
import { phased } from "../../phases.ts";
import { inferJoints } from "../../proximity.ts";
import { suggestRoster, type FanPort } from "../../roster.ts";
import { survey, tolerated } from "../../survey.ts";
import { grids } from "../../tables.fixture.ts";
import {
  inputsFor,
  TEST_SLOTS,
  TEST_WALK,
  withAssumedVacantUnresolved,
} from "../../test-inputs.ts";
import { designOf } from "../../test-design.ts";
import { uniqueIdOf } from "../../test-snapshot.ts";
import type { DuctSnapshot } from "../../types.ts";
import { buildCalc, buildChain, type PricingInput } from "./build.ts";
import { resolveInputs } from "./index.ts";
import { networkCalcs } from "./network-calcs.ts";
import { graphOf, walkFrom } from "./walk.ts";
import fc4 from "./fixtures/chadds-fc4-extension.json" with { type: "json" };
import manualD from "../../fixtures/manual-d-20261102.json" with { type: "json" };
import muasLocal from "./fixtures/muas-local-20261102.json" with { type: "json" };
import muasReal from "./fixtures/muas-real.json" with { type: "json" };

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, reverseKeys(v)]),
    );
  return value;
}

function permuteUnordered(raw: DuctSnapshot, seed: number): DuctSnapshot {
  const next = mulberry32(seed);
  const clone = structuredClone(raw);
  clone.document = {
    ...clone.document,
    readAt: `2026-12-19T12:${String(seed % 60).padStart(2, "0")}:00.000Z`,
    elapsedMs: 1000 + seed * 37,
  };
  clone.nodes = shuffle(clone.nodes, next).map((n) => ({
    ...n,
    connectors: shuffle(n.connectors, next),
    facts: shuffle(n.facts, next),
  }));
  clone.segments = shuffle(clone.segments, next).map((s) => ({
    ...s,
    connectors: shuffle(s.connectors, next),
  }));
  if (Array.isArray(clone.issues)) {
    clone.issues = shuffle(clone.issues, next).map((i) => ({
      ...i,
      ...(i.loopMembers ? { loopMembers: shuffle(i.loopMembers, next) } : {}),
      ...(i.near
        ? {
            near: {
              ...i.near,
              ports: shuffle(i.near.ports, next),
              ...(i.near.faces ? { faces: shuffle(i.near.faces, next) } : {}),
              ...(i.near.bodies ? { bodies: shuffle(i.near.bodies, next) } : {}),
            },
          }
        : {}),
    }));
  }
  if (Array.isArray(clone.groups)) {
    clone.groups = shuffle(clone.groups, next).map((g) => ({
      ...g,
      classifications: shuffle(g.classifications, next),
      systemNames: shuffle(g.systemNames, next),
      issueIds: shuffle(g.issueIds, next),
    }));
  }
  if (Array.isArray(clone.systems)) {
    clone.systems = shuffle(clone.systems, next).map((s) => ({
      ...s,
      sections: s.sections ? shuffle(s.sections, next) : s.sections,
    }));
  }
  if (clone.walk) {
    clone.walk = {
      ...clone.walk,
      elapsedMs: 500 + seed * 19,
      candidates: shuffle(clone.walk.candidates, next).map((c) => ({
        ...c,
        candidateIds: shuffle(c.candidateIds, next),
      })),
      ...(Array.isArray(clone.walk.uncoveredPeers)
        ? { uncoveredPeers: shuffle(clone.walk.uncoveredPeers, next) }
        : {}),
    };
  }
  if (clone.reach) {
    clone.reach = {
      ...clone.reach,
      ...(Array.isArray(clone.reach.uncoveredPeers)
        ? { uncoveredPeers: shuffle(clone.reach.uncoveredPeers, next) }
        : {}),
    };
  }
  if (clone.parameterCohorts) {
    clone.parameterCohorts = shuffle(clone.parameterCohorts, next).map((c) => ({
      ...c,
      basis: `2026-12-19T12:${String(seed % 60).padStart(2, "0")}:00.000Z`,
      members: shuffle(c.members, next),
    }));
  }
  return seed % 2 === 0 ? (reverseKeys(clone) as DuctSnapshot) : clone;
}

function portKey(calc: ReturnType<typeof buildCalc>): string {
  return `${calc.fan.unitId}:${calc.fan.portIndex}`;
}

function portSummary(calc: ReturnType<typeof buildCalc>) {
  return {
    basis: calc.basis,
    network: calc.network,
    supplyKnown: calc.totals.supply.knownInWg,
    returnKnown: calc.totals.return.knownInWg,
    required: calc.totals.requiredEspInWg,
    assumed: calc.totals.requiredEspAssumedInWg,
    claimKind: calc.claim.kind,
    coverage: calc.claim.coverage,
    blockers: calc.blockers.map((b) => ({ id: b.id, kind: b.kind, detail: b.detail })),
    paths: calc.paths.map((p) => ({
      side: p.side,
      end: p.end,
      legIds: p.legIds,
      knownInWg: p.knownInWg,
    })),
  };
}

/**
 * Explicit deterministic control on the real Chadds FC-4 geometry: the 2026-10-27 capture
 * pre-dated DuctPeer and lacks an independent IsConnected flag, so its saved JSON keeps
 * 6034271:3 and 6404729:4 as `unresolved`. Tests that replay FC-4's open-end extension
 * geometry state the vacancy assumption explicitly here and obtain real C# DuctHealth.Assess
 * measurements via `withHealth(...)`.
 */
const fc4AssumedVacant = () =>
  withHealth(withAssumedVacantUnresolved(nativeResponseSchema("ducts.snapshot.walk").parse(fc4)));

it("publishes the friction evidence from FC-4's proposed return extension (explicit assumed-vacant control)", () => {
  const capture = toCapture(fc4AssumedVacant());
  const { fans, suggestions } = suggestRoster(capture);
  const roster = [...fans, ...suggestions];
  const calc = ductsFanCalcSchema.parse(
    buildCalc({
      snapshot: capture,
      grids: {},
      inputs: inputsFor(capture, { slot: "revit:Flow" }),
      roster,
      fan: { unitId: 6034271, portIndex: 1 },
    }),
  );
  const extension = calc.assumed.legs["heal:6034271:3|6404729:4:extension"];
  expect(extension?.evidence).toMatchObject({
    kind: "friction",
    lengthFt: expect.closeTo(0.32947857, 7),
    hydraulicDiameterFt: expect.closeTo((2 * 17.5 * 21) / (17.5 + 21) / 12, 7),
  });
});

it("F1: 20 seeded permutations (plus connector 32/33 swap and node reversal) preserve digest, roster, paths, blockers, coverage, pressure and basis across MUAS-local, MUAS-real, Manual D and FC-4", () => {
  const fixtures: [string, DuctSnapshot][] = [
    ["fc4", nativeResponseSchema("ducts.snapshot.walk").parse(fc4)],
    ["muas-local", muasLocal as unknown as DuctSnapshot],
    ["muas-real", muasReal as unknown as DuctSnapshot],
    ["manual-d", manualD as unknown as DuctSnapshot],
  ];

  // Explicit review-2 reproducers on MUAS-local: swap connectors 32/33 on segment 13770924, and reverse nodes.
  const emptyDesign = designOf({});
  const muasRaw = muasLocal as unknown as DuctSnapshot;
  const muasBase = toCapture(muasRaw);
  const baseNet = networkCalcs(muasBase, {}, {}, emptyDesign, FIRM_SEED, 1);

  const swapped3233 = structuredClone(muasRaw);
  const seg13770924 = swapped3233.segments.find((s) => s.id === 13770924)!;
  const idx32 = seg13770924.connectors.findIndex((c) => c.index === 32);
  const idx33 = seg13770924.connectors.findIndex((c) => c.index === 33);
  expect(idx32).toBeGreaterThanOrEqual(0);
  expect(idx33).toBeGreaterThanOrEqual(0);
  [seg13770924.connectors[idx32], seg13770924.connectors[idx33]] = [
    seg13770924.connectors[idx33]!,
    seg13770924.connectors[idx32]!,
  ];
  const swappedCapture = toCapture(swapped3233);
  expect(swappedCapture.digest).toBe(muasBase.digest);
  const swappedNet = networkCalcs(swappedCapture, {}, {}, emptyDesign, FIRM_SEED, 1);

  const reversedNodes = structuredClone(muasRaw);
  reversedNodes.nodes.reverse();
  const reversedCapture = toCapture(reversedNodes);
  expect(reversedCapture.digest).toBe(muasBase.digest);
  const reversedNet = networkCalcs(reversedCapture, {}, {}, emptyDesign, FIRM_SEED, 1);

  expect(swappedNet.map(portKey)).toEqual(baseNet.map(portKey));
  expect(reversedNet.map(portKey)).toEqual(baseNet.map(portKey));
  for (let i = 0; i < baseNet.length; i++) {
    expect(portSummary(swappedNet[i]!)).toEqual(portSummary(baseNet[i]!));
    expect(portSummary(reversedNet[i]!)).toEqual(portSummary(baseNet[i]!));
  }

  // 20 seeded permutations across all four real captures.
  for (const [name, raw] of fixtures) {
    const baseCapture = toCapture(raw);
    const baseRoster = suggestRoster(baseCapture);
    const baseFull = [...baseRoster.fans, ...baseRoster.suggestions];
    const baseRun = networkCalcs(baseCapture, {}, {}, emptyDesign, FIRM_SEED, 1);
    expect(baseRun.length, `${name} should price at least one port`).toBeGreaterThan(0);

    for (let seed = 1; seed <= 20; seed++) {
      const permuted = toCapture(permuteUnordered(raw, seed));
      expect(permuted.digest, `${name} seed ${seed} digest`).toBe(baseCapture.digest);
      const r = suggestRoster(permuted);
      expect([...r.fans, ...r.suggestions], `${name} seed ${seed} roster`).toEqual(baseFull);
      const run = networkCalcs(permuted, {}, {}, emptyDesign, FIRM_SEED, 1);
      expect(run.map(portKey), `${name} seed ${seed} keys`).toEqual(baseRun.map(portKey));
      for (let i = 0; i < baseRun.length; i++) {
        expect(portSummary(run[i]!), `${name} seed ${seed} port ${portKey(baseRun[i]!)}`).toEqual(
          portSummary(baseRun[i]!),
        );
      }
    }
  }
}, 60000);

it("F1 (explicit roster rule): caller-supplied roster order stays authoritative for equidistant ties and discloses tied choices", () => {
  // Supply Fan 300 discharges into a ReturnAir trunk at tee 50, equidistant (2 hops) from Fan 100 and Fan 200.
  const conn = (index: number, to: [number, number] | null, cls = "ReturnAir") => ({
    index,
    kind: "end" as const,
    point: [0, 0, 0],
    shape: "round" as const,
    size: '8"ø',
    diameterIn: 8,
    direction: "out",
    classification: cls,
    peer: to
      ? { kind: "element" as const, target: { elementId: to[0], connector: to[1] } }
      : { kind: "vacant" as const },
  });
  const duct = (
    id: number,
    a: [number, number] | null,
    b: [number, number] | null,
    cls = "ReturnAir",
  ) => ({
    uniqueId: uniqueIdOf(id),
    id,
    kind: "duct" as const,
    curveKind: "line" as const,
    type: "Round Duct",
    shape: "round" as const,
    size: '8"ø',
    diameterIn: 8,
    lengthFt: 10,
    polyline: [
      [0, 0, 0],
      [10, 0, 0],
    ],
    levelId: 1,
    groupId: "g1",
    systemName: cls === "SupplyAir" ? "SA 1" : "RA 1",
    classification: cls === "SupplyAir" ? "Supply Air" : "Return Air",
    roughness: { valueFt: 0.0003, provenance: "revit-default" as const },
    revit: {},
    connectors: [conn(0, a, cls), conn(1, b, cls)],
  });
  const eq = (id: number, ductId: number, cls = "ReturnAir") => ({
    uniqueId: uniqueIdOf(id),
    id,
    kind: "equipment" as const,
    category: "Mechanical Equipment",
    family: `Fan-${id}`,
    type: null,
    partType: null,
    levelId: 1,
    point: [0, 0, 0],
    groupId: "g1",
    systemName: cls === "SupplyAir" ? "SA 1" : "RA 1",
    classification: cls === "SupplyAir" ? "Supply Air" : "Return Air",
    connectors: [conn(0, [ductId, 0], cls)],
    facts: [],
  });
  const tee = {
    uniqueId: uniqueIdOf(50),
    id: 50,
    kind: "fitting" as const,
    category: "Duct Fittings",
    family: "Tee",
    type: null,
    partType: "Tee",
    levelId: 1,
    point: [10, 0, 0],
    groupId: "g1",
    systemName: "RA 1",
    classification: "Return Air",
    connectors: [conn(0, [10, 1]), conn(1, [20, 1]), conn(2, [30, 1]), conn(3, [40, 0])],
    facts: [],
  };
  const grille = {
    uniqueId: uniqueIdOf(60),
    id: 60,
    kind: "terminal" as const,
    category: "Air Terminals",
    family: "Grille",
    type: null,
    partType: null,
    levelId: 1,
    point: [20, 0, 0],
    groupId: "g1",
    systemName: "RA 1",
    classification: "Return Air",
    connectors: [conn(0, [40, 1])],
    facts: [{ key: "flow", value: 100, unit: "cfm", provenance: "designer-stated" as const }],
  };
  const capture = toCapture({
    document: {
      title: "tie",
      readAt: "2026-12-19T00:00:00Z",
      elapsedMs: 0,
      networkBasedCalculations: true,
    },
    slots: { ...TEST_SLOTS, terminalFlow: "named" },
    walk: TEST_WALK,
    nodes: [eq(100, 10), eq(200, 20), eq(300, 30, "SupplyAir"), tee, grille],
    segments: [
      duct(10, [100, 0], [50, 0]),
      duct(20, [200, 0], [50, 1]),
      duct(30, [300, 0], [50, 2], "SupplyAir"),
      duct(40, [50, 3], [60, 0]),
    ],
  });
  const fanA: FanPort = {
    unitId: 100,
    portIndex: 0,
    side: "return",
    tag: "F-100",
    kind: "air-handler",
    source: "ruling",
  };
  const fanB: FanPort = {
    unitId: 200,
    portIndex: 0,
    side: "return",
    tag: "F-200",
    kind: "air-handler",
    source: "ruling",
  };
  const fanC: FanPort = {
    unitId: 300,
    portIndex: 0,
    side: "supply",
    tag: "F-300",
    kind: "air-handler",
    source: "ruling",
  };

  const ab = buildCalc({
    snapshot: capture,
    grids: {},
    inputs: inputsFor(capture),
    roster: [fanA, fanB, fanC],
    fan: { unitId: 300, portIndex: 0 },
  });
  const ba = buildCalc({
    snapshot: capture,
    grids: {},
    inputs: inputsFor(capture),
    roster: [fanB, fanA, fanC],
    fan: { unitId: 300, portIndex: 0 },
  });

  // Explicit caller roster order chooses the host: [100, 200] picks 100, [200, 100] picks 200.
  expect(ab.encounters[0]?.host).toEqual({ unitId: 100, portIndex: 0 });
  expect(ba.encounters[0]?.host).toEqual({ unitId: 200, portIndex: 0 });
  // Tied hosts are explicitly disclosed on both encounter, path end, and merge note.
  expect(ab.encounters[0]?.tiedHosts).toEqual([
    { unitId: 100, portIndex: 0 },
    { unitId: 200, portIndex: 0 },
  ]);
  expect(ba.encounters[0]?.tiedHosts).toEqual([
    { unitId: 200, portIndex: 0 },
    { unitId: 100, portIndex: 0 },
  ]);
  expect(ab.paths[0]?.end.tiedFans).toEqual([
    { unitId: 100, portIndex: 0 },
    { unitId: 200, portIndex: 0 },
  ]);
  expect(
    ab.notes.some((n) => n.kind === "merge" && n.text.includes("equidistant ownership tie")),
  ).toBe(true);
});

it("F2: loops emit CoverageGap{kind:'loop'} + CalcNote{kind:'loop'}, hold requiredEspInWg null even when fully priced, and cutting one leg clears the gap", () => {
  // Part A: real MUAS-local capture — 13760867:1 (FC-23) actually walks and prices legs inside the
  // 24-element cycle (13770822..14551781) and holds; ports whose owned paths terminate at a merge
  // before that cycle (13770618:2, 14577391:2) or never reach it (6104810:2, 12777429:2) do not
  // falsely inherit another fan's loop.
  const muas = toCapture(muasLocal as unknown as DuctSnapshot);
  const net = networkCalcs(muas, grids, {}, designOf({}), FIRM_SEED, 1);
  const byPort = new Map(net.map((c) => [portKey(c), c]));

  const fc23 = byPort.get("13760867:1")!;
  const loopGaps = fc23.claim.coverage.filter((g) => g.kind === "loop");
  const loopNotes = fc23.notes.filter((n) => n.kind === "loop");
  expect(loopGaps.length).toBeGreaterThan(0);
  expect(loopNotes.length).toBeGreaterThan(0);
  expect(loopGaps[0]!.ref).toMatch(/loop cut at .* \(cycle members .*\)/);
  expect(fc23.claim.kind).toBe("incomplete");
  expect(fc23.totals.requiredEspInWg).toBeNull();

  // Ports whose own paths never traverse the cycle carry zero loop gaps.
  for (const key of ["13770618:2", "14577391:2", "6104810:2", "12777429:2"]) {
    expect(
      byPort.get(key)!.claim.coverage.some((g) => g.kind === "loop"),
      `${key}`,
    ).toBe(false);
  }

  // Part B: fully-priced synthetic loop — even when every duct, fitting, and terminal is priced,
  // the loop keeps claim incomplete and requiredEspInWg null; cutting one loop connection clears it.
  const conn = (index: number, to: [number, number] | null) => ({
    index,
    kind: "end" as const,
    point: [0, 0, 0],
    shape: "round" as const,
    size: '8"ø',
    diameterIn: 8,
    direction: "out",
    classification: "SupplyAir",
    peer: to
      ? { kind: "element" as const, target: { elementId: to[0], connector: to[1] } }
      : { kind: "vacant" as const },
  });
  const duct = (id: number, a: [number, number] | null, b: [number, number] | null) => ({
    uniqueId: uniqueIdOf(id),
    id,
    kind: "duct" as const,
    curveKind: "line" as const,
    type: "Round Duct",
    shape: "round" as const,
    size: '8"ø',
    diameterIn: 8,
    lengthFt: 10,
    polyline: [
      [0, 0, 0],
      [10, 0, 0],
    ],
    levelId: 1,
    groupId: "g1",
    systemName: "SA 1",
    classification: "Supply Air",
    roughness: { valueFt: 0.0003, provenance: "revit-default" as const },
    revit: {},
    connectors: [conn(0, a), conn(1, b)],
  });
  const makeLoopSnap = (cutLoop: boolean) =>
    toCapture({
      document: {
        title: "loop",
        readAt: "2026-12-19T00:00:00Z",
        elapsedMs: 0,
        networkBasedCalculations: true,
      },
      slots: { ...TEST_SLOTS, terminalFlow: "named" },
      walk: TEST_WALK,
      nodes: [
        {
          uniqueId: uniqueIdOf(100),
          id: 100,
          kind: "equipment" as const,
          category: "Mechanical Equipment",
          family: "Fan",
          type: null,
          partType: null,
          levelId: 1,
          point: [0, 0, 0],
          groupId: "g1",
          systemName: "SA 1",
          classification: "Supply Air",
          connectors: [
            conn(0, [10, 0]),
            { ...conn(1, [50, 0]), direction: "in", classification: "ReturnAir" },
          ],
          facts: [],
        },
        {
          uniqueId: uniqueIdOf(50),
          id: 50,
          kind: "terminal" as const,
          category: "Air Terminals",
          family: "Return Grille",
          type: null,
          partType: null,
          levelId: 1,
          point: [-5, 0, 0],
          groupId: "g1",
          systemName: "RA 1",
          classification: "Return Air",
          connectors: [{ ...conn(0, [100, 1]), direction: "out", classification: "ReturnAir" }],
          facts: [{ key: "flow", value: 200, unit: "cfm", provenance: "designer-stated" as const }],
        },
        {
          uniqueId: uniqueIdOf(20),
          id: 20,
          kind: "fitting" as const,
          category: "Duct Fittings",
          family: "Tee",
          type: null,
          partType: "Tee",
          levelId: 1,
          point: [10, 0, 0],
          groupId: "g1",
          systemName: "SA 1",
          classification: "Supply Air",
          connectors: cutLoop
            ? [conn(0, [10, 1]), conn(1, [11, 0])]
            : [conn(0, [10, 1]), conn(1, [11, 0]), conn(2, [12, 0])],
          facts: [],
        },
        {
          uniqueId: uniqueIdOf(30),
          id: 30,
          kind: "fitting" as const,
          category: "Duct Fittings",
          family: "Tee",
          type: null,
          partType: "Tee",
          levelId: 1,
          point: [20, 0, 0],
          groupId: "g1",
          systemName: "SA 1",
          classification: "Supply Air",
          connectors: cutLoop
            ? [conn(0, [11, 1]), conn(2, [13, 0])]
            : [conn(0, [11, 1]), conn(1, [12, 1]), conn(2, [13, 0])],
          facts: [],
        },
        {
          uniqueId: uniqueIdOf(40),
          id: 40,
          kind: "terminal" as const,
          category: "Air Terminals",
          family: "Grille",
          type: null,
          partType: null,
          levelId: 1,
          point: [30, 0, 0],
          groupId: "g1",
          systemName: "SA 1",
          classification: "Supply Air",
          connectors: [conn(0, [13, 1])],
          facts: [{ key: "flow", value: 200, unit: "cfm", provenance: "designer-stated" as const }],
        },
      ],
      segments: cutLoop
        ? [duct(10, [100, 0], [20, 0]), duct(11, [20, 1], [30, 0]), duct(13, [30, 2], [40, 0])]
        : [
            duct(10, [100, 0], [20, 0]),
            duct(11, [20, 1], [30, 0]),
            duct(12, [20, 2], [30, 1]),
            duct(13, [30, 2], [40, 0]),
          ],
    });

  const roster: FanPort[] = [
    {
      unitId: 100,
      portIndex: 0,
      inletPortIndex: 1,
      side: "supply",
      tag: "F-100",
      kind: "air-handler",
      source: "ruling",
    },
  ];
  const looped = makeLoopSnap(false);
  const loopedCalc = buildCalc({
    snapshot: looped,
    grids,
    inputs: inputsFor(looped, {
      endCfm: { 40: 200, 50: 200 },
      drops: { 20: 0.02, 30: 0.02, 40: 0.05, 50: 0.03 },
    }),
    roster,
    fan: { unitId: 100, portIndex: 0 },
  });
  expect(loopedCalc.blockers).toEqual([]);
  expect(loopedCalc.claim.coverage).toEqual([
    expect.objectContaining({
      kind: "loop",
      ref: expect.stringContaining("cycle members 11, 12, 20, 30"),
    }),
  ]);
  expect(loopedCalc.notes.some((n) => n.kind === "loop" && n.text.includes("11, 12, 20, 30"))).toBe(
    true,
  );
  expect(loopedCalc.claim.kind).toBe("incomplete");
  expect(loopedCalc.totals.requiredEspInWg).toBeNull();
  expect(loopedCalc.totals.supply.knownInWg).toBeGreaterThan(0);

  const cut = makeLoopSnap(true);
  const cutCalc = buildCalc({
    snapshot: cut,
    grids,
    inputs: inputsFor(cut, {
      endCfm: { 40: 200, 50: 200 },
      drops: { 20: 0.02, 30: 0.02, 40: 0.05, 50: 0.03 },
    }),
    roster,
    fan: { unitId: 100, portIndex: 0 },
  });
  expect(cutCalc.claim.coverage).toEqual([]);
  expect(cutCalc.claim.kind).toBe("complete");
  expect(cutCalc.totals.requiredEspInWg).toBeGreaterThan(0);
});

it("F3: capture.digest detects every meaningful model, geometry, omission, box-candidate, and cohort change while ignoring timing only", () => {
  // Use the explicit assumed-vacant + real C# DuctHealth control so near-port axialIn/partnerVacant
  // measurements are present alongside all real MUAS-local geometry and walk candidates.
  const baseRaw = structuredClone(
    withHealth(withAssumedVacantUnresolved(muasLocal as unknown as DuctSnapshot)),
  );
  baseRaw.phases = { order: ["Existing", "New Construction"], views: [] };
  baseRaw.parameterCohorts = [
    {
      parameter: "PE_M_Fan_ExternalStaticPressure",
      owner: { kind: "instance", id: 14577391 },
      members: [
        { elementId: 14577391, uniqueId: "u-14577391" },
        { elementId: 14577392, uniqueId: "u-14577392" },
      ],
      basis: baseRaw.document.readAt,
      complete: true,
    },
  ];
  const baseDigest = toCapture(baseRaw).digest;

  // Timing-only change MUST NOT alter digest.
  const timingOnly = structuredClone(baseRaw);
  timingOnly.document.readAt = "2026-12-20T00:00:00.000Z";
  timingOnly.document.elapsedMs = 999999;
  if (timingOnly.walk) timingOnly.walk.elapsedMs = 888888;
  timingOnly.parameterCohorts![0]!.basis = "2026-12-20T00:00:00.000Z";
  expect(toCapture(timingOnly).digest).toBe(baseDigest);

  const mustChange = (label: string, mutate: (s: DuctSnapshot) => void) => {
    const next = structuredClone(baseRaw);
    mutate(next);
    expect(toCapture(next).digest, label).not.toBe(baseDigest);
  };

  // Adjacency (peer)
  mustChange("peer change", (s) => {
    s.segments[0]!.connectors[0]!.peer = { kind: "unresolved" };
  });
  // Axial offset
  mustChange("axialIn change", (s) => {
    const issue = s.issues.find((i) => i.near && i.near.ports.length > 0)!;
    issue.near!.ports[0]!.axialIn = (issue.near!.ports[0]!.axialIn ?? 0) + 0.25;
  });
  // Vacancy flag
  mustChange("partnerVacant change", (s) => {
    const issue = s.issues.find((i) => i.near && i.near.ports.length > 0)!;
    issue.near!.ports[0]!.partnerVacant = !issue.near!.ports[0]!.partnerVacant;
  });
  // Search box width
  mustChange("candidateBoxIn change", (s) => {
    s.tolerances = { candidateBoxIn: 48 };
  });
  // Candidate count
  mustChange("candidateCount change", (s) => {
    s.walk!.candidates[0]!.candidateCount += 1;
  });
  // Box-only candidate ID preserved (review-2 S1: 7939081 at 8734004:1 in MUAS-local)
  mustChange("box-only candidateId 7939081 removal", (s) => {
    const cand = s.walk!.candidates.find((c) => c.elementId === 8734004 && c.connector === 1)!;
    expect(cand.candidateIds).toContain(7939081);
    cand.candidateIds = cand.candidateIds.filter((id) => id !== 7939081);
  });
  // External candidate ID
  mustChange("external candidateId change", (s) => {
    s.walk!.candidates[0]!.candidateIds.push(999999999);
  });
  // Truncation
  mustChange("walk.truncated change", (s) => {
    s.walk!.truncated = !s.walk!.truncated;
  });
  // Uncovered peers
  mustChange("walk.uncoveredPeers change", (s) => {
    s.walk!.uncoveredPeers = [
      ...(s.walk!.uncoveredPeers ?? []),
      { ref: { elementId: 14577391, connector: 2 }, reason: "read-failed" },
    ];
  });
  // Ordered geometry: reversed polyline, reversed point, reversed facing, reversed phases.order
  mustChange("reversed polyline", (s) => {
    const seg = s.segments.find((x) => x.polyline.length >= 2)!;
    seg.polyline.reverse();
  });
  mustChange("reversed point coordinates", (s) => {
    const n = s.nodes.find((x) => x.point && x.point[0] !== x.point[2])!;
    n.point!.reverse();
  });
  mustChange("reversed facing vector", (s) => {
    const c = s.segments
      .flatMap((x) => x.connectors)
      .find((x) => x.facing && x.facing[0] !== x.facing[2])!;
    c.facing!.reverse();
  });
  mustChange("reversed phases.order", (s) => {
    s.phases!.order.reverse();
  });
  // Cohort owner, members, parameter, completeness
  mustChange("cohort owner", (s) => {
    s.parameterCohorts![0]!.owner = { kind: "type", id: 14577391 };
  });
  mustChange("cohort members", (s) => {
    s.parameterCohorts![0]!.members.push({ elementId: 14577393, uniqueId: "u-14577393" });
  });
  mustChange("cohort parameter", (s) => {
    s.parameterCohorts![0]!.parameter = "PE_M_Fan_AirFlow";
  });
  mustChange("cohort complete", (s) => {
    s.parameterCohorts![0]!.complete = false;
  });
});

it("F4: unresolved and excluded peers never infer joints, never propose heals/tees, never count as open ends, and emit native-peer gaps (vacant control still joins)", () => {
  const baseFc4 = nativeResponseSchema("ducts.snapshot.walk").parse(fc4);

  const buildVariant = (
    peerOf6811111:
      | { kind: "vacant" }
      | { kind: "unresolved" }
      | { kind: "excluded"; target: { elementId: number; connector: number } },
  ) => {
    const s = structuredClone(baseFc4);
    const seg6811111 = s.segments.find((x) => x.id === 6811111)!;
    const node6811131 = s.nodes.find((x) => x.id === 6811131)!;
    // Disconnecting 6811111:0 and 6811131:2 separates them into two distinct Revit components.
    node6811131.groupId = "g6811131";
    s.groups = [
      {
        id: "g6811111",
        rootIds: [6811111],
        classifications: ["Return Air"],
        systemNames: ["RA 35"],
        terminalCount: 0,
        elementCount: 1,
        loops: 0,
        issueIds: [],
      },
      {
        id: "g6811131",
        rootIds: [6811131],
        classifications: ["Return Air"],
        systemNames: ["RA 35"],
        terminalCount: 0,
        elementCount: 1,
        loops: 0,
        issueIds: [],
      },
    ];
    const c0 = seg6811111.connectors.find((c) => c.index === 0)!;
    const c2 = node6811131.connectors.find((c) => c.index === 2)!;
    c0.peer = peerOf6811111;
    c2.peer = { kind: "vacant" };
    // Match real C# DuctHealth.Assess output: only positively vacant ports get open-end issues and partnerVacant=true.
    const vacant = peerOf6811111.kind === "vacant";
    s.issues.push({
      id: "open-end:6811131:2",
      kind: "open-end",
      elementId: 6811131,
      connector: 2,
      point: c2.point,
      note: "nothing attached",
      near: {
        ports: [
          {
            elementId: 6811111,
            connector: 0,
            gapIn: 0,
            facingDot: -1,
            axialIn: 0,
            lateralIn: 0,
            partnerVacant: vacant,
          },
        ],
        faces: [],
        bodies: [],
      },
    });
    if (vacant) {
      s.issues.push({
        id: "open-end:6811111:0",
        kind: "open-end",
        elementId: 6811111,
        connector: 0,
        point: c0.point,
        note: "nothing attached",
        near: {
          ports: [
            {
              elementId: 6811131,
              connector: 2,
              gapIn: 0,
              facingDot: -1,
              axialIn: 0,
              lateralIn: 0,
              partnerVacant: true,
            },
          ],
          faces: [],
          bodies: [],
        },
      });
    } else if (s.walk) {
      s.walk.uncoveredPeers.push({
        ref: { elementId: 6811111, connector: 0 },
        reason: peerOf6811111.kind,
      });
    }
    return toCapture(s);
  };

  // Vacant control MUST still infer and propose the join.
  const vacantCap = buildVariant({ kind: "vacant" });
  expect(
    inferJoints(vacantCap).joints.some(
      (j) =>
        (j.a === "6811111:0" && j.b === "6811131:2") ||
        (j.a === "6811131:2" && j.b === "6811111:0"),
    ),
  ).toBe(true);
  expect(
    healPlan(vacantCap)
      .groups.flatMap((g) => g.items)
      .some((item) => item.key === "join:6811111:0|6811131:2"),
  ).toBe(true);

  // Unresolved and excluded states MUST NOT infer a joint, propose a repair, propose a fan tee/join, or mark an open end.
  for (const state of [
    { kind: "unresolved" as const },
    { kind: "excluded" as const, target: { elementId: 999999, connector: 0 } },
  ]) {
    const cap = buildVariant(state);
    expect(
      inferJoints(cap).joints.some(
        (j) =>
          (j.a === "6811111:0" && j.b === "6811131:2") ||
          (j.a === "6811131:2" && j.b === "6811111:0"),
      ),
      `${state.kind} inferJoints`,
    ).toBe(false);
    expect(
      healPlan(cap)
        .groups.flatMap((g) => g.items)
        .some((item) => item.key === "join:6811111:0|6811131:2"),
      `${state.kind} healPlan`,
    ).toBe(false);
    const branches = noRunBranches(
      cap,
      [],
      {
        name: "SA 1",
        groups: ["g1"],
        pricing: new Set(["g1"]),
        shared: new Map(),
        members: new Set([6811111]),
        prices: new Set([6811111]),
        terminals: new Set(),
        units: new Set(),
      },
      {},
    );
    expect(
      branches.get(6811111)?.reasons.some((r) => r.kind === "open" && r.text.includes("6811111")),
      `${state.kind} noRunBranches open`,
    ).toBe(false);
    // Walk through 6811111 via buildCalc (using a synthetic equipment root at 6811111:1) so 6811111
    // is walked and must carry a native-peer coverage gap and zero heal proposals.
    const walkedCap = toCapture({
      ...structuredClone(cap),
      walk: {
        ...TEST_WALK,
        uncoveredPeers: [{ ref: { elementId: 6811111, connector: 0 }, reason: state.kind }],
      },
      nodes: [
        ...structuredClone(cap.nodes),
        {
          uniqueId: uniqueIdOf(900001),
          id: 900001,
          kind: "equipment" as const,
          category: "Mechanical Equipment",
          family: "ProbeFan",
          type: null,
          partType: null,
          levelId: 1,
          point: [286.3167, 599.444, -12.0693],
          groupId: "g6811111",
          systemName: "RA 35",
          classification: "Return Air",
          connectors: [
            {
              index: 0,
              kind: "end" as const,
              point: [286.3167, 599.444, -12.0693],
              shape: "rectangular" as const,
              size: "21.2x20",
              widthIn: 21.188,
              heightIn: 20,
              direction: "out",
              classification: "ReturnAir",
              peer: { kind: "element" as const, target: { elementId: 6811111, connector: 1 } },
            },
          ],
          facts: [],
        },
      ],
      segments: structuredClone(cap.segments).map((seg) =>
        seg.id === 6811111
          ? {
              ...seg,
              connectors: seg.connectors.map((c) =>
                c.index === 1
                  ? {
                      ...c,
                      peer: {
                        kind: "element" as const,
                        target: { elementId: 900001, connector: 0 },
                      },
                    }
                  : c,
              ),
            }
          : seg,
      ),
    });
    const probeRoster: FanPort[] = [
      {
        unitId: 900001,
        portIndex: 0,
        side: "return",
        tag: "PROBE",
        kind: "air-handler",
        source: "ruling",
      },
    ];
    const calc = buildCalc({
      snapshot: walkedCap,
      grids: {},
      inputs: inputsFor(walkedCap),
      roster: probeRoster,
      fan: { unitId: 900001, portIndex: 0 },
    });
    expect(
      calc.claim.coverage.some(
        (g) => g.kind === "native-peer" && g.elementId === 6811111 && g.ref.includes(state.kind),
      ),
      `${state.kind} native-peer coverage gap`,
    ).toBe(true);
    expect(
      calc.blockers.some((b) => b.elementId === 6811111 && b.connector === 0 && b.proposal != null),
      `${state.kind} no proposal on unresolved/excluded port`,
    ).toBe(false);
    const calcBlocker = calc.blockers.find((b) => b.elementId === 6811111 && b.connector === 0);
    expect(calcBlocker?.detail).toContain(state.kind);
    expect(calcBlocker?.proposal).toBeUndefined();
    // Direct walk leaving through 6811111:0 also reports the state in its blocker detail and proposes no heal.
    const g = graphOf(cap);
    const { fans, suggestions } = suggestRoster(cap);
    const w = walkFrom(g, g.byId.get(6811111)!, 0, {
      roster: [...fans, ...suggestions],
      assumeHeals: true,
    });
    expect(w.heals).toEqual([]);
    const blocker = [...w.blockers.values()].find(
      (b) => b.elementId === 6811111 && b.connector === 0,
    );
    expect(blocker?.detail).toContain(state.kind);
    expect(blocker?.proposal).toBeUndefined();
  }
});

it("F6: FC-4 replays 3 in vs 4 in under one digest, search-bound blocker ID does not collide with open-end, and native 3 in repair limit is preserved", () => {
  const capture = toCapture(fc4AssumedVacant());
  const openEnd = capture.issues.find((i) => i.id === "open-end:6034271:3");
  const fr1Port = openEnd?.near?.ports.find((p) => p.elementId === 6404729 && p.connector === 4);
  expect(fr1Port).toBeDefined();
  expect(fr1Port!.gapIn).toBeCloseTo(3.95374287, 6);
  expect(fr1Port!.facingDot).toBeCloseTo(-1, 9);
  expect(fr1Port!.axialIn).toBeCloseTo(-3.0, 6);
  expect(fr1Port!.lateralIn).toBeCloseTo(2.57528296, 6);
  expect(fr1Port!.partnerVacant).toBe(true);
  expect("autoJoin" in fr1Port!).toBe(false);
  expect("opposed" in fr1Port!).toBe(false);
  expect("aligned" in fr1Port!).toBe(false);
  expect(capture.tolerances).toEqual({ candidateBoxIn: 36 });

  const { fans, suggestions } = suggestRoster(capture);
  const roster = [...fans, ...suggestions];
  const fan = { unitId: 6034271, portIndex: 1 };
  const runAt = (cap: typeof capture, gapIn: number) => {
    const firm = {
      ...FIRM_SEED,
      version: `replay-${gapIn}`,
      // FC-4's partner sits 2.575 in off-axis; this replay varies only the gap, so it admits that offset.
      criteria: { ...FIRM_SEED.criteria, autoJoinGapIn: gapIn, maxLateralOffsetIn: 3 },
    };
    const inputs = resolveInputs({
      snapshot: cap,
      firm,
      terminalFlow: { slot: "revit:Flow", ref: "replay" },
    });
    return ductsFanCalcSchema.parse(buildCalc({ snapshot: cap, grids: {}, inputs, roster, fan }));
  };

  const at3 = runAt(capture, 3);
  const at4 = runAt(capture, 4);

  expect(at3.blockers.map((b) => b.id)).toContain("inferred-join:6034271:3");
  expect(at3.blockers.find((b) => b.id === "inferred-join:6034271:3")?.detail).toContain(
    "axial -3.000 in overlap, lateral 2.575 in",
  );
  expect(at3.notes.some((n) => n.kind === "auto-join")).toBe(false);
  expect(at3.totals.requiredEspInWg).toBeNull();

  expect(at4.blockers.map((b) => b.id)).not.toContain("inferred-join:6034271:3");
  expect(
    at4.notes.some(
      (n) =>
        n.kind === "auto-join" &&
        n.text.includes(
          "across 3.954 in (axial -3.000 in overlap, lateral 2.575 in), default ≤4 in, lateral ≤3 in",
        ),
    ),
  ).toBe(true);
  expect(at4.walkedElementIds).toEqual(
    expect.arrayContaining([6034271, 6404729, 6811111, 6811131]),
  );
  expect(at4.basis).not.toBe(at3.basis);

  // Outside-read partner + 40 in search-bound omission in buildChain emit distinct non-colliding blocker IDs.
  const fc4Control = fc4AssumedVacant();
  const fc4Only = toCapture({
    ...fc4Control,
    nodes: fc4Control.nodes.filter((n) => n.id === 6034271),
    segments: [],
  });
  const chainInputs = resolveInputs({
    snapshot: fc4Only,
    firm: {
      ...FIRM_SEED,
      version: "replay-40",
      criteria: { ...FIRM_SEED.criteria, autoJoinGapIn: 40 },
    },
    terminalFlow: { slot: "revit:Flow", ref: "replay" },
  });
  const chainCombined = buildChain({
    snapshot: fc4Only,
    grids: {},
    inputs: chainInputs,
    roster,
    start: { elementId: 6034271, connector: 3 },
    end: { elementId: 6034271 },
    direction: "return",
    flowCfm: 100,
  });
  expect(chainCombined.blockers.map((b) => b.id)).toContain("open-end:6034271:3");
  expect(chainCombined.blockers.map((b) => b.id)).toContain("search-bound:6034271:3");
  expect(chainCombined.notes.some((n) => n.text.includes("exceeds capture search box 36 in"))).toBe(
    true,
  );

  // Outside-read eligible partner report preserved at both 4 in and 3 in.
  const g = graphOf(fc4Only);
  const unit = g.byId.get(6034271)!;
  const walkAt4 = walkFrom(g, unit, 3, {
    roster: [],
    criteria: { autoJoinGapIn: 4, maxLateralOffsetIn: 3 },
  });
  expect(walkAt4.autoJoins).toEqual([]);
  expect([...walkAt4.blockers.values()][0]!.detail).toContain("6404729:4");
  expect([...walkAt4.blockers.values()][0]!.detail).toContain("unavailable outside this read");
  const walkAt3 = walkFrom(g, unit, 3, { roster: [], criteria: { autoJoinGapIn: 3 } });
  expect([...walkAt3.blockers.values()][0]!.detail).toContain("6404729:4");
  expect([...walkAt3.blockers.values()][0]!.detail).toContain("outside this read");

  // Physical repair limit stays 3 in in both TS and native C# DuctHealer.cs.
  expect(HEAL_JOIN_GAP_IN).toBe(3);
  expect(healPlan(capture).groups).toEqual([]);
  const healerSource = readFileSync(
    resolve(
      import.meta.dirname,
      "../../../../../../../dotnet/Pe.Revit.Global/Lib/Mep/DuctHealer.cs",
    ),
    "utf8",
  );
  expect(healerSource).toContain("public const double JoinGapIn = 3.0;");
  expect(healerSource).toContain("if (gap > JoinGapIn)");
  expect(healerSource).not.toContain("AutoJoinGapIn");
});

it("F7 + review-3 S1: PricingInput has no captureDigest override, Capture is frozen, and unissued copies (spread, structuredClone, spoofed digest) are rejected at every public entry point", () => {
  // Compile-time guard: PricingInput must not expose a captureDigest override property.
  type HasCaptureDigest = "captureDigest" extends keyof PricingInput ? true : false;
  const hasCaptureDigest: HasCaptureDigest = false;
  expect(hasCaptureDigest).toBe(false);

  const capture = toCapture(fc4AssumedVacant());
  expect(Object.isFrozen(capture)).toBe(true);
  expect(Object.isFrozen(capture.nodes)).toBe(true);
  expect(Object.isFrozen(capture.segments[0]!.connectors[0]!.peer)).toBe(true);
  expect(() => {
    (capture.nodes as unknown as unknown[]).push({});
  }).toThrow(TypeError);
  expect(() => {
    (capture.segments[0]!.connectors[0] as unknown as { peer: unknown }).peer = {
      kind: "unresolved",
    };
  }).toThrow(TypeError);
  expect(() => {
    (capture as unknown as { digest: string }).digest = "stale";
  }).toThrow(TypeError);

  // Review-3 S1: object spread, spoofed digest, and structuredClone MUST throw at runtime before
  // traversal, caching, or basis generation across every public domain entry point.
  const { fans, suggestions } = suggestRoster(capture);
  const roster = [...fans, ...suggestions];
  const inputs = inputsFor(capture, { slot: "revit:Flow" });
  const spreadCopy = { ...capture } as unknown as typeof capture;
  const spoofedCopy = { ...capture, digest: capture.digest } as unknown as typeof capture;
  const clonedCopy = structuredClone(capture) as unknown as typeof capture;

  for (const bad of [spreadCopy, spoofedCopy, clonedCopy]) {
    expect(() =>
      buildCalc({
        snapshot: bad,
        grids: {},
        inputs,
        roster,
        fan: { unitId: 6034271, portIndex: 1 },
      }),
    ).toThrow(TypeError);
    expect(() =>
      buildChain({
        snapshot: bad,
        grids: {},
        inputs,
        roster,
        start: { elementId: 6034271, connector: 3 },
        end: { elementId: 6811111 },
        direction: "return",
        flowCfm: 100,
      }),
    ).toThrow(TypeError);
    expect(() => graphOf(bad)).toThrow(TypeError);
    expect(() => networkCalcs(bad, {}, {}, designOf({}), FIRM_SEED, 1)).toThrow(TypeError);
    expect(() => healPlan(bad)).toThrow(TypeError);
    expect(() => inferJoints(bad)).toThrow(TypeError);
    expect(() => survey(bad, null)).toThrow(TypeError);
    expect(() => phased(bad, null)).toThrow(TypeError);
  }
});

it("review-3 S2: phase filtering preserves occupied peer as excluded and never invents vacancy or an unruled proximity join", () => {
  // Exact review-3 S2 control: real FC-4 geometry with transition 6811131 on Future and working
  // phase Existing. 6811111:0's native peer was 6811131:2; filtering out 6811131 must preserve
  // that occupied peer as `excluded` rather than turning it `vacant` and inferring a proximity join.
  const base = structuredClone(fc4AssumedVacant());
  base.phases = { order: ["Existing", "New Construction", "Future"], views: [] };
  for (const e of [...base.nodes, ...base.segments]) {
    e.phaseCreated = e.id === 6811131 ? "Future" : "Existing";
  }
  base.groups = [
    {
      id: "g6811111",
      rootIds: [6811111],
      classifications: ["Return Air"],
      systemNames: ["RA 35"],
      terminalCount: 0,
      elementCount: 3,
      loops: 0,
      issueIds: [],
    },
  ];
  const cap = toCapture(base);
  const work = designOf({
    workingPhase: { edit: { by: "human", value: "Existing" } },
  });

  const filtered = phased(cap, work);
  const seg6811111 = filtered.snapshot.segments.find((s) => s.id === 6811111)!;
  const port0 = seg6811111.connectors.find((c) => c.index === 0)!;
  expect(port0.peer).toEqual({
    kind: "excluded",
    target: { elementId: 6811131, connector: 2 },
  });
  expect(filtered.findings.some((f) => f.id === "out-of-phase:6811131")).toBe(true);

  const tol = tolerated(cap, work);
  expect(tol.joints.some((j) => j.a === "6811111:0" || j.b === "6811111:0")).toBe(false);
  expect(tol.findings.some((f) => f.id === "proximity:6404729:5|6811111:0")).toBe(false);
  expect(tol.findings.some((f) => f.id === "out-of-phase:6811131")).toBe(true);
});

it("review-3 L1: generated wire decoder and toCapture both reject inconsistent DuctPeer combinations", () => {
  const schema = nativeResponseSchema("ducts.snapshot.walk");
  const base = structuredClone(fc4);
  const invalidPeers = [
    { kind: "element" },
    { kind: "element", target: null },
    { kind: "excluded" },
    { kind: "excluded", target: null },
    { kind: "vacant", target: { elementId: 1, connector: 0 } },
    { kind: "unresolved", target: { elementId: 1, connector: 0 } },
  ];
  for (const peer of invalidPeers) {
    const raw = structuredClone(base) as unknown as DuctSnapshot;
    (raw.segments[0]!.connectors[0] as unknown as { peer: unknown }).peer = peer;
    expect(schema.safeParse(raw).success, `decoder rejects ${JSON.stringify(peer)}`).toBe(false);
    expect(() => toCapture(raw), `toCapture rejects ${JSON.stringify(peer)}`).toThrow(TypeError);
  }
});

it("review-3 L2: historical pre-DuctPeer captures preserve unresolved peers and absent uncoveredPeers without invented certainty", () => {
  // Raw FC-4 fixture has no independent IsConnected flag on 6034271:3 or 6404729:4, so both stay
  // `unresolved` and produce zero auto-joins or heal proposals until an explicit assumption or live
  // Revit 2025 classification is provided.
  const rawFc4 = toCapture(nativeResponseSchema("ducts.snapshot.walk").parse(fc4));
  const fc4Port3 = rawFc4.nodes
    .find((n) => n.id === 6034271)!
    .connectors.find((c) => c.index === 3)!;
  const fr1Port4 = rawFc4.nodes
    .find((n) => n.id === 6404729)!
    .connectors.find((c) => c.index === 4)!;
  expect(fc4Port3.peer).toEqual({ kind: "unresolved" });
  expect(fr1Port4.peer).toEqual({ kind: "unresolved" });
  expect(rawFc4.issues.filter((i) => i.kind === "open-end")).toEqual([]);
  const g = graphOf(rawFc4);
  const w = walkFrom(g, g.byId.get(6034271)!, 3, {
    roster: [],
    criteria: { autoJoinGapIn: 4 },
    assumeHeals: true,
  });
  expect(w.autoJoins).toEqual([]);
  expect(w.heals).toEqual([]);
  expect(w.uncoveredPeers).toContainEqual(
    expect.objectContaining({ elementId: 6034271, connector: 3, reason: "unresolved" }),
  );

  // Raw MUAS-local and Manual D walks never recorded a peer census, so `uncoveredPeers` stays absent.
  expect("uncoveredPeers" in (muasLocal as { walk: Record<string, unknown> }).walk).toBe(false);
  expect("uncoveredPeers" in (manualD as { walk: Record<string, unknown> }).walk).toBe(false);
});
