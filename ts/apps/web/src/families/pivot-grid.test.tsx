// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { familyCellKey } from "@pe/host-contracts/agent";
import type { ParamColumn, TypeRow } from "./matrix-columns";
import { TypeGrid, type TypeGridEdit } from "./pivot-grid";

// jsdom lays nothing out: the grid's virtual body reads its scroller's box to pick the cells it mounts.
for (const side of ["clientWidth", "clientHeight"] as const)
  Object.defineProperty(HTMLElement.prototype, side, { configurable: true, get: () => 900 });
HTMLElement.prototype.scrollTo = () => {};
afterEach(cleanup);

const PARAMS = ["Width", "Count", "Formula"];
const param = (name: string): ParamColumn => ({
  key: name,
  name,
  kind: "FamilyParameter",
  isInstance: false,
  isBuiltIn: false,
  isProjectOnly: false,
  familyCount: 2,
  yesNo: false,
  displayUnit: null,
});
const type = (familyId: number, familyName: string, typeName: string): TypeRow => ({
  key: JSON.stringify([familyName, typeName]),
  familyId,
  familyName,
  categoryName: "Air Terminals",
  typeName,
  typeCount: 2,
  values: { Width: "12", Count: "4", Formula: "48" },
  scopes: { Width: "Family", Count: "Family", Formula: "Family" },
  formulas: { Width: "None", Count: "None", Formula: "Present" },
  storageTypes: { Width: "String", Count: "Integer", Formula: "Double" },
  displayUnits: {},
  yesNos: {},
});
const types = [type(1, "Grille", "A"), type(1, "Grille", "B"), type(2, "Diffuser", "C")];
const rows = PARAMS.map((name) => ({
  key: name,
  name,
  kind: "family",
  families: 2,
  filled: 3,
  present: 3,
  filledByFamily: {},
}));
const families = [
  {
    familyId: 1,
    familyUniqueId: "u1",
    name: "Grille",
    category: "",
    types: 2,
    placed: 0,
    params: 3,
  },
  {
    familyId: 2,
    familyUniqueId: "u2",
    name: "Diffuser",
    category: "",
    types: 1,
    placed: 0,
    params: 3,
  },
];
const mount = (over: Partial<TypeGridEdit> = {}, landed?: { row: number; col: number }) => {
  const propose = vi.fn<TypeGridEdit["propose"]>(async () => null);
  const edit: TypeGridEdit = {
    params: new Map(PARAMS.map((name) => [name, param(name)])),
    cells: {},
    propose,
    readOnly: false,
    ...over,
  };
  const view = render(
    <TypeGrid rows={rows} types={types} families={families} edit={edit} landed={landed} />,
  );
  return { propose, view, edit };
};
/** A cell by parameter row and grid column; column 0 is the pinned parameter head. */
const cell = (row: number, col: number) =>
  document.querySelector<HTMLElement>(`[data-grid-cell="${row}:${col}"]`)!;
const active = () => document.querySelector("[data-grid-active]")?.getAttribute("data-grid-cell");

test("is the one grid: a pinned parameter head, a family band over its types, and the metadata popover", () => {
  mount();
  const grid = screen.getByRole("grid", { name: "parameters × family types" });
  expect(grid.classList.contains("pe-grid")).toBe(true);
  expect(grid.getAttribute("aria-colcount")).toBe("4");
  expect(cell(0, 0).hasAttribute("data-grid-pinned")).toBe(true);
  expect(cell(0, 0).textContent).toContain("Width");
  expect(screen.getAllByRole("button", { name: "Metadata for Width" })).toHaveLength(1);
  expect(screen.getByRole("columnheader", { name: "Grille · B" }).textContent).toBe("B");
  const bands = [...grid.querySelectorAll<HTMLElement>(".pe-grid-band")];
  expect(bands.map((band) => [band.textContent, band.style.gridColumn])).toEqual([
    ["Grille", "2 / 4"],
    ["Diffuser", "4 / 5"],
  ]);
  expect(bands[0]!.querySelector("[data-revit-family]")).toBeTruthy();
});

test("moves by arrows, Home/End and Ctrl+Home/End", () => {
  mount();
  fireEvent.pointerDown(cell(0, 1), { button: 0 });
  expect(active()).toBe("0:1");
  const press = (key: string, ctrlKey = false) =>
    fireEvent.keyDown(document.activeElement!, { key, ctrlKey });
  press("ArrowRight");
  expect(active()).toBe("0:2");
  press("ArrowDown");
  expect(active()).toBe("1:2");
  press("End");
  expect(active()).toBe("1:3");
  press("Home");
  expect(active()).toBe("1:0");
  press("End", true);
  expect(active()).toBe("2:3");
  press("Home", true);
  expect(active()).toBe("0:0");
  press("ArrowUp");
  expect(active()).toBe("0:0");
});

test("edits a cell into Families Work, moves down on Enter, and shows a refusal on the cell", async () => {
  const { propose } = mount();
  const type = (at: HTMLElement, text: string) => {
    fireEvent.pointerDown(at, { button: 0 });
    fireEvent.keyDown(at, { key: "Enter" });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter" });
  };

  type(cell(0, 2), "18");
  await waitFor(() => expect(propose).toHaveBeenCalledTimes(1));
  expect(propose).toHaveBeenCalledWith(
    { familyName: "Grille", typeName: "B", parameter: "Width" },
    { value: "18", storageType: "String" },
    "12",
  );
  expect(active()).toBe("1:2");

  // A whole-number parameter refuses text before anything is proposed; the draft reopens with the reason.
  type(cell(1, 3), "four");
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Enter a whole number within the Revit integer range.",
  );
  expect(cell(1, 3).hasAttribute("data-grid-refused")).toBe(true);
  expect(propose).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });

  // A formula-driven value is a fact, not an input: locked, with the fact as its hint.
  expect(cell(2, 1).dataset.hint).toContain("Driven by a formula");
  fireEvent.pointerDown(cell(2, 1), { button: 0 });
  fireEvent.keyDown(cell(2, 1), { key: "Enter" });
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("draws a person's stage and Pea's apart, and reads only when the grid is read-only", () => {
  const key = (typeName: string) =>
    familyCellKey({ familyName: "Grille", typeName, parameter: "Width" });
  const staged = (value: string, by: "human" | "pea") => ({
    edit: { value: { value, storageType: "String" as const }, by },
  });
  const cells = { [key("A")]: staged("14", "human"), [key("B")]: staged("16", "pea") };
  const { view, edit } = mount({ cells });
  expect([cell(0, 1).dataset.staged, cell(0, 1).textContent]).toEqual(["human", "14"]);
  expect([cell(0, 2).dataset.staged, cell(0, 2).dataset.tone]).toEqual(["pea", "pea"]);
  expect(cell(0, 3).dataset.staged).toBeUndefined();

  view.rerender(
    <TypeGrid rows={rows} types={types} families={families} edit={{ ...edit, readOnly: true }} />,
  );
  expect(cell(0, 1).textContent).toBe("12");
  fireEvent.doubleClick(cell(0, 1));
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("a located cell takes the cursor and focus and keeps its landing mark", () => {
  mount({}, { row: 1, col: 2 });
  // Type column 2 is grid column 3: the pinned parameter head is column 0.
  expect(active()).toBe("1:3");
  expect(cell(1, 3).hasAttribute("data-grid-landed")).toBe(true);
  expect(document.activeElement).toBe(cell(1, 3));
  fireEvent.keyDown(cell(1, 3), { key: "ArrowLeft" });
  expect(active()).toBe("1:2");
  expect(cell(1, 3).hasAttribute("data-grid-landed")).toBe(true);
});
