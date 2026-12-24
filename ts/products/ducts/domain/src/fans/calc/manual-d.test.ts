import { keyed, uidIn } from "../../snapshot.fixture.ts";
import { expect } from "vite-plus/test";
import raw from "../../fixtures/manual-d-20261102.json" with { type: "json" };
import { mintWriteRequest } from "./write-request.ts";
import { toCapture } from "../../capture.ts";
import { itWithPrivateTables as it, privateGrids } from "../../private-tables.fixture.ts";
import { withHealth } from "../../health.fixture.ts";
import { buildCalc, type CalcSnapshot } from "./build.ts";
import {
  inputsFor,
  withAssumedVacantUnresolved,
  withFamilyFlipped,
  withPeersRead,
} from "../../inputs.fixture.ts";
import { suggestRoster } from "../../roster.ts";
import { friction, roundSection } from "../../loss-physics.ts";
import { lookupGrid } from "../../loss-grid.ts";
const acquired = raw as unknown as CalcSnapshot;
const snapshot = toCapture(
  withHealth(withPeersRead(withAssumedVacantUnresolved(withFamilyFlipped(acquired, 14577391)))),
);
const r = suggestRoster(acquired),
  roster = [...r.fans, ...r.suggestions];
const grids = privateGrids;
function replayInput(id: number, typed = false) {
  return {
    snapshot,
    fan: { unitId: id, portIndex: id === 14577391 ? 2 : 1 },
    roster,
    grids,
    inputs: inputsFor(snapshot, {
      endCfm: id === 14577391 ? { 14577391: 900 } : {},
      drops: {
        14577394: 0.0132,
        14577396: 0.18,
        14088043: 0.026,
        ...Object.fromEntries(typed ? [[13926753, 0.04]] : []),
      },
      fittingDrops: typed
        ? { [keyed("proposed:14106988:1|14122436:1>straight", uidIn(snapshot))]: 0.05 }
        : {},
      rulings: [{ pair: ["14106988:1", "14122436:1"], verdict: "accept" }],
    }),
  };
}
const replay = (id: number) => buildCalc(replayInput(id));
it("Manual D real r52 leaves out-of-range legs unpriced", () => {
  expect(
    lookupGrid(grids["SD5-9"]!.Cb!, 35 / 900, (6 / 10) ** 2).value *
      friction(roundSection(6), 35, 0).pv,
  ).toBeCloseTo(1.7905, 4);
  expect(
    lookupGrid(grids["SD5-18"]!.Cb1!, 50 / 865, 1).value * friction(roundSection(10), 50, 0).pv,
  ).toBeCloseTo(2.49, 4);
  const s = replay(14577391);
  expect(s.fan).toMatchObject({ dischargePortIndex: 1, inletPortIndex: 2 });
  expect(
    Object.values(s.legs)
      .filter((l) => l.lossInWg === null)
      .map((l) => ({ id: l.id, elementId: l.elementId })),
  ).toEqual([
    { id: "13926753:2>1", elementId: 13926753 },
    { id: "heal:14122436:1|14106988:1:fitting>14106988", elementId: 14122436 },
  ]);
  expect(s.blockers.map(({ fitting, detail }) => ({ fitting, detail }))).toEqual([
    { fitting: "13926753", detail: "Ab/Ac 0.11470197078869993 outside table range 0.25..1" },
    {
      fitting: keyed("proposed:14106988:1|14122436:1>straight", uidIn(snapshot)),
      detail: expect.stringContaining("Ao/A1 0.08726646259971649 outside table range 0.1..16"),
    },
  ]);
  expect(s.totals.supply.worstPath).toBeNull();
  expect(s.totals.return.worstPath).toBeNull();
  expect(s.totals.requiredEspInWg).toBeNull();
  expect(s.claim.kind).toBe("incomplete");
  const tap = s.legs["14682361:1>2"]!,
    bull = s.legs["14806947:2>1>14806824"]!;
  expect(tap.flowCfm).toBe(35);
  expect(tap.lossInWg).toBeCloseTo(0.173027, 6);
  expect(bull.flowCfm).toBe(50);
  expect(bull.lossInWg).toBeCloseTo(0.155905, 6);
  expect(tap.lossSource.ref).toContain("fixed velocity pressure");
  expect(bull.lossSource.ref).toContain("SD5-18 Cb1");
});
// TODO: 2026-12-21 Resolve supply intent at 8734004:1 and 13771256:0 before assigning the missing 258 cfm.
it("FC-23 names the model/terminal disagreement and preserves unresolved physical ends", () => {
  const s = replay(13760867);
  expect(s.notes.find((n) => n.kind === "flow-conflict")).toMatchObject({
    value: 258,
    text: expect.stringContaining("1200 cfm (model:PE_M_Fan_AirFlow) conflicts with 942 cfm"),
  });
  expect(
    s.blockers
      .filter((b) => b.kind === "open-end")
      .map((b) => b.id)
      .sort(),
  ).toEqual(
    [
      keyed("open-end:13771256:0", uidIn(snapshot)),
      keyed("open-end:8734004:1", uidIn(snapshot)),
    ].sort(),
  );
  expect(s.paths.filter((p) => p.end.kind === "open-end").every((p) => p.side === "supply")).toBe(
    true,
  );
  expect(s.totals.requiredEspInWg).toBeNull();
});

it("Manual D r52 human Work drops close both unpriced legs and permit minting", () => {
  const input = replayInput(14577391, true);
  const unit = input.snapshot.nodes.find((n) => n.id === 14577391)!;
  const parameter = input.snapshot.slots!.requiredEsp!;
  input.snapshot = toCapture({
    ...input.snapshot,
    parameterCohorts: [
      {
        parameter,
        owner: { kind: "instance", id: unit.id },
        members: [{ elementId: unit.id, uniqueId: unit.uniqueId }],
        complete: true,
        basis: input.snapshot.document.readAt,
      },
    ],
  });
  const first = buildCalc(input);
  const accepted = {
    ...input,
    encounterRulings: first.encounters.map((e) => ({
      at: { uniqueId: e.uniqueId, connector: e.connector },
      verdict: "accepted" as const,
      by: "human" as const,
      ref: "replay:accepted-tie-in",
    })),
  };
  const sheet = buildCalc(accepted);
  expect(sheet.blockers).toEqual([]);
  expect(sheet.claim.kind).toBe("complete");
  for (const value of [0.04, 0.05])
    expect(Object.values(sheet.legs).map((l) => l.evidence)).toContainEqual({
      kind: "drop",
      value: expect.objectContaining({ value, source: "Work", author: "human", ref: "work:test" }),
    });
  if (sheet.claim.kind !== "complete") throw Error("complete replay required");
  const { request: minted } = mintWriteRequest(sheet.claim, sheet, accepted, {
    appliedAt: input.snapshot.document.readAt,
    slots: input.snapshot.slots!,
    peerClaims: new Map(),
    rulings: {},
    storeDeletes: {},
  });
  expect(minted.equipment).toEqual([
    { id: 14577391, externalStaticInWg: sheet.claim.requiredEspInWg },
  ]);
});
