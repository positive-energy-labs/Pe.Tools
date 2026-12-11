import { documentRecord, homeFile, ownerBlob, product } from "@pe/host-contracts/agent/product";
import { expect, test } from "vite-plus/test";
import { assertOneHomeOwner } from "../src/pea/assembly-checks.ts";

const parts = { says: "Proof", cells: {}, readings: {}, commands: {}, routes: {}, preflights: [] };
const owner = product({ id: "owner", homes: { standards: homeFile("proof") }, ...parts });

test("a product that uses another's home from its `homes` is no second owner", () => {
  const user = product({ id: "user", homes: { renamed: owner.homes.standards }, ...parts });
  expect(() => assertOneHomeOwner([owner, user])).not.toThrow();
});

test.each([
  ["a home constructed again", () => homeFile("proof")],
  ["a C# home constructed again", () => documentRecord(ownerBlob("ductLosses"))],
])("the assembly refuses %s by a second product", (_name, home) => {
  const first = product({ id: "first", homes: { kept: home() }, ...parts });
  const second = product({ id: "second", homes: { copied: home() }, ...parts });
  expect(() => assertOneHomeOwner([first, second])).toThrow(
    `Duplicate home declaration '${first.homes.kept.key}'`,
  );
});
