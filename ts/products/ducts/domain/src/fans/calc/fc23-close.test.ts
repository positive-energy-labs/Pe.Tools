import { keyed, uidIn } from "../../snapshot.fixture.ts";
import { inputsFor } from "../../inputs.fixture.ts";
import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";

import type { ConnectorPairRuling } from "../../kernel/inferred-joins.ts";
import { toCapture } from "../../capture.ts";
import { healPlan } from "../../heal.ts";
import type { Grids } from "../../loss-grid.ts";
import { suggestRoster } from "../../roster.ts";
import type { DuctSnapshot } from "../../types.ts";
import { assumedFanFlows } from "./assumed-flow.ts";
import { buildCalc, type BuildCalcInput } from "./build.ts";
import type { EndRuling, Calc } from "./types.ts";

const CHADDS =
  "C:/Users/kaitp/source/repos/Pe.Tools/.artifacts/tmp/ducts-sheet/chadds-snapshot-health.json";
const FC23 = 13760867;
const OTHER_FC23 = 8732550;
const RV25 = 13770618;
const RV7 = 6953852;

const load = () => {
  const rawSnap = (
    JSON.parse(readFileSync(CHADDS, "utf8").replace(/^\uFEFF/, "")) as { result: DuctSnapshot }
  ).result;
  const snap = toCapture(rawSnap);
  const r = suggestRoster(snap);
  return { rawSnap, snap, roster: [...r.fans, ...r.suggestions] };
};

it("Chadds RA 37 leaves both side-tapped stubs open even if Revit reports zero", ({ skip }) => {
  if (!existsSync(CHADDS)) {
    const reason = `Skipping Chadds RA 37 replay because the retained capture is missing: ${CHADDS}`;
    console.warn(reason);
    skip(reason);
  }
  const { rawSnap } = load();
  const ids = [14663504, 14663546];
  expect(rawSnap.systems.find((system) => system.name === "RA 37")?.isWellConnected).toBe(false);
  const segments = rawSnap.segments.filter((segment) => ids.includes(segment.id));
  expect(segments.map((segment) => segment.id).sort()).toEqual(ids);
  for (const segment of segments)
    segment.connectors.find((connector) => connector.index === 1)!.flowCfm = 0;
  const plan = healPlan(toCapture(rawSnap));
  for (const id of ids) {
    expect(
      plan.groups.flatMap((group) => group.items).some((item) => item.key === `cap:${id}:1`),
    ).toBe(false);
    expect(plan.hard.get(keyed(`open-end:${id}:1`, uidIn(rawSnap)))?.note).toContain(
      "flow unknown",
    );
  }
});

const gaps = (bs: Calc["blockers"]) => bs.filter((b) => b.kind !== "not-priced");
const ids = (bs: Calc["blockers"]) =>
  gaps(bs)
    .map((b) => b.id)
    .sort();
const noFlow = (s: Calc) =>
  [...s.blockers, ...s.assumed.blockers].filter((b) => b.kind === "no-flow").map((b) => b.id);
const CONSTANT = { title: "stub", xLabel: "x", x: [], grid: [0.1] };
const stubGrids = new Proxy({}, { get: () => new Proxy({}, { get: () => CONSTANT }) }) as Grids;

function closeFromPage(input: BuildCalcInput, seed: ConnectorPairRuling[] = []) {
  const rulings: ConnectorPairRuling[] = [...seed];
  const drops: Record<number, number> = {};
  const fittingDrops: Record<string, number> = {};
  const read = () =>
    buildCalc({
      ...input,
      inputs: inputsFor(input.snapshot, {
        slot: "revit:Flow",
        endRulings: input.inputs.rulings.ends,
        rulings,
        drops,
        fittingDrops,
      }),
    });
  let closed = read();
  for (let round = 0; round < 8; round++) {
    let changed = false;
    for (const b of [...closed.blockers, ...closed.assumed.blockers]) {
      const row = closed.fittings.find((f) => f.key === b.fitting);
      if (row?.proposed && !row.candidates.length && fittingDrops[row.key] == null) {
        fittingDrops[row.key] = 0.05;
        changed = true;
      }
    }
    for (const b of gaps([...closed.blockers, ...closed.assumed.blockers])) {
      if (b.kind === "unknown-drop" && drops[b.elementId] == null) {
        drops[b.elementId] = 0.05;
        changed = true;
      }
      for (const pair of [
        b.proposal?.pair,
        b.kind === "inferred-join" ? b.closer.candidate?.pair : undefined,
      ])
        if (pair && !rulings.some((r) => r.pair.every((p) => pair.includes(p)))) {
          rulings.push({ pair, verdict: "accept" });
          changed = true;
        }
    }
    if (!changed) break;
    closed = read();
  }
  return { closed, rulings, drops, fittingDrops };
}

