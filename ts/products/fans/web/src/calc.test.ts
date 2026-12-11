import { sheetSlotData } from "@pe/host-contracts/agent/slots";
import { fansDomainSlot } from "@pe/fans-domain/slots";
import { expect, test } from "vite-plus/test";
import { fansCalc } from "./calc";

test("the browser's /fans sheet declares the same cell data the Host projects", () => {
  // The browser adds draw callbacks (labels, the scopes a read offers), never a different domain.
  expect(sheetSlotData(fansCalc)).toEqual(sheetSlotData(fansDomainSlot));
  expect(sheetSlotData(fansCalc).bindings.writeIntent?.domain.kind).toBe("enum");
});
