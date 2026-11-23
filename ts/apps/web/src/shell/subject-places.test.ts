// @vitest-environment jsdom
import { test, expect } from "vite-plus/test";
import { restorableTabSearch, restorePageSearch } from "../route/url";

test("an empty host list restores nothing", () => {
  expect(restorableTabSearch("/pumps", new URLSearchParams())).toBeUndefined();
});
test("explicit fields override a Place's codec text independently", () => {
  const place = Object.fromEntries(new URLSearchParams("fan=uid-a%25400&fixture=layout"));
  const memory = restorableTabSearch("/pumps", new URLSearchParams(), place);
  expect(restorePageSearch(memory, {})).toEqual({
    fan: "uid-a%400",
    fixture: "layout",
  });
  expect(restorePageSearch(memory, { fan: "" })).toEqual({
    fan: "",
    fixture: "layout",
  });
});