it.skipIf(!existsSync(CHADDS))(
  "FC-23 13760867 on Chadds: siblings carry nothing, walked stubs propose each other, a capped end is no end, and closing topology retains missing inflows",
  () => {
    const { snap, roster } = load();
    const input: BuildCalcInput = {
      snapshot: snap,
      fan: { unitId: FC23, portIndex: 1 },
      roster,
      grids: {},
      inputs: inputsFor(snap, { slot: "revit:Flow" }),
    };
    const sheet = buildCalc(input);

    expect(noFlow(sheet).sort()).toEqual(
      [
        keyed("no-flow:13771684:0", uidIn(snap)),
        keyed("no-flow:13771684:0", uidIn(snap)),
        keyed("no-flow:13975612:1", uidIn(snap)),
        keyed("no-flow:13975612:1", uidIn(snap)),
      ].sort(),
    );
    const siblings = sheet.paths.filter((p) => p.end.kind === "sibling-fan");
    expect(siblings.map((p) => `${p.side}:${p.end.elementId}:${p.end.fan!.unitId}`).sort()).toEqual(
      [`return:13926753:${RV7}`, `supply:13889080:${RV25}`],
    );
    expect(sheet.notes).toContainEqual({
      kind: "sibling",
      text: `sibling RV-7 at 10\u2033 tapadjustable: reached at its inlet on this fan's return side; shares the trunk`,
      value: null,
    });
    expect(sheet.notes).toContainEqual({
      kind: "sibling",
      text: `sibling RV-25 at 10\u2033 duct: reached at its discharge on this fan's supply side; shares the trunk`,
      value: null,
    });
    for (const p of siblings) {
      const others = sheet.paths.filter((q) => q !== p && q.side === p.side);
      for (const id of p.legIds.slice(0, -1))
        expect(
          others.some((q) => q.legIds.includes(id)),
          `${p.side} ${id}`,
        ).toBe(true);
      expect(sheet.legs[p.legIds.at(-1)!]).toMatchObject({ flowCfm: 0, lossInWg: 0 });
      for (const b of p.blockerIds)
        expect(
          others.some((q) => q.blockerIds.includes(b)),
          `${p.side} ${b}`,
        ).toBe(true);
    }
    expect(sheet.notes).toContainEqual({
      kind: "inflow",
      text: `inflow from RV-25 at 6\u2033 tapadjustable: missing flow`,
      value: null,
    });

    const supply = sheet.paths.filter((p) => p.side === "supply");
    expect(supply.length).toBeGreaterThan(0);
    for (const p of supply) {
      const ok =
        p.end.kind === "terminal" ||
        p.end.kind === "open-end" ||
        ((p.end.kind === "roster-fan-port" ||
          p.end.kind === "joins-other-fan" ||
          p.end.kind === "sibling-fan") &&
          !!p.end.fan);
      expect(ok, `${p.end.kind} ${p.end.elementId} fan=${JSON.stringify(p.end.fan)}`).toBe(true);
    }
    expect(
      supply
        .filter((p) => p.end.kind === "terminal")
        .map((p) => p.end.elementId)
        .sort((a, b) => a - b),
    ).toEqual([8728502, 8728554, 8728636, 8728831, 8728974, 13883887]);
    expect(supply.some((p) => p.end.kind === "open-end" && p.end.elementId === 8734004)).toBe(true);

    const trunk = sheet.blockers.find((b) => b.id === keyed("open-end:13771256:0", uidIn(snap)))!;
    expect(trunk.closer.kind).toBe("heal");
    expect(trunk.proposal).toMatchObject({ kind: "tee", pair: ["13771256:0", "13771267:1"] });

    expect(
      sheet.blockers.find((b) => b.id === keyed("inferred-join:14663504:1", uidIn(snap)))!.proposal,
    ).toMatchObject({ kind: "join", pair: ["14663504:1", "14663546:1"], fittingChange: true });
    expect(
      sheet.blockers.find((b) => b.id === keyed("inferred-join:14663546:1", uidIn(snap)))!.proposal,
    ).toMatchObject({ kind: "join", pair: ["14663546:1", "14663504:1"] });
    expect(
      sheet.blockers.find((b) => b.id === keyed("open-end:8734004:1", uidIn(snap)))!.proposal,
    ).toBeUndefined();

    const endRulings: EndRuling[] = [
      { end: { elementId: 8734004, connector: 1 }, verdict: "capped" },
    ];
    const capped = buildCalc({
      ...input,
      inputs: inputsFor(snap, { slot: "revit:Flow", endRulings }),
    });
    expect(
      [...capped.blockers, ...capped.assumed.blockers].some((b) => b.elementId === 8734004),
    ).toBe(false);
    expect(
      [...capped.paths, ...capped.assumed.paths].some((p) => p.end.elementId === 8734004),
    ).toBe(false);
    expect(capped.notes).toContainEqual({
      kind: "capped",
      text: "an open end on 12\u2033x6\u2033 duct ruled capped",
      value: null,
    });
    expect(capped.basis).not.toBe(sheet.basis);

    const blind = closeFromPage({
      ...input,
      inputs: inputsFor(snap, { slot: "revit:Flow", endRulings }),
    });
    expect(blind.rulings.map((r) => r.pair.join(">"))).toEqual([
      "13771256:0>13771267:1",
      "14517389:0>14663504:0",
      "14663546:0>14663504:0",
      "14663546:1>14663504:1",
      "13970017:1>14041958:1",
      "13970017:1>13770924",
      "14041958:1>13770924",
      "14663546:0>14663850:1",
    ]);
    expect(
      Object.keys(blind.drops)
        .map(Number)
        .sort((x, y) => x - y),
    ).toEqual([13760866]);
    expect(Object.keys(blind.fittingDrops)).toEqual([
      keyed("proposed:14663546:0|14663850:1>14663850", uidIn(snap)),
    ]);
    const missing = [
      keyed("no-flow:13771684:0", uidIn(snap)),
      keyed("no-flow:13975612:1", uidIn(snap)),
    ];
    const met = [keyed("backflow:13771256:7", uidIn(snap)), ...missing].sort();
    expect(ids(blind.closed.blockers)).toEqual(met);
    expect(ids(blind.closed.assumed.blockers)).toEqual(met);
    expect(blind.closed.claim.kind).toBe("incomplete");
    const returnTerminals = (s: Calc) =>
      s.paths
        .filter((p) => p.side === "return" && p.end.kind === "terminal")
        .map((p) => p.end.elementId)
        .sort((a, b) => a - b);
    expect(returnTerminals(blind.closed)).toEqual([13884018, 14584961, 14663850]);
    const blindPriced = buildCalc({
      ...input,
      grids: stubGrids,
      inputs: inputsFor(snap, {
        slot: "revit:Flow",
        endRulings,
        rulings: blind.rulings,
        drops: blind.drops,
        fittingDrops: blind.fittingDrops,
      }),
    });
    expect(ids(blindPriced.blockers)).toEqual(met);
    expect(ids(blindPriced.assumed.blockers)).toEqual(met);
    expect(blindPriced.blockers.every((b) => b.kind === "no-flow" || b.kind === "backflow")).toBe(
      true,
    );
    expect(blindPriced.totals.return.worstPath).toBeNull();
    expect(blindPriced.totals.requiredEspInWg).toBeNull();

    const seeded = closeFromPage(
      { ...input, inputs: inputsFor(snap, { slot: "revit:Flow", endRulings }) },
      [
        { pair: ["14517389:0", "14548688:1"], verdict: "accept" },
        { pair: ["14663504:0", "14663834:1"], verdict: "accept" },
        { pair: ["14663546:0", "14663850:1"], verdict: "accept" },
      ],
    );
    expect(ids(seeded.closed.blockers)).toEqual(met);
    expect(ids(seeded.closed.assumed.blockers)).toEqual(met);
    expect(returnTerminals(seeded.closed)).toEqual([
      13884018, 14548688, 14584961, 14663834, 14663850,
    ]);
    const seededPriced = buildCalc({
      ...input,
      grids: stubGrids,
      inputs: inputsFor(snap, {
        slot: "revit:Flow",
        endRulings,
        rulings: seeded.rulings,
        drops: seeded.drops,
        fittingDrops: seeded.fittingDrops,
      }),
    });
    expect(ids(seededPriced.blockers)).toEqual(met);
    expect(seededPriced.blockers.every((b) => b.kind === "no-flow" || b.kind === "backflow")).toBe(
      true,
    );
    expect(seededPriced.totals.return.worstPath).toBeNull();
    expect(seededPriced.totals.requiredEspInWg).toBeNull();
  },
  240_000,
);

