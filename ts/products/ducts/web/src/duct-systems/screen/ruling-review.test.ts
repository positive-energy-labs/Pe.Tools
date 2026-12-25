import { ductEnds, rebindRuling } from "@pe/ducts-domain/ruling-review";
import { rulingDecision } from "@pe/ducts-domain/rulings";
import { NEW_HALF, openDuct, splitDuct } from "../../../../domain/src/split.fixture.ts";
import {
  decisionSchema,
  standing,
  type DecisionFile,
  type DecisionKey,
} from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { rebindTargetLabel } from "./ruling-review.tsx";

const recorded = (key: DecisionKey, label: string, on: typeof openDuct) => {
  const file: DecisionFile = {
    sha256: "1".repeat(64),
    decision: decisionSchema.parse({
      v: 1,
      kind: "value",
      key,
      label,
      value: "ignore",
      why: "",
      recordedBy: "ana@firm",
      recordedAt: "2026-12-25T12:00:00.000Z",
      proposedBy: { kind: "person", key: "ana@firm" },
      replaces: [],
      ...ductEnds(on).evidence(key),
    }),
  };
  return { key, ...standing([file]) };
};

test("rebindRuling with an out-of-snapshot target records a clean target label", async () => {
  const split = splitDuct(openDuct, 5, { keep: 0 });
  const fromKey = rulingDecision("assumptions", "open-end:fixture-5:1");
  const toKey = rulingDecision("assumptions", "open-end:new-half:1");
  const fromStanding = recorded(fromKey, "open end at 8 in duct · #5", openDuct);
  const rebind = {
    key: toKey,
    to: `8 in duct · #${NEW_HALF}`,
    saw: [] as string[],
    held: false,
    now: ductEnds(split).evidence(toKey)!,
  };
  const labelOf = (key: DecisionKey) =>
    key.subject === fromKey.subject
      ? "open end at 8 in duct · #5"
      : "open end at an element outside this read";

  const toLabel = rebindTargetLabel(fromStanding, rebind, labelOf);
  expect(toLabel).toBe(`open end at 8 in duct · #${NEW_HALF}`);
  expect(toLabel).not.toContain("an element outside this read");

  const written: Array<{ kind: string; label: string; why?: string }> = [];
  const error = await rebindRuling(
    fromStanding,
    { from: labelOf(fromKey), to: toLabel },
    rebind,
    async ({ decision }) => {
      written.push({
        kind: decision.kind,
        label: decision.label,
        ...(decision.kind === "withdrawal" ? { why: decision.why } : {}),
      });
      return null;
    },
  );
  expect(error).toBeNull();
  expect(written).toEqual([
    { kind: "value", label: `open end at 8 in duct · #${NEW_HALF}` },
    {
      kind: "withdrawal",
      label: "open end at 8 in duct · #5",
      why: `Moved to 8 in duct · #${NEW_HALF}`,
    },
  ]);
});

test("rebindTargetLabel keeps the unmoved end in canonical order for pair rulings", () => {
  const fromKey = rulingDecision("assumptions", "proximity:fixture-5:1|fixture-4:0");
  const toKey = rulingDecision("assumptions", "proximity:new-half:1|fixture-4:0");
  const fromStanding = { key: fromKey };
  const labelOf = (key: DecisionKey) =>
    key.subject.includes("fixture-4")
      ? "proximity at 8 in duct · #4"
      : "proximity at an element outside this read";

  const label = rebindTargetLabel(
    fromStanding,
    { key: toKey, to: `8 in duct · #${NEW_HALF}` },
    labelOf,
  );
  expect(label).toBe(`proximity at 8 in duct · #4 and 8 in duct · #${NEW_HALF}`);
});
