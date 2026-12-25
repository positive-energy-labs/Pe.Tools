import { fittingPricingSchema } from "@pe/ducts-contract/fans/calc-read";
import { inputsFor, TEST_WALK } from "../../inputs.fixture.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import type { DuctSnapshot } from "../../types.ts";
import { suggestRoster, type FanPort } from "../../roster.ts";
import {
  keyed,
  slots,
  snapshotOf,
  uniqueIdOf,
  type Connector as Port,
  type Node,
  type Segment,
} from "../../snapshot.fixture.ts";
import { friction, roundSection } from "../../loss-physics.ts";
import { toCapture } from "../../capture.ts";
import { buildCalc as rawBuildCalc } from "./build.ts";
import { grids } from "../../tables.fixture.ts";
import { withHealth } from "../../health.fixture.ts";
import { graphOf as rawGraphOf, walkFrom } from "./walk.ts";
import { assumedFanFlows as rawAssumedFanFlows } from "./assumed-flow.ts";

const buildCalc = (
  input: Omit<Parameters<typeof rawBuildCalc>[0], "snapshot"> & {
    snapshot: Parameters<typeof toCapture>[0];
  },
) => rawBuildCalc({ ...input, snapshot: toCapture(input.snapshot) });
const graphOf = (s: Parameters<typeof toCapture>[0]) => rawGraphOf(toCapture(s));
const assumedFanFlows = (
  s: Parameters<typeof toCapture>[0],
  units: Parameters<typeof rawAssumedFanFlows>[1],
  terminalCfm: Parameters<typeof rawAssumedFanFlows>[2],
  terminalKey: Parameters<typeof rawAssumedFanFlows>[3],
  rulings: Parameters<typeof rawAssumedFanFlows>[4],
) => rawAssumedFanFlows(toCapture(s), units, terminalCfm, terminalKey, rulings);

const port = (
  index: number,
  point: number[],
  facing: number[],
  to: [number, number] | null,
  cls = "SupplyAir",
): Port =>
  ({
    index,
    point,
    facing,
    kind: "end",
    direction: "bidirectional",
    shape: "round",
    diameterIn: 8,
    classification: cls,
    peer: to
      ? { kind: "element", target: { elementId: to[0], connector: to[1] } }
      : { kind: "vacant" },
  }) as Port;
const node = (id: number, kind: string, connectors: Port[], flow?: number) =>
  ({
    uniqueId: uniqueIdOf(id),
    id,
    kind,
    facts: flow == null ? [] : [{ key: "flow", value: flow }],
    connectors,
  }) as unknown as Node;
const duct = (id: number, a: number[], b: number[], connectors: Port[]) =>
  ({
    id,
    uniqueId: uniqueIdOf(id),
    shape: "round",
    diameterIn: 8,
    polyline: [a, b],
    lengthFt: Math.hypot(...a.map((v, i) => v - b[i]!)),
    roughness: { valueFt: 0.0003 },
    connectors,
  }) as unknown as Segment;
const roster = [
  { unitId: 100, portIndex: 0, inletPortIndex: 1, side: "supply", tag: "F", kind: "air-handler" },
] as FanPort[];
function fixture() {
  return snapshotOf({
    walk: TEST_WALK,
    slots: { ...slots, terminalFlow: "named" },
    nodes: [
      node(100, "equipment", [
        port(0, [0, 0, 0], [1, 0, 0], [1, 0]),
        port(1, [0, 0, 0], [-1, 0, 0], [102, 0], "ReturnAir"),
      ]),
      node(102, "terminal", [port(0, [0, 0, 0], [1, 0, 0], [100, 1], "ReturnAir")], 100),
      node(200, "terminal", [port(0, [8, 0, 0], [-1, 0, 0], [2, 1])], 100),
    ],
    segments: [
      duct(
        1,
        [0, 0, 0],
        [4, 0, 0],
        [port(0, [0, 0, 0], [-1, 0, 0], [100, 0]), port(1, [4, 0, 0], [1, 0, 0], null)],
      ),
      duct(
        2,
        [5, 0, 0],
        [8, 0, 0],
        [port(0, [5, 0, 0], [-1, 0, 0], null), port(1, [8, 0, 0], [1, 0, 0], [200, 0])],
      ),
    ],
  });
}

