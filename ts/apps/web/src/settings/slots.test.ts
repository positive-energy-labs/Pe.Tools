/**
 * /settings' slots (routes MAP row 10; homes MAP slice 6b; ADR 0035 rules 1 and 3 as amended by
 * ADR 0037 rule 8): no subject and a sheet of tiered settings. The address opens a
 * section and can focus the provider that needs attention.
 */
import { expect, test } from "vite-plus/test";
import { module } from "./route.ts";

test("/settings declares no subject, a tiered sheet, and section and lane queries", () => {
  const { spec, data } = module;
  expect(spec.subject).toBeUndefined();
  expect(Object.values(spec.sheet!.bindings).map((binding) => binding.home.at)).toContain(
    "setting",
  );
  expect(
    Object.values(spec.sheet!.bindings).every((binding) => binding.home.at === "setting"),
  ).toBe(true);
  expect(spec.goal).toBeUndefined();
  expect(Object.keys(spec.query ?? {}).sort()).toEqual(["lane", "section"]);
  expect(data.fields.section).toMatchObject({ role: "query", url: "push" });
  expect(data.fields.lane).toMatchObject({ role: "query", url: "push" });
  expect(
    Object.values(data.sheet!.bindings).every((binding) => binding.home.at === "setting"),
  ).toBe(true);
  // The route's own pane holds acts on this machine; values in a home are the kernel sheet's.
  expect(Object.keys(spec.panes)).toEqual(["settings", "sheet"]);
});
