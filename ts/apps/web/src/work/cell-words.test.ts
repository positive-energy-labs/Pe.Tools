import { expect, test } from "vite-plus/test";
import { cellWords, proposals, workRows } from "./cell-words";

const fan = "UniqueId:11111111-2222-3333-4444-555555555555-0000abcd";
const fans = cellWords("fans", (code) => (code === fan ? "FC-1" : null));
const said = (left: unknown, right: unknown) =>
  workRows(fans, left, right).rows.map((row) => [row.label, row.before, row.after, row.status]);
const staged = (cell: string, value: unknown) => ({ [cell]: { edit: { value } } });

test("one changed list row reads as that row", () => {
  const rows = [
    { id: "a", name: "Elbow", loss: 0.1 },
    { id: "b", name: "Tee", loss: 0.2 },
  ];
  expect(
    said(staged("rules", rows), staged("rules", [rows[0], { ...rows[1], loss: 0.3 }])),
  ).toEqual([["Rules · b · loss", "0.2", "0.3", "changed"]]);
});

test("a row inserted at the top reads as one new row, with or without ids", () => {
  const named = [
    { id: "a", loss: 1 },
    { id: "b", loss: 2 },
  ];
  expect(said(staged("rules", named), staged("rules", [{ id: "c", loss: 3 }, ...named]))).toEqual([
    ["Rules · c", undefined, "id c, loss 3", "right-only"],
  ]);
  expect(said(staged("rules", ["x", "y"]), staged("rules", ["w", "x", "y"]))).toEqual([
    ["Rules · w", undefined, "w", "right-only"],
  ]);
});

test("a reordered list and rows that share a key still show the change", () => {
  const twins = [
    { name: "a", loss: 1 },
    { name: "a", loss: 2 },
  ];
  expect(said(staged("rules", twins), staged("rules", [twins[1], twins[0]]))).toHaveLength(1);
  expect(said(staged("rules", ["x", "y"]), staged("rules", ["y", "x"]))).toHaveLength(1);
});

test("a measured cell says its element, label and unit, and never its path", () => {
  expect(
    said(
      { equipmentFlows: { [fan]: { edit: { value: 120 } } } },
      { equipmentFlows: { [fan]: { edit: { value: 400 } } } },
    ),
  ).toEqual([["FC-1 · Unit airflow", "120 cfm", "400 cfm", "changed"]]);
  const nameless = cellWords("fans").label(["ratedEsp", fan]);
  expect(nameless).toContain("Unit rated ESP");
  expect(nameless).not.toContain("UniqueId:");
});

test("Pea's values stored before gestures were recorded group by when they were staged", () => {
  const old = (value: number, at: string) => ({ suggestion: { value, by: "pea", at, base: 1 } });
  const doc = {
    equipmentFlows: { a: old(1, "T1"), b: old(2, "T1"), c: old(3, "T2") },
    flows: { d: { edit: { value: 4, by: "human", at: "T1", base: 1 } } },
  };
  expect(proposals(doc).map((group) => group.map(({ path }) => path.join("/")))).toEqual([
    ["equipmentFlows/a", "equipmentFlows/b"],
    ["equipmentFlows/c"],
  ]);
});
