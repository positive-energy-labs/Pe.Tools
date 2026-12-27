import { expect, it } from "vite-plus/test";
import { connOf, ductOf, nodeOf, round, snapshotOf, storeOf } from "../../snapshot.fixture.ts";
import { toCapture } from "../../capture.ts";
import { grids } from "../../tables.fixture.ts";
import { inputsFor, TEST_SLOTS, TEST_WALK } from "../../inputs.fixture.ts";
import type { DuctWriteTargetState } from "../../types.ts";
import { buildCalc, mintWriteRequest } from "./index.ts";

const FAN = 100;
const PARAMETER = "Own Static";
const run = (id: number, from: number, port: number, to: number) =>
  ductOf(id, {
    ...round(8),
    lengthFt: 10,
    polyline: [
      [0, 0, 0],
      [10, 0, 0],
    ],
    connectors: [connOf(0, [from, port], round(8)), connOf(1, [to, 0], round(8))],
  });

function priced(state: DuctWriteTargetState | null, flow: number | null = 200) {
  const requiredEsp = state === "unset" ? null : PARAMETER;
  const snapshot = toCapture(
    snapshotOf({
      nodes: [
        nodeOf(FAN, "equipment", {
          family: "Fan Coil",
          connectors: [connOf(0, [1, 0], round(8)), connOf(1, [2, 0], round(8))],
        }),
        nodeOf(10, "terminal", {
          flowParameter: "Own Flow",
          connectors: [connOf(0, [1, 1], round(8))],
        }),
        nodeOf(20, "terminal", {
          flowParameter: "Own Flow",
          connectors: [connOf(0, [2, 1], round(8))],
        }),
      ],
      segments: [run(1, FAN, 0, 10), run(2, FAN, 1, 20)],
      slots: { ...TEST_SLOTS, requiredEsp, terminalFlow: "Own Flow", fanFlow: "Own Fan Flow" },
      walk: TEST_WALK,
      store: storeOf({}),
      ...(state && { requiredEspTargets: [{ elementId: FAN, state }] }),
    }),
  );
  const input = {
    snapshot,
    grids,
    fan: { unitId: FAN, portIndex: 0 },
    roster: [
      {
        unitId: FAN,
        portIndex: 0,
        inletPortIndex: 1,
        tag: "40",
        side: "supply" as const,
        kind: "fan-coil" as const,
        source: "ruling" as const,
      },
    ],
    inputs: inputsFor(snapshot, {
      roles: { [FAN]: "fan" },
      endCfm: flow === null ? {} : { 10: flow, 20: flow },
      drops: { 10: 0.03, 20: 0.03 },
    }),
  };
  const calc = buildCalc(input);
  const mint = () => {
    if (calc.claim.kind !== "complete") throw Error("the fixture must price completely");
    return mintWriteRequest(calc.claim as never, calc, input, {
      appliedAt: "",
      slots: snapshot.slots,
      peerClaims: new Map(),
    });
  };
  return { calc, mint, target: calc.blockers.find((b) => b.kind === "write-target") };
}

it("adds nothing for a fan whose parameter takes the pressure, or a read that does not say", () => {
  expect(priced("present").calc.blockers).toEqual([]);
  expect(priced(null).calc.blockers).toEqual([]);
});

it.each([
  ["missing", "blocking", `Add '${PARAMETER}' to family 'Fan Coil', or choose a parameter`],
  ["wrong-kind", "blocking", `Make '${PARAMETER}' an HVAC pressure in family 'Fan Coil'`],
  ["read-only", "blocking", `Remove the formula from '${PARAMETER}' in family 'Fan Coil'`],
  ["shared-type", "warning", `Make '${PARAMETER}' an instance parameter in family 'Fan Coil'`],
  ["unset", "warning", "Choose a parameter"],
] as const)("%s says before Write what to fix, and keeps the pressure", (state, severity, fix) => {
  const { calc, mint, target } = priced(state);
  expect(target?.detail).toContain("family 'Fan Coil'");
  expect(target?.closer.note).toContain(fix);
  expect(target?.closer.note).toMatch(/in Settings$/);
  expect(calc.issues.find((i) => i.id === target?.id)).toMatchObject({
    severity,
    closer: { kind: "none", reason: target?.closer.note },
  });
  expect(calc.claim.kind).toBe("complete");
  expect(calc.totals.requiredEspInWg).toBeGreaterThan(0);
  if (severity === "blocking") expect(mint).toThrow(target!.closer.note);
});

it("names the airflow parameter it read when a terminal has none", () => {
  const blocker = priced("present", null).calc.blockers.find((b) => b.kind === "no-flow");
  expect(blocker?.detail).toContain("'Own Flow' is empty");
  expect(blocker?.closer.note).toContain("in Settings");
});
