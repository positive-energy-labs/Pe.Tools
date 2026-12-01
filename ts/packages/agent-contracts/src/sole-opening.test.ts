import { expect, test } from "vite-plus/test";
import { soleOpening, type PageNeeds } from "./contribution.ts";

const project = (key: string) => ({ key, family: false });
const family = (key: string) => ({ key, family: true });
// ADR 0062 rule 5, the one rule every Page opener calls (host redirect, plus, workbench link, Pea).
test.each<[PageNeeds, string, { key: string; family: boolean }[], string | undefined]>([
  ["none", "0 open", [], undefined],
  ["none", "1 open", [project("a")], undefined],
  ["none", "2 open", [project("a"), project("b")], undefined],
  ["document", "0 open", [], undefined],
  ["document", "1 open", [project("a")], "a"],
  ["document", "2 open", [project("a"), family("f")], undefined],
  ["project", "1 project beside a family", [project("a"), family("f")], "a"],
  ["family", "1 family beside a project", [project("a"), family("f")], "f"],
  ["family", "only a project", [project("a")], undefined],
])("a Page needing %s, %s, opens on %o", (needs, _case, open, expected) => {
  expect(soleOpening(needs, open)).toBe(expected);
});
