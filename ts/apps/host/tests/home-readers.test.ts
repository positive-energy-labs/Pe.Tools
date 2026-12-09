import { homeFile, product, productRead } from "@pe/host-contracts/agent/product";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { declareHome, isProductHome } from "@pe/host-internal/home-files";
import { implement } from "@pe/host-internal/product";

const reader = { name: "units", schema: z.null(), read: async () => null };
const parts = { says: "Proof", cells: {}, readings: {}, commands: {}, routes: {}, preflights: [] };

test("a home takes one reader, even the same one twice", () => {
  declareHome("home-file:Once", { ...reader, directory: "Once" });
  expect(() => declareHome("home-file:Once", { ...reader, directory: "Once" })).toThrow(
    "Home 'home-file:Once' already has a reader",
  );
});

test("only the owner registers the reader, under the home's key", () => {
  const owner = product({
    id: "owner",
    homes: { units: productRead(homeFile("Units")) },
    ...parts,
  });
  // The user names the home differently and hands over no reader.
  const user = product({ id: "user", homes: { renamed: owner.homes.units }, ...parts });
  implement(owner, { homes: { units: reader }, readings: {}, commands: {} }).register();
  implement(user, { readings: {}, commands: {} }).register();
  expect(isProductHome(owner.homes.units.key)).toBe(true);
  expect(isProductHome("units")).toBe(false);
  expect(isProductHome("renamed")).toBe(false);
});