it("extends a join on the assumed walk, charges gap friction, and a rejected ruling drops the proposal", () => {
  const snapshot = fixture();
  const calcSnapshot1 = withHealth(snapshot);
  const input = {
    snapshot: calcSnapshot1,
    inputs: inputsFor(calcSnapshot1),
    roster,
    fan: { unitId: 100, portIndex: 0 },
    grids: {},
    assumeServedFlow: false,
  };
  const sheet = buildCalc(input);
  expect(sheet.totals.requiredEspInWg).toBeNull();
  const expected = friction(roundSection(8), 100, 8, 0.0003).dp + 0.06;
  expect(sheet.totals.requiredEspAssumedInWg).toBeCloseTo(expected, 6);
  const proposal = sheet.blockers.find((b) => b.proposal)!.proposal!;
  expect(proposal).toMatchObject({
    kind: "join",
    pair: ["1:1", "2:0"],
    fittingChange: false,
    gapIn: 12,
  });
  expect(proposal.assumedLegs[0]!.lossInWg).toBeCloseTo(
    friction(roundSection(8), 100, 1, 0.0003).dp,
    8,
  );
  expect(snapshot.segments[0]!.connectors[1]!.peer).toEqual({ kind: "vacant" });
  const rejected = buildCalc({
    ...input,
    inputs: inputsFor(input.snapshot, { rulings: [{ pair: proposal.pair, verdict: "reject" }] }),
  });
  expect(rejected.totals.requiredEspAssumedInWg).toBeNull();
  expect(rejected.blockers.some((b) => b.proposal?.pair.join() === proposal.pair.join())).toBe(
    false,
  );
});

function tappedMain() {
  const snapshot = fixture();
  snapshot.segments[1] = duct(
    2,
    [5, -5, 0],
    [5, 5, 0],
    [port(0, [5, -5, 0], [0, -1, 0], [300, 0]), port(1, [5, 5, 0], [0, 1, 0], [400, 0])],
  );
  snapshot.nodes.push(
    node(300, "terminal", [port(0, [5, -5, 0], [0, 1, 0], [2, 0])], 50),
    node(400, "terminal", [port(0, [5, 5, 0], [0, -1, 0], [2, 1])], 50),
  );
  return withHealth(snapshot);
}
const closeGap = <T extends ReturnType<typeof withHealth>>(s: T, gapIn: number): T => ({
  ...s,
  issues: s.issues.map((i) => ({
    ...i,
    ...(i.near && {
      near: {
        ...i.near,
        ports: i.near.ports.map((p) => (p.gapIn > 6 ? { ...p, gapIn } : p)),
        bodies: i.near.bodies.map((b) =>
          b.tapGapIn != null && b.tapGapIn > 6 ? { ...b, tapGapIn: gapIn } : b,
        ),
      },
    }),
  })),
});

