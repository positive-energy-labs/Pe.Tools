import { expect, test } from "vite-plus/test";
import { SHEET_COMMANDS } from "@pe/host-contracts/agent/slots";
import { productExecutors } from "../src/product-executors.generated.ts";
import { detachedBridge, testOffer } from "./effect-test.ts";

test("the shared sheet pair binds to each admitted Work owner's executor", () => {
  const { executors, sheets } = productExecutors(detachedBridge(), testOffer());
  expect([...sheets.keys()].sort()).toEqual(["duct-systems", "fans", "rooms"]);
  for (const sheet of sheets.values())
    expect(Object.keys(sheet).sort()).toEqual(Object.values(SHEET_COMMANDS).sort());
  expect(executors).toHaveProperty(["ducts.refresh"]);
  expect(executors).not.toHaveProperty([SHEET_COMMANDS.apply]);
});
