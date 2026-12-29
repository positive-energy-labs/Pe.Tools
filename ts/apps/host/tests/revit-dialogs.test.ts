import type { SeatDialogSnapshot } from "@pe/host-contracts/pe-revit-contract";
import { expect, test } from "vite-plus/test";
import { dialogFacts } from "../src/revit-dialogs.ts";

const installed = "C:\\Users\\pat\\AppData\\Local\\Positive Energy\\Pe.Tools";
const unsigned = (location: string, name = "Pe.Tools"): SeatDialogSnapshot => ({
  hwndHex: "0x50a2e",
  pid: 4242,
  className: "#32770",
  title: "Security - Unsigned Add-In",
  bodyText: `The publisher of this add-in could not be verified. What do you want to do?\nName:                ${name}\nPublisher:           Unknown Publisher\nLocation:            ${location}\nIssuer:                 None\nDate:                   2026-12-28 05:19:56\n\nMake sure that this add-in comes from a trusted source.`,
  isModal: true,
  buttons: ["Always Load", "Load Once", "Do Not Load", "Close"].map((text) => ({ text })),
  observationDigest: "obs-1",
});

test("the unsigned add-in prompt names the add-in, its file and that it is ours", () => {
  const location = `${installed}\\addins\\Pe.App\\2026\\Pe.App.dll`;
  expect(dialogFacts(unsigned(location), [installed]).addin).toEqual({
    name: "Pe.Tools",
    location,
    ours: true,
  });
});

test.each([
  ["another vendor's file", "C:\\ProgramData\\Autodesk\\Revit\\Addins\\2025\\Other.dll", "Other"],
  ["a file that only borrows our name", "C:\\Users\\pat\\Downloads\\Pe.App.dll", "Pe.App"],
  ["a folder that only starts like ours", `${installed} copy\\Pe.App.dll`, "Pe.App"],
  ["a path that climbs out of ours", `${installed}\\..\\Other\\Pe.App.dll`, "Pe.App"],
])("%s is not ours", (_name, location, name) => {
  expect(dialogFacts(unsigned(location, name), [installed]).addin).toEqual({
    name,
    location,
    ours: false,
  });
});

test("any other window carries no add-in, even when its text looks like the prompt", () => {
  const other = { ...unsigned(`${installed}\\Pe.App.dll`), title: "Save changes" };
  expect(dialogFacts(other, [installed])).toBe(other);
});

test("a prompt whose text could not be read carries no add-in", () => {
  const blank = { ...unsigned("x"), bodyText: "" };
  expect(dialogFacts(blank, [installed])).toBe(blank);
});