it("proposes a duct-body tap and walks on through the landing duct both ways (R-Q4); the proposed tap is a fitting priced per path", () => {
  const calcSnapshot2 = tappedMain();
  const input = {
    snapshot: calcSnapshot2,
    roster,
    fan: { unitId: 100, portIndex: 0 },
    grids: {},
    inputs: inputsFor(calcSnapshot2, { endCfm: { 300: 50, 400: 50 } }),
  };
  const sheet = buildCalc(input);
  const proposal = sheet.blockers.find((b) => b.proposal)!.proposal!;
  expect(proposal.kind).toBe("tap");
  expect(proposal.to.connector).toBeNull();
  expect(proposal.gapIn).toBeCloseTo(8);
  expect(sheet.assumed.paths.some((p) => p.end.kind === "joins-other-fan")).toBe(false);
  expect(
    sheet.assumed.paths
      .filter((p) => p.side === "supply")
      .map((p) => p.end.elementId)
      .sort(),
  ).toEqual([300, 400]);
  for (const id of ["2:>0", "2:>1"]) {
    expect(sheet.assumed.legs[id]).toMatchObject({ flowCfm: 50 });
    expect(sheet.assumed.legs[id]!.lossInWg).toBeCloseTo(
      friction(roundSection(8), 50, 5, 0.0003).dp,
      8,
    );
  }
  const all = [...sheet.blockers, ...sheet.assumed.blockers];
  expect(all.some((b) => b.kind === "unknown-drop")).toBe(false);
  const blocked = all.find((b) => b.fitting?.startsWith("proposed:"))!;
  expect(blocked.kind).toBe("not-priced");
  const row = sheet.fittings.find((f) => f.key === blocked.fitting)!;
  expect(row).toMatchObject({ family: "proposed tap", proposed: { kind: "tap", path: "branch" } });
  expect(row.candidates.map((c) => c.rule)).toContain("tap-std");
  expect(sheet.totals.requiredEspAssumedInWg).toBeNull();
  const priced = buildCalc({
    ...input,
    inputs: inputsFor(input.snapshot, {
      endCfm: { 300: 50, 400: 50 },
      fittingDrops: {
        [keyed(`proposed:${proposal.pair.join("|")}>300`)]: 0.02,
        [keyed(`proposed:${proposal.pair.join("|")}>400`)]: 0.05,
      },
    }),
  });
  const known = (end: number) =>
    priced.assumed.paths.find((p) => p.side === "supply" && p.end.elementId === end)!.knownInWg;
  expect(known(400) - known(300)).toBeCloseTo(0.03, 9);
  expect(priced.totals.requiredEspAssumedInWg).toBeCloseTo(
    0.06 +
      friction(roundSection(8), 100, 4, 0.0003).dp +
      friction(roundSection(8), 100, 8 / 12, 0.0003).dp +
      0.05 +
      friction(roundSection(8), 50, 5, 0.0003).dp,
    6,
  );
  expect(priced.totals.requiredEspInWg).toBeNull();
  const nearTap = closeGap(input.snapshot, 4);
  const accepted = buildCalc({
    ...input,
    snapshot: nearTap,
    inputs: inputsFor(nearTap, {
      endCfm: { 300: 50, 400: 50 },
      fittingDrops: {
        [keyed(`proposed:${proposal.pair.join("|")}>300`)]: 0.02,
        [keyed(`proposed:${proposal.pair.join("|")}>400`)]: 0.05,
      },
      rulings: [{ pair: proposal.pair, verdict: "accept" }],
    }),
  });
  expect(accepted.totals.requiredEspInWg).not.toBeNull();
  if (grids["SD5-9"]) {
    const tabled = buildCalc({
      ...input,
      grids,
      inputs: inputsFor(input.snapshot, { endCfm: { 300: 50, 400: 50 } }),
    });
    const rows = tabled.fittings.filter((f) => f.proposed?.kind === "tap");
    expect(rows.map((f) => [f.proposed!.toward, f.rule, f.table, f.ruleSource]).sort()).toEqual([
      [300, "tap-std", "SD5-9", "matched"],
      [400, "tap-std", "SD5-9", "matched"],
    ]);
    expect(rows.every((f) => f.lossInWg != null && f.lossInWg > 0)).toBe(true);
  }
});

it.each([
  ["leaves the read on one side", [300], false],
  ["leaves the read on both sides", [300, 400], false],
  ["is open on both sides", [300, 400], true],
] as const)(
  "a proposed tap whose main %s still answers, and each way keeps its own price",
  (_, gone, vacant) => {
    const whole = tappedMain();
    const read = {
      ...whole,
      nodes: whole.nodes.filter((n) => !gone.some((id) => id === n.id)),
      segments: whole.segments.map((s) =>
        vacant && s.id === 2
          ? {
              ...s,
              connectors: s.connectors.map((c) => ({ ...c, peer: { kind: "vacant" as const } })),
            }
          : s,
      ),
    };
    const input = { snapshot: read, roster, fan: { unitId: 100, portIndex: 0 }, grids: {} };
    const sheet = buildCalc({ ...input, inputs: inputsFor(read) });
    const proposed = sheet.fittings.filter((f) => f.proposed);
    expect(proposed).toHaveLength(2);
    const ways = proposed.map((f) => f.key.slice(f.key.indexOf(">") + 1));
    expect(ways).toEqual([
      `${uniqueIdOf(2)}:0`,
      gone.length === 1 ? uniqueIdOf(400) : `${uniqueIdOf(2)}:1`,
    ]);
    expect(
      sheet.assumed.blockers.filter((b) => b.detail.includes("outside this read")),
    ).toHaveLength(vacant ? 0 : gone.length);
    const typed = buildCalc({
      ...input,
      inputs: inputsFor(read, {
        fittingDrops: { [proposed[0]!.key]: 0.02, [proposed[1]!.key]: 0.05 },
      }),
    });
    const tapDrops = typed.assumed.paths
      .filter((p) => p.side === "supply")
      .map((p) => typed.assumed.legs[p.legIds.find((id) => id.includes(":fitting>"))!]!.lossInWg);
    expect(tapDrops.sort()).toEqual([0.02, 0.05]);
  },
);

