import { decisionKeyCode, decisionSubjects } from "@pe/host-contracts/agent/decision-key";
import { pairKey } from "@pe/ducts-contract/finding-key.neutral";
import { expect, test } from "vite-plus/test";
import { decidedRuling, rulingDecision } from "./rulings.ts";
import { elementSubject } from "./work-subject.ts";

test("a pair finding reads back on itself when its ends sort one way as a finding and the other as a decision", () => {
  const key = pairKey("proximity", "duct:3", "duct-1:4");
  const decision = rulingDecision("assumptions", key);
  const ends = [decision.subject, decision.pair!].map(
    (code) => decisionSubjects.subjectOf(code as never).key,
  );
  expect(key).toBe("proximity:duct-1:4|duct:3");
  expect(ends).toEqual(["duct", "duct-1"]);
  expect(decidedRuling(decision)).toEqual({ segment: "assumptions", key });
  expect(decisionKeyCode(rulingDecision("assumptions", "proximity:duct-1:3|duct:3"))).not.toBe(
    decisionKeyCode(decision),
  );
});

test.each([
  "open-end:duct-1:2",
  "open-end:passive:duct-1:2",
  "no-fan:unit-1",
  "proximity:a-1|b-2:0",
])("%s survives the round trip", (key) => {
  expect(decidedRuling(rulingDecision("assumptions", key))).toEqual({
    segment: "assumptions",
    key,
  });
});

test("a role reads back on its element, and a finding that names no element is refused", () => {
  const key = elementSubject({ uniqueId: "unit-1" });
  expect(decidedRuling(rulingDecision("roles", key))).toEqual({ segment: "roles", key });
  expect(() => rulingDecision("assumptions", "unkeyed")).toThrow(/names no element/);
});
