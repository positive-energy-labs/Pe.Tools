import { expect, test } from "vite-plus/test";
import { kindOf } from "@pe/host-contracts/agent/cell-kind";
import { ductSystemCells } from "@pe/ducts-contract/system-work";
import { snapshot } from "@pe/ducts-domain/test-fixture";
import { ductCells } from "./cell-names.ts";
import type { DuctsNetworkData } from "./context.ts";

const network = {
  ...snapshot,
  sourceVersion: "1",
  systemReads: { completed: [900], missing: [] },
} as unknown as DuctsNetworkData;
const ASSUMPTIONS = {
  "open-end:fixture-4:0": "no ruling",
  "proximity:fixture-100:0|fixture-4:0": "no ruling",
  "join:fixture-100:0|fixture-4:0": "no ruling",
  "encounter:fixture-100:0": "no ruling",
  "flex-roughness:Flex Duct Round": "no roughness set",
  "fan-static:fixture-100": "blank",
  "component-drop:Fan Coil": "blank",
  "component-drop:proposed:fixture-100:0|fixture-4:0>straight": "blank",
};
const EMPTY: Record<string, string> = {
  writeIntent: "none",
  rules: "none",
  catalogs: "none",
  ruleAssignments: "each fitting's own match",
  subject: "none",
  workingPhase: "every phase",
  kinds: "no kind set",
};
const paths = Object.keys(ductSystemCells).flatMap((cell): [string, string, string][] =>
  cell === "assumptions"
    ? Object.entries(ASSUMPTIONS).map(([key, says]) => [cell, key, says])
    : [[cell, "g1", EMPTY[cell] ?? "blank"]],
);

test.each(paths)("%s %s says an empty value in words", (cell, key, says) => {
  for (const read of [network, null]) {
    const kind =
      ductCells(null, read)([cell, key]).kind ??
      kindOf(ductSystemCells[cell as keyof typeof ductSystemCells].domain);
    for (const empty of [null, undefined]) expect(kind.display(empty)).toBe(says);
  }
});

test("a proposed path that leaves the read is named by its duct's own port", () => {
  const name = (toward: string) =>
    ductCells(
      null,
      network,
    )(["assumptions", `component-drop:proposed:fixture-100:0|fixture-4:0>${toward}`]).label;
  expect(name("fixture-1:1")).toMatch(/toward .*duct.* port 1$/);
  expect(name("fixture-1")).toMatch(/toward .*duct(?!.* port)/);
});