it("occupied mouths require a risky tee, preserve both branches, and cross-air-type proposals are refused unless the person accepts that pair", () => {
  const snapshot = fixture();
  snapshot.segments[1]!.connectors[0]!.peer = {
    kind: "element",
    target: { elementId: 900, connector: 0 },
  };
  snapshot.nodes.push(node(900, "fitting", [port(0, [5, 0, 0], [1, 0, 0], [2, 0])]));
  const calcSnapshot3 = withHealth(snapshot);
  const input = {
    snapshot: calcSnapshot3,
    inputs: inputsFor(calcSnapshot3),
    roster,
    fan: { unitId: 100, portIndex: 0 },
    grids: {},
  };
  const sheet = buildCalc(input);
  const p = sheet.blockers.find((b) => b.proposal)!.proposal!;
  expect(p).toMatchObject({
    kind: "tee",
    fittingChange: true,
    risk: expect.stringContaining("Riskiest"),
  });
  expect(sheet.assumed.paths.some((p) => p.end.elementId === 200)).toBe(true);
  expect(sheet.assumed.blockers.some((b) => b.kind === "unknown-drop")).toBe(false);
  expect(
    sheet.assumed.blockers.some(
      (b) => b.kind === "not-priced" && b.fitting?.startsWith("proposed:"),
    ),
  ).toBe(true);
  for (const c of snapshot.segments[1]!.connectors) c.classification = "ReturnAir";
  const cross = closeGap(withHealth(snapshot), 4.8);
  const silent = walkFrom(graphOf(cross), snapshot.nodes[0]!, 0, {
    roster,
    assumeHeals: true,
  });
  expect(silent.heals).toEqual([]);
  expect([...silent.blockers.values()].some((b) => b.proposal)).toBe(false);
  const walk = walkFrom(graphOf(cross), snapshot.nodes[0]!, 0, {
    roster,
    assumeHeals: true,
    rulings: [{ pair: p.pair, verdict: "accept" }],
  });
  expect(walk.heals.map((h) => h.proposal.pair)).toEqual([p.pair]);
  expect([...walk.blockers.values()].some((b) => b.proposal)).toBe(false);
});

