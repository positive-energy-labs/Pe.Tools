// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { homeFile, landings } from "@pe/agent-contracts/product";
import { afterEach, expect, test } from "vite-plus/test";
import { TutorialHomes } from "./tutorial-homes";
import { tutorialProducts } from "./tutorial-products.generated";

afterEach(cleanup);

function homeRow(name: string) {
  const table = screen.getByRole("grid", { name: "Homes" });
  const rows = within(table).getAllByText(name, {
    exact: true,
    selector: '[data-column-key="home"] > div',
  });
  const row = rows[0]?.closest("tr");
  if (!row) throw Error(`No row for home ${name}`);
  return row;
}

test.each(tutorialProducts)("$id Tutorial renders declared homes and landings", (product) => {
  render(<TutorialHomes product={product} />);
  const lands = landings(product);
  for (const [name, home] of Object.entries(product.homes)) {
    const row = homeRow(name);
    for (const text of [home.key, home.kind, ...Object.values(home.cost)]) {
      expect(row.textContent).toContain(text);
    }
    expect(within(row).getByText(home.rung ?? "Outside ladder")).toBeTruthy();
  }
  for (const cell of Object.keys(product.cells)) {
    const home = Object.hasOwn(lands, cell) ? lands[cell] : "Work";
    expect(
      homeRow(home).querySelector('[data-column-key="cells"]')?.textContent?.split(", "),
    ).toContain(cell);
  }
});

function show(id: string) {
  const product = tutorialProducts.find((product) => product.id === id);
  if (!product) throw Error(`No assembled product ${id}`);
  render(<TutorialHomes product={product} />);
}
const column = (home: string, key: string) =>
  homeRow(home).querySelector(`[data-column-key="${key}"]`);

// Written by hand from the Rooms declaration, so the table is not checked against its own projection.
test("the Rooms table lists the commands that commit to each home, and no plan", () => {
  show("rooms");
  const writers = {
    regions: [
      "rooms.partition",
      "rooms.draw",
      "rooms.merge",
      "takeoffs.adopt",
      "takeoffs.partition",
      "takeoffs.sync",
      "sheet.apply",
    ],
    enclosure: ["takeoffs.adopt"],
    registry: ["takeoffs.adopt"],
    traces: ["rooms.partition", "takeoffs.partition"],
    r10: ["takeoffs.sync"],
  };
  for (const [home, keys] of Object.entries(writers))
    expect(column(home, "commands")?.textContent?.split(", ").sort()).toEqual(keys.sort());
});

test.each([
  ["fans", "settings", "ducts"],
  ["fans", "catalogs", "ducts"],
  ["fans", "losses", "ducts"],
  ["duct-systems", "settings", "ducts"],
  ["ducts", "settings", "ducts"],
  ["rooms", "regions", "rooms"],
])("the %s table names the owner of %s as %s", (id, home, owner) => {
  show(id);
  expect(column(home, "home")?.lastElementChild?.textContent).toBe(owner);
});

test("adding a home to a declaration adds its Tutorial row", () => {
  const [product] = tutorialProducts;
  if (!product) throw Error("No assembled product");
  const example = { ...homeFile("example"), owner: product.id };
  render(<TutorialHomes product={{ ...product, homes: { ...product.homes, example } }} />);
  expect(homeRow("example").textContent).toContain(example.key);
});
