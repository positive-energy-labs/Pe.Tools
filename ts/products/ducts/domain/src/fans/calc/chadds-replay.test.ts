import { expect, it } from "vite-plus/test";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { FIRM_SEED } from "../../input-layers.ts";
import { healPlan, HEAL_JOIN_GAP_IN } from "../../heal.ts";
import { inputsFor } from "../../test-inputs.ts";
import { suggestRoster } from "../../roster.ts";
import { ductsFanCalcSchema } from "@pe/ducts-contract/fans/fan-calc-data";
import type { DuctSnapshot } from "../../types.ts";
import { buildCalc, buildChain, captureIdentity } from "./build.ts";
import { resolveInputs } from "./index.ts";
import { graphOf, walkFrom } from "./walk.ts";
import fc4 from "./fixtures/chadds-fc4-extension.json" with { type: "json" };
import muasLocal from "./fixtures/muas-local-20261102.json" with { type: "json" };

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

  // An auto-join criterion wider than C#'s captured candidateBoxIn surfaces an explicit omission in both fan and chain modes.
  const beyondBox = runAt(snapshot, 40);
  expect(beyondBox.claim.kind).toBe("incomplete");
  expect(
    beyondBox.claim.coverage.some((g) => g.ref.includes("exceeds capture search box 36 in")),
  ).toBe(true);
  const chainInputs = resolveInputs({
    snapshot,
    firm: {
      ...FIRM_SEED,
      version: "replay-40",
      criteria: { ...FIRM_SEED.criteria, autoJoinGapIn: 40 },
    },
    terminalFlow: { slot: "revit:Flow", ref: "replay" },
  });
  const chainBeyond = buildChain({
    snapshot,
    grids: {},
    inputs: chainInputs,
    roster,
    start: { elementId: 6034271, connector: 3 },
    end: { elementId: 6811111 },
    direction: "return",
    flowCfm: 100,
  });
  expect(
    chainBeyond.blockers.some((b) => b.detail.includes("exceeds capture search box 36 in")),
  ).toBe(true);
  expect(
    chainBeyond.path?.blockerIds.some((id) =>
      chainBeyond.blockers.some(
        (b) => b.id === id && b.detail.includes("exceeds capture search box 36 in"),
      ),
    ),
  ).toBe(true);
  expect(chainBeyond.notes.some((n) => n.text.includes("exceeds capture search box 36 in"))).toBe(
    true,
  );

  // Physical repair limit stays fixed at 3 in regardless of design criteria.
  expect(HEAL_JOIN_GAP_IN).toBe(3);
  expect(healPlan(snapshot).groups).toEqual([]);
});