it("a capped mouth 2.6 in from an open end proposes replacing the cap with a transition, priced on one straight path by a transition table, never a tee (C3)", () => {
  const snapshot = fixture();
  const gap = 2.6 / 12;
  const rect = (p: Port) =>
    Object.assign(p, { shape: "rectangular", diameterIn: undefined, widthIn: 30, heightIn: 30 });
  snapshot.segments[1] = {
    ...duct(
      2,
      [4 + gap, 0, 0],
      [8, 0, 0],
      [
        rect(port(0, [4 + gap, 0, 0], [-1, 0, 0], [900, 0])),
        rect(port(1, [8, 0, 0], [1, 0, 0], [200, 0])),
      ],
    ),
    shape: "rectangular",
    diameterIn: undefined,
    widthIn: 30,
    heightIn: 30,
  };
  snapshot.nodes.push(node(900, "cap", [rect(port(0, [4 + gap, 0, 0], [1, 0, 0], [2, 0]))]));
  const s = withHealth(snapshot);
  const input = {
    snapshot: s,
    inputs: inputsFor(s),
    roster,
    fan: { unitId: 100, portIndex: 0 },
    grids,
  };
  const sheet = buildCalc(input);
  const proposals = sheet.blockers.flatMap((b) => (b.proposal ? [b.proposal] : []));
  expect(proposals.some((p) => p.kind === "tee")).toBe(false);
  const p = proposals[0]!;
  expect(p).toMatchObject({
    kind: "transition",
    pair: ["1:1", "2:0"],
    fittingChange: true,
    replaces: { elementId: 900 },
    risk: "Remove end cap 900 and fit a transition; fitting loss required",
  });
  expect(p.gapIn).toBeCloseTo(2.6, 3);
  const key = keyed(`proposed:${p.pair.join("|")}>straight`);
  const rows = sheet.fittings.filter((f) => f.proposed);
  expect(rows.map((f) => f.key)).toEqual([key]);
  expect(rows[0]).toMatchObject({
    proposed: { kind: "transition", path: "straight", toward: null },
    rule: "trx-grille",
    table: null,
    ruleSource: "matched",
    unpriced: expect.stringContaining("outside table"),
  });
  expect(rows[0]!.lossInWg).toBeNull();
  expect(rows[0]!.elementId).toBeNull();
  expect(fittingPricingSchema.array().safeParse(sheet.fittings).error?.issues ?? []).toEqual([]);
  const path = sheet.assumed.paths.find((x) => x.end.elementId === 200)!;
  expect(path.blockerIds).toEqual([expect.stringContaining("not-priced:")]);
  const fittingLegs = path.legIds.filter(
    (id) => id.startsWith("heal:") && id.includes(":fitting>"),
  );
  expect(fittingLegs).toEqual([`heal:1:1|2:0:fitting>2`]);
  expect(sheet.assumed.legs[fittingLegs[0]!]!.lossSource.ref).toContain("outside table");
  const typed = buildCalc({ ...input, inputs: inputsFor(s, { fittingDrops: { [key]: 0.05 } }) });
  expect(typed.fittings.find((f) => f.key === key)).toMatchObject({ typed: 0.05, lossInWg: 0.05 });
});

it("derived served-terminal flow supplies assumed ESP, preserves missing designer flow on known, and discloses connector fallback", () => {
  const snapshot = fixture();
  snapshot.segments = [
    duct(
      1,
      [0, 0, 0],
      [4, 0, 0],
      [port(0, [0, 0, 0], [-1, 0, 0], [100, 0]), port(1, [4, 0, 0], [1, 0, 0], [400, 1])],
    ),
  ];
  snapshot.nodes.push(
    node(400, "equipment", [
      port(1, [4, 0, 0], [-1, 0, 0], [1, 1]),
      port(0, [8, 0, 0], [1, 0, 0], [200, 0]),
    ]),
  );
  snapshot.nodes[2]!.connectors[0]!.peer = {
    kind: "element",
    target: { elementId: 400, connector: 0 },
  };
  snapshot.nodes[2]!.facts = [
    { key: "flow", value: 200, unit: "cfm", provenance: "designer-stated" },
  ];
  const calcSnapshot4 = withHealth(snapshot);
  const input = {
    snapshot: calcSnapshot4,
    inputs: inputsFor(calcSnapshot4),
    roster: [...roster, { ...roster[0]!, unitId: 400 }],
    fan: { unitId: 100, portIndex: 0 },
    grids: {},
  };
  const without = buildCalc({ ...input, assumeServedFlow: false });
  const withFlow = buildCalc(input);
  expect(without.totals.requiredEspAssumedInWg).toBeNull();
  expect(withFlow.totals.requiredEspAssumedInWg).not.toBeNull();
  expect(withFlow.totals.requiredEspInWg).toBeNull();
  expect(withFlow.assumed.legs["1:0>1"]!.flowCfm).toBe(100);
  expect(withFlow.blockers.some((b) => b.kind === "no-flow")).toBe(true);
  expect(
    Object.values(withFlow.assumed.legs).some((l) =>
      l.flowSource?.includes("derived from served terminals (assumed)"),
    ),
  ).toBe(true);
  expect(
    withFlow.notes.some((i) => i.text.includes("derived from served terminals (assumed)")),
  ).toBe(true);
  const fallbackSnapshot = structuredClone(snapshot);
  for (const n of fallbackSnapshot.nodes) n.facts = [];
  fallbackSnapshot.nodes[0]!.connectors[0]!.flowCfm = 90;
  const fallback = buildCalc({
    ...input,
    snapshot: fallbackSnapshot,
    inputs: inputsFor(fallbackSnapshot),
  });
  expect(fallback.notes.some((i) => i.text.includes("unit connector flowCfm (assumed)"))).toBe(
    false,
  );
  expect(fallback.assumed.blockers.some((b) => b.kind === "no-flow")).toBe(true);
  expect(fallback.totals.requiredEspAssumedInWg).toBeNull();
});