it.skipIf(!existsSync(CHADDS))(
  "FC-23 8732550 on Chadds: the takeoff onto its own trunk is a split; the known walk reaches both open ends with no flow gap",
  () => {
    const { snap, roster } = load();
    const sheet = buildCalc({
      snapshot: snap,
      fan: { unitId: OTHER_FC23, portIndex: 1 },
      roster,
      grids: {},
      inputs: inputsFor(snap, { slot: "revit:Flow" }),
    });
    const supply = sheet.paths.filter((p) => p.side === "supply");
    expect(supply.map((p) => `${p.end.kind}:${p.end.elementId}:${p.end.connector}`).sort()).toEqual(
      ["open-end:13756998:0", "open-end:8738359:1"],
    );
    const all = [...sheet.blockers, ...sheet.assumed.blockers];
    expect(sheet.blockers.some((b) => b.kind === "no-flow")).toBe(false);
    expect(all.some((b) => b.elementId === 13415684)).toBe(false);
    expect(sheet.assumed.blockers.filter((b) => b.kind === "no-flow")).toMatchObject([
      {
        id: keyed("no-flow:13342116:0", uidIn(snap)),
        causedBy: keyed("inferred-join:8738359:1", uidIn(snap)),
      },
      {
        id: keyed("no-flow:8738359:1", uidIn(snap)),
        causedBy: keyed("inferred-join:8732550:3", uidIn(snap)),
      },
    ]);
    expect(sheet.walkedElementIds).toContain(13415684);
    expect(sheet.walkedElementIds).toContain(12871538);
  },
  120_000,
);