it("keeps capture and calc identity invariant across real MUAS-local traversal variations while detecting meaningful changes", () => {
  const base = muasLocal as unknown as DuctSnapshot;
  const baseHash = captureIdentity(base);

  // Reconstruct the actual Revit 2025 preview/apply traversal differences from ducts-live-seal-20261102:
  // loop closer 13971115 vs 13971116, candidateIds at 13771256:0 (all varying IDs present in final graph),
  // reversed unordered arrays, changed readAt/elapsedMs, and duplicate parameterCohort.basis timestamp.
  const withCohortBase = {
    ...base,
    parameterCohorts: [
      {
        parameter: "PE_M_Fan_ExternalStaticPressure",
        owner: { kind: "instance" as const, id: 14577391 },
        members: [
          { elementId: 14577391, uniqueId: "u-14577391" },
          { elementId: 14577392, uniqueId: "u-14577392" },
        ],
        basis: base.document.readAt,
        complete: true,
      },
    ],
  };
  const variant = {
    ...withCohortBase,
    document: {
      ...withCohortBase.document,
      readAt: "2026-12-19T14:00:00.000Z",
      elapsedMs: 12345,
    },
    nodes: [...withCohortBase.nodes].reverse().map((n) => ({
      ...n,
      connectors: [...n.connectors].reverse(),
      facts: [...n.facts].reverse(),
    })),
    segments: [...withCohortBase.segments].reverse().map((s) => ({
      ...s,
      connectors: [...s.connectors].reverse(),
    })),
    issues: [...withCohortBase.issues]
      .reverse()
      .map((i) =>
        i.kind === "loop"
          ? { ...i, id: "loop:13971116", elementId: 13971116 }
          : i.near
            ? { ...i, near: { ...i.near, ports: [...i.near.ports].reverse() } }
            : i,
      ),
    walk: withCohortBase.walk
      ? {
          ...withCohortBase.walk,
          elapsedMs: 99999,
          candidates: withCohortBase.walk.candidates.map((c) =>
            c.elementId === 13771256 && c.connector === 0
              ? {
                  ...c,
                  candidateIds: [
                    13771267, 13889497, 13889791, 13973156, 13974066, 13974092, 13975388, 13975391,
                    13975410,
                  ],
                }
              : c,
          ),
        }
      : undefined,
    parameterCohorts: withCohortBase.parameterCohorts.map((c) => ({
      ...c,
      basis: "2026-12-19T14:00:00.000Z",
      members: [...c.members].reverse(),
    })),
  };

  expect(captureIdentity(withCohortBase)).toBe(captureIdentity(variant));

  const rosterBase = suggestRoster(withCohortBase);
  const rosterVar = suggestRoster(variant);
  const inputsBase = resolveInputs({
    snapshot: withCohortBase,
    firm: FIRM_SEED,
    terminalFlow: { slot: "revit:Flow", ref: "s1" },
  });
  const inputsVar = resolveInputs({
    snapshot: variant,
    firm: FIRM_SEED,
    terminalFlow: { slot: "revit:Flow", ref: "s1" },
  });
  const calcBase = buildCalc({
    snapshot: withCohortBase,
    grids: {},
    inputs: inputsBase,
    roster: [...rosterBase.fans, ...rosterBase.suggestions],
    fan: { unitId: 14577391, portIndex: 2 },
  });
  const calcVar = buildCalc({
    snapshot: variant,
    grids: {},
    inputs: inputsVar,
    roster: [...rosterVar.fans, ...rosterVar.suggestions],
    fan: { unitId: 14577391, portIndex: 2 },
  });
  expect(calcVar.basis).toBe(calcBase.basis);

  // Negative controls: meaningful model, measurement, bound, omission, and cohort changes MUST change identity.
  const firstOpen = base.issues.find((i) => i.near && i.near.ports.length > 0)!;
  const changedMeasurement = {
    ...base,
    issues: base.issues.map((i) =>
      i.id === firstOpen.id && i.near
        ? {
            ...i,
            near: {
              ...i.near,
              ports: i.near.ports.map((p, idx) =>
                idx === 0 ? { ...p, axialIn: (p.axialIn ?? 0) + 0.25 } : p,
              ),
            },
          }
        : i,
    ),
  };
  expect(captureIdentity(changedMeasurement)).not.toBe(baseHash);

  const changedBound = { ...base, tolerances: { candidateBoxIn: 48 } };
  expect(captureIdentity(changedBound)).not.toBe(baseHash);

  const changedTruncated = {
    ...base,
    walk: base.walk ? { ...base.walk, truncated: !base.walk.truncated } : undefined,
  };
  expect(captureIdentity(changedTruncated)).not.toBe(baseHash);

  const changedUnread = {
    ...base,
    walk: base.walk
      ? { ...base.walk, unreadPeers: [{ elementId: 14577391, connector: 2 }] }
      : undefined,
  };
  expect(captureIdentity(changedUnread)).not.toBe(baseHash);

  const changedExternalCandidate = {
    ...base,
    walk: base.walk
      ? {
          ...base.walk,
          candidates: base.walk.candidates.map((c, idx) =>
            idx === 0 ? { ...c, candidateIds: [...c.candidateIds, 999999999] } : c,
          ),
        }
      : undefined,
  };
  expect(captureIdentity(changedExternalCandidate)).not.toBe(baseHash);

  const changedCohort = {
    ...withCohortBase,
    parameterCohorts: withCohortBase.parameterCohorts.map((c) => ({ ...c, complete: false })),
  };
  expect(captureIdentity(changedCohort)).not.toBe(captureIdentity(withCohortBase));
});

it("reports an eligible measured partner outside the walked graph as unavailable and preserves the hold", () => {
  const snapshot = nativeResponseSchema("ducts.snapshot.walk").parse(fc4);
  // Keep only FC-4 in the graph while retaining C#'s real measured near port toward FR-1 outside the read.
  const fc4Only = {
    ...snapshot,
    nodes: snapshot.nodes.filter((n) => n.id === 6034271),
    segments: [],
  };
  const g = graphOf(fc4Only);
  const unit = g.byId.get(6034271)!;

  // At 4 in auto-join, FR-1 (3.954 in) is eligible by measurement but absent from the walked graph.
  const walkAt4 = walkFrom(g, unit, 3, { roster: [], autoJoinGapIn: 4 });
  expect(walkAt4.autoJoins).toEqual([]);
  const blockerAt4 = [...walkAt4.blockers.values()][0]!;
  expect(blockerAt4.detail).toContain("6404729:4");
  expect(blockerAt4.detail).toContain("unavailable outside this read");
  expect(blockerAt4.detail).not.toContain("nothing within");

  // At 3 in auto-join, FR-1 is still reported as nearest outside-read partner instead of "nothing within 36 in".
  const walkAt3 = walkFrom(g, unit, 3, { roster: [], autoJoinGapIn: 3 });
  const blockerAt3 = [...walkAt3.blockers.values()][0]!;
  expect(blockerAt3.detail).toContain("6404729:4");
  expect(blockerAt3.detail).toContain("outside this read");
  expect(blockerAt3.detail).not.toContain("nothing within");
});