it("an accepted pair takes priority over a nearer automatic join", () => {
  const snapshot = fixture();
  snapshot.nodes.push(node(250, "terminal", [port(0, [4.1, 0, 0], [-1, 0, 0], null)], 50));
  const calcSnapshot5 = closeGap(withHealth(snapshot), 4.8);
  const input = {
    snapshot: calcSnapshot5,
    inputs: inputsFor(calcSnapshot5),
    roster,
    fan: { unitId: 100, portIndex: 0 },
    grids: {},
  };
  const ordinary = buildCalc(input);
  expect(ordinary.paths.some((p) => p.end.elementId === 250)).toBe(true);
  const accepted = buildCalc({
    ...input,
    inputs: inputsFor(input.snapshot, { rulings: [{ pair: ["1:1", "2:0"], verdict: "accept" }] }),
  });
  expect(accepted.paths.some((p) => p.end.elementId === 200)).toBe(true);
  expect(accepted.paths.some((p) => p.end.elementId === 250)).toBe(false);
});

it("a proposed join's turn at the fan root is priced on its path, not by the unit's own drop", () => {
  const snapshot = fixture();
  snapshot.segments = [];
  snapshot.nodes[0]!.connectors[0]!.peer = { kind: "vacant" };
  snapshot.nodes[0]!.connectors[0]!.facing = [0, 1, 0];
  snapshot.nodes[2]!.connectors[0]!.peer = { kind: "vacant" };
  snapshot.nodes[2]!.connectors[0]!.point = [1, 0, 0];
  const calcSnapshot6 = withHealth(snapshot);
  const sheet = buildCalc({
    snapshot: calcSnapshot6,
    roster,
    fan: { unitId: 100, portIndex: 0 },
    grids: {},
    inputs: inputsFor(calcSnapshot6, { drops: { 100: 0.02 } }),
  });
  const proposal = sheet.blockers.find((b) => b.proposal)!.proposal!;
  expect(proposal.fittingChange).toBe(true);
  expect(sheet.totals.requiredEspAssumedInWg).toBeNull();
  const blocked = sheet.assumed.blockers.find((b) => b.fitting?.startsWith("proposed:"))!;
  expect(blocked.fitting).toBe(keyed(`proposed:${proposal.pair.join("|")}>200`));
  expect(sheet.fittings.find((f) => f.key === blocked.fitting)).toMatchObject({
    proposed: { kind: "join", toward: 200 },
    candidates: [],
  });
  const typed = buildCalc({
    snapshot: calcSnapshot6,
    roster,
    fan: { unitId: 100, portIndex: 0 },
    grids: {},
    inputs: inputsFor(calcSnapshot6, {
      fittingDrops: { [keyed(`proposed:${proposal.pair.join("|")}>200`)]: 0.02 },
    }),
  });
  expect(typed.totals.requiredEspAssumedInWg).toBeCloseTo(
    0.08 + friction(roundSection(8), 100, 1, 0.0003).dp,
    6,
  );
  expect(typed.totals.requiredEspInWg).toBeNull();
  expect(Object.values(typed.assumed.legs).map((l) => l.evidence)).toContainEqual({
    kind: "drop",
    value: expect.objectContaining({
      value: 0.02,
      source: "Work",
      author: "human",
      ref: "work:test",
    }),
  });
});

const retained =
  "C:/Users/kaitp/source/repos/Pe.Tools/.artifacts/tmp/ducts-sheet/chadds-snapshot-health.json";