it.skipIf(!existsSync(CHADDS))(
  "FC-23 13760867 on Chadds: each ReturnAir stub's :0 end carries its SupplyAir grille as closer.crossing",
  () => {
    const { snap, roster } = load();
    const sheet = buildCalc({
      snapshot: snap,
      fan: { unitId: FC23, portIndex: 1 },
      roster,
      grids: {},
      inputs: inputsFor(snap, { slot: "revit:Flow" }),
    });
    const all = [...sheet.blockers, ...sheet.assumed.blockers];
    for (const [stub, grille] of [
      [14517389, 14548688],
      [14663504, 14663834],
      [14663546, 14663850],
    ] as const) {
      const b = all.find((x) => x.elementId === stub && x.connector === 0);
      expect(b, `blocker at ${stub}:0`).toBeDefined();
      expect(b!.closer.crossing, `${stub}:0`).toMatchObject({
        toElementId: grille,
        distanceIn: expect.any(Number),
        classes: [expect.stringMatching(/Return/), expect.stringMatching(/Supply/)],
      });
      expect(b!.closer.crossing!.distanceIn).toBeLessThan(0.1);
    }
  },
  120_000,
);

const LIVE: Grids = {
  "ER5-2": {
    Cb: {
      title: "ER5-2 Tee, Round Tap to Rectangular Main, Converging (SMACNA 1990)",
      xLabel: "Qb/Qc",
      x: [0.01, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1],
      grid: [-1550, -14, -2.38, 0.5, 0.65, 1.03, 1.17, 1.19, 1.33, 1.51, 1.44],
    },
    Cs: {
      title: "ER5-2 Tee, Round Tab to Rectangular Main, Converging (SEPSY 1973)",
      xLabel: "Qs/Qc",
      x: [0.01, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1],
      grid: [38.2, 22.15, 11.91, 6.54, 3.74, 2.23, 1.33, 0.76, 0.38, 0.1, 0],
    },
  },
  "CD9-1": {
    Co: {
      title: "CD9-1 Damper, Butterfly",
      xLabel: "Theta",
      x: [0, 90],
      yLabel: "D/Do",
      y: [0.5, 1],
      grid: [
        [0.19, 1.04],
        [0.19, 99999],
      ],
    },
  },
  "CR9-1": {
    Co: {
      title: "CR9-1 Damper, Butterfly",
      xLabel: "Theta",
      x: [0, 10, 20, 30, 40, 50, 60, 65, 70, 90],
      yLabel: "H/W",
      y: [0.12, 0.25, 1, 2],
      grid: [
        [0.04, 0.3, 1.1, 3, 8, 23, 60, 100, 190, 99999],
        [0.08, 0.33, 1.18, 3.3, 9, 26, 70, 128, 210, 99999],
        [0.08, 0.33, 1.18, 3.3, 9, 26, 70, 128, 210, 99999],
        [0.13, 0.35, 1.25, 3.6, 10, 29, 80, 155, 230, 99999],
      ],
    },
  },
};
it.skipIf(!existsSync(CHADDS))(
  "assumed fan flow on Chadds: FC-23, RV-25 and RV-7 no longer share one value; an ERV whose discharge reaches no terminal is unknown",
  () => {
    const { snap, roster } = load();
    const inputs = inputsFor(snap, { slot: "revit:Flow" });
    const flows = assumedFanFlows(
      snap,
      roster,
      (id) => inputs.terminals[String(id)]?.cfm.value ?? null,
      JSON.stringify(inputs.terminals),
      {},
    );
    const fc = flows.get(`${FC23}:1`)!;
    const rv25 = flows.get(`${RV25}:2`)!;
    const rv7 = flows.get(`${RV7}:2`)!;
    expect(fc).toEqual({
      cfm: 942,
      source: "derived from served terminals (assumed); 6 covered terminals",
    });
    expect(rv25).toBeUndefined();
    expect(rv7).toBeUndefined();
    const sheet = buildCalc({
      snapshot: snap,
      fan: { unitId: FC23, portIndex: 1 },
      roster,
      grids: {},
      inputs: inputsFor(snap, { slot: "revit:Flow" }),
    });
    expect(
      sheet.notes.some((n) => n.kind === "assumed-flow" && n.text.startsWith(`fan ${RV25}:2`)),
    ).toBe(false);
    expect(sheet.totals.requiredEspAssumedInWg).toBeNull();
  },
  120_000,
);

