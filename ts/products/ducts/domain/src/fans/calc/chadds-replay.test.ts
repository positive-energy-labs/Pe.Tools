import { expect, it } from "vite-plus/test";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { FIRM_SEED } from "../../input-layers.ts";
import { healPlan, HEAL_JOIN_GAP_IN } from "../../heal.ts";
import { inputsFor } from "../../test-inputs.ts";
import { suggestRoster } from "../../roster.ts";
import { ductsFanCalcSchema } from "@pe/ducts-contract/fans/fan-calc-data";
import { buildCalc, captureIdentity } from "./build.ts";
import { resolveInputs } from "./index.ts";
import fc4 from "./fixtures/chadds-fc4-extension.json" with { type: "json" };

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

it("publishes the friction evidence from FC-4's proposed return extension", () => {
  // Five real Chadds R25 elements with real C# DuctHealth.Assess measurements.
  const snapshot = nativeResponseSchema("ducts.snapshot.walk").parse(fc4);
  const { fans, suggestions } = suggestRoster(snapshot);
  const roster = [...fans, ...suggestions];
  const fan = { unitId: 6034271, portIndex: 1 };
  const calc = ductsFanCalcSchema.parse(
    buildCalc({
      snapshot,
      grids: {},
      inputs: inputsFor(snapshot, { slot: "revit:Flow" }),
      roster,
      fan,
    }),
  );
  const extension = calc.assumed.legs["heal:6034271:3|6404729:4:extension"];
  expect(extension?.evidence).toMatchObject({
    kind: "friction",
    lengthFt: expect.closeTo(0.32947857, 7),
    hydraulicDiameterFt: expect.closeTo((2 * 17.5 * 21) / (17.5 + 21) / 12, 7),
  });
});

it("replays the real C#-measured Chadds FC-4 capture offline at 3 in vs 4 in, exposes the -3.000 in overlap, and hashes unchanged captures identically", () => {
  const snapshot = nativeResponseSchema("ducts.snapshot.walk").parse(fc4);
  const openEnd = snapshot.issues.find((i) => i.id === "open-end:6034271:3");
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
  expect(snapshot.tolerances).toEqual({ candidateBoxIn: 36 });

  const { fans, suggestions } = suggestRoster(snapshot);
  const roster = [...fans, ...suggestions];
  const fan = { unitId: 6034271, portIndex: 1 };
  const runAt = (snap: typeof snapshot, gapIn: number) => {
    const firm = {
      ...FIRM_SEED,
      version: `replay-${gapIn}`,
      criteria: { ...FIRM_SEED.criteria, autoJoinGapIn: gapIn },
    };
    const inputs = resolveInputs({
      snapshot: snap,
      firm,
      terminalFlow: { slot: "revit:Flow", ref: "replay" },
    });
    return ductsFanCalcSchema.parse(buildCalc({ snapshot: snap, grids: {}, inputs, roster, fan }));
  };

  // Same capture bytes replayed at 3 in vs 4 in give two distinct and correct answers.
  const at3 = runAt(snapshot, 3);
  const at4 = runAt(snapshot, 4);

  expect(at3.blockers.map((b) => b.id)).toContain("inferred-join:6034271:3");
  expect(at3.blockers.find((b) => b.id === "inferred-join:6034271:3")?.detail).toContain(
    "axial -3.000 in overlap, lateral 2.575 in",
  );
  expect(at3.blockers.find((b) => b.id === "inferred-join:6034271:3")?.detail).toContain(
    "within 3 in",
  );
  expect(at3.notes.some((n) => n.kind === "auto-join")).toBe(false);
  expect(at3.claim.kind).toBe("incomplete");
  expect(at3.totals.requiredEspInWg).toBeNull();

  expect(at4.blockers.map((b) => b.id)).not.toContain("inferred-join:6034271:3");
  expect(
    at4.notes.some(
      (n) =>
        n.kind === "auto-join" &&
        n.text.includes(
          "across 3.954 in (axial -3.000 in overlap, lateral 2.575 in), default ≤4 in",
        ),
    ),
  ).toBe(true);
  expect(at4.walkedElementIds).toEqual(
    expect.arrayContaining([6034271, 6404729, 6811111, 6811131]),
  );
  expect(at4.claim.kind).toBe("incomplete");
  expect(at4.totals.requiredEspInWg).toBeNull();
  expect(at4.basis).not.toBe(at3.basis);

  // Two reads of an unchanged model with different readAt, elapsedMs, and key order hash identically.
  const secondRead = nativeResponseSchema("ducts.snapshot.walk").parse(
    reverseKeys({
      ...fc4,
      document: {
        ...fc4.document,
        readAt: "2026-12-19T12:00:00.000Z",
        elapsedMs: 99999,
      },
    }),
  );
  expect(captureIdentity(secondRead)).toBe(captureIdentity(snapshot));
  expect(runAt(secondRead, 3).basis).toBe(at3.basis);
  expect(runAt(secondRead, 4).basis).toBe(at4.basis);

  // An auto-join criterion wider than C#'s captured candidateBoxIn surfaces an explicit omission.
  const beyondBox = runAt(snapshot, 40);
  expect(beyondBox.claim.kind).toBe("incomplete");
  expect(
    beyondBox.claim.coverage.some((g) => g.ref.includes("exceeds capture search box 36 in")),
  ).toBe(true);

  // Physical repair limit stays fixed at 3 in regardless of design criteria.
  expect(HEAL_JOIN_GAP_IN).toBe(3);
  expect(healPlan(snapshot).groups).toEqual([]);
});