it.skipIf(!existsSync(retained))(
  "retained Chadds: compare assumptions with and without served-terminal derivation",
  () => {
    const snapshot = (JSON.parse(readFileSync(retained, "utf8")) as { result: DuctSnapshot })
      .result;
    const r = suggestRoster(snapshot),
      roster = [...r.fans, ...r.suggestions];
    const results = roster.map((fan) => {
      const input = {
        snapshot,
        roster,
        fan,
        inputs: inputsFor(snapshot, { slot: "revit:Flow" }),
        grids,
      };
      const withFlow = buildCalc(input),
        without = buildCalc({ ...input, assumeServedFlow: false });
      return {
        unitId: fan.unitId,
        portIndex: fan.portIndex,
        mark: fan.tag,
        withFlow: withFlow.totals,
        without: without.totals,
        proposals: withFlow.blockers.filter((b) => b.proposal).map((b) => b.proposal),
        withoutBlockers: without.assumed.blockers.map((b) => ({
          kind: b.kind,
          elementId: b.elementId,
        })),
        derivedInputs: withFlow.notes.filter((i) => i.kind === "assumed-flow"),
        assumedBlockers: withFlow.assumed.blockers.map((b) => ({
          kind: b.kind,
          elementId: b.elementId,
          detail: b.detail,
        })),
      };
    });
    const muas = results.find((r) => r.unitId === 14577391)!;
    expect(muas.proposals.length).toBeGreaterThan(0);
    expect(muas.withFlow.requiredEspInWg).toBeNull();
    if (process.env.HEAL_OUT)
      writeFileSync(
        process.env.HEAL_OUT,
        JSON.stringify({
          tableSource: "same retained offline tables as census.tmp.test.ts",
          results,
        }),
      );
  },
  300000,
);

it("assumed flow borrows a receiving unit's flow only through its intake, never from a co-source on a shared trunk", () => {
  const units = (bDirection: "in" | "out", aKind: FanPort["kind"] = "muas") => {
    const dir = (p: Port, d: string): Port => ({ ...p, direction: d });
    const snapshot = snapshotOf({
      walk: TEST_WALK,
      slots: { ...slots, terminalFlow: "named" },
      nodes: [
        node(300, "equipment", [
          dir(port(0, [0, 0, 0], [1, 0, 0], [10, 0]), "out"),
          dir(port(1, [0, 0, 0], [-1, 0, 0], null), "in"),
        ]),
        node(400, "equipment", [
          dir(port(0, [4, 0, 0], [-1, 0, 0], [10, 1]), bDirection),
          dir(port(1, [4, 0, 0], [1, 0, 0], [402, 0], "ReturnAir"), "in"),
        ]),
        node(402, "terminal", [port(0, [4, 0, 0], [-1, 0, 0], [400, 1], "ReturnAir")], 150),
      ],
      segments: [
        duct(
          10,
          [0, 0, 0],
          [4, 0, 0],
          [port(0, [0, 0, 0], [-1, 0, 0], [300, 0]), port(1, [4, 0, 0], [1, 0, 0], [400, 0])],
        ),
      ],
    });
    const units = [
      { unitId: 300, portIndex: 0, inletPortIndex: 1, side: "supply", tag: "A", kind: aKind },
      {
        unitId: 400,
        portIndex: 0,
        inletPortIndex: 1,
        side: "supply",
        tag: "B",
        kind: "air-handler",
      },
    ] as FanPort[];
    const inputs = inputsFor(snapshot);
    return assumedFanFlows(
      snapshot,
      units,
      (id) => inputs.terminals[String(id)]?.cfm.value ?? null,
      JSON.stringify(inputs.terminals),
      {},
    );
  };
  expect(units("in").get("300:0")?.cfm).toBe(150);
  expect(units("out").get("300:0")).toBeUndefined();
  expect(units("in", "erv").get("300:0")).toBeUndefined();
});

it("a join ruled over 6 in does not count: the calculation leaves that gap open", () => {
  const snapshot = withHealth(fixture());
  const input = {
    snapshot,
    inputs: inputsFor(snapshot),
    roster,
    fan: { unitId: 100, portIndex: 0 },
    grids: {},
    assumeServedFlow: false,
  };
  const proposal = buildCalc(input).blockers.find((b) => b.proposal)!.proposal!;
  expect(proposal.gapIn).toBe(12);
  const ruled = buildCalc({
    ...input,
    inputs: inputsFor(snapshot, { rulings: [{ pair: proposal.pair, verdict: "accept" }] }),
  });
  expect(ruled.totals.requiredEspInWg).toBeNull();
  expect(ruled.blockers.find((b) => b.kind === "inferred-join")?.proposal?.pair).toEqual(
    proposal.pair,
  );
});