it.skipIf(!existsSync(CHADDS))(
  "FC-23 on Chadds: off-geometry return takeoffs refuse ER5-2, and volume damper defaults are demoted",
  () => {
    const { snap, roster } = load();
    const input: BuildCalcInput = {
      snapshot: snap,
      fan: { unitId: FC23, portIndex: 1 },
      roster,
      grids: LIVE,
      inputs: inputsFor(snap, { slot: "revit:Flow" }),
    };
    const sheet = buildCalc(input);

    const returnLegs = [
      ...new Set(sheet.paths.filter((p) => p.side === "return").flatMap((p) => p.legIds)),
    ].map((id) => sheet.legs[id]!);
    expect(returnLegs.filter((l) => /SD5-9/.test(l.lossSource.ref))).toEqual([]);
    expect(sheet.legs["13971115:0>1"]).toMatchObject({ flowCfm: null, lossInWg: null });
    expect(sheet.legs["14551976:0>1"]!.lossSource).toMatchObject({
      kind: "default",
      ref: "unpriced",
    });
    expect(sheet.legs["14551976:0>1"]!.lossInWg).toBeNull();
    expect(sheet.blockers).toContainEqual(
      expect.objectContaining({
        elementId: 14551976,
        detail: expect.stringContaining("ER5-2 is stated for Ab/Ac 0.5, As/Ac 1"),
      }),
    );
    expect(sheet.notes.some((i) => /diverging-table/.test(i.text))).toBe(false);

    expect(sheet.legs["13493795:2>1"]!.lossSource.ref).toMatch(/^damper CD9-1 Co=0\.19/);
    expect(
      Object.values(sheet.legs).some((l) => l.lossSource.ref === "parameter:pressureDrop"),
    ).toBe(false);
    for (const [family, n] of [
      ["Damper_Volume_Round", 252],
      ["Damper_Volume_Square", 49],
    ] as const)
      expect(
        snap.nodes
          .filter((node) => node.family === family)
          .map((node) => input.inputs.components[String(node.id)]?.drop),
      ).toEqual(
        Array.from({ length: n }, () => ({
          value: null,
          source: "model",
          units: "in-wg",
          status: "invalid",
          version: null,
          author: null,
          ref: `family placeholder 1 on ${n}`,
        })),
      );

    const renamed = {
      ...snap,
      nodes: snap.nodes.map((n) =>
        n.family === "Damper_Volume_Round" ? { ...n, family: "Volume Widget" } : n,
      ),
    };
    const widget = buildCalc({
      ...input,
      snapshot: toCapture(renamed),
      inputs: inputsFor(renamed, { slot: "revit:Flow" }),
    });
    expect(widget.blockers).toContainEqual(
      expect.objectContaining({
        id: keyed("unknown-drop:13493795", uidIn(snap)),
        detail: "accessory has no drop (family placeholder 1 on 252; type the real drop)",
      }),
    );
  },
  240_000,
);
