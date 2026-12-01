import { expect, test } from "vite-plus/test";
import type { CapabilityCatalog } from "@pe/agent-contracts";
import { toolRefusal, type DeskDoc } from "./model";
import { needsDocument, plusTools } from "./plus";

// The plus lists builtin tools and Pod Pages (owner ruling 9); a Page is a tool with its own need.
// A Page row's key names its slug: `<pod>--<page>` for a Pod's Page, the bare slug for a scratch one.
const pageRow = (slug: string, title: string, pageNeeds?: string) => {
  const [pod, page] = slug.split("--");
  return {
    kind: "page",
    key: page ? `page:@${pod}/pages/${page}` : `page:@pages/${slug}`,
    title,
    projection: { pane: "page", ...(pageNeeds ? { pageNeeds } : {}) },
  };
};
const catalog = {
  capabilities: [
    pageRow("snowdon-circuits--tour", "Voltage drop", "project"),
    pageRow("lib--families", "Family audit", "family"),
    pageRow("notes", "Notes"),
    { kind: "script", title: "Census", projection: undefined },
  ],
} as unknown as CapabilityCatalog;
const doc = (family: boolean): DeskDoc => ({
  key: family ? "family:file:f" : "project:file:p",
  title: family ? "Fan.rfa" : "Chadds",
  family,
  here: false,
  revit: "2025",
  places: [],
});

test("the plus lists each Pod Page beside the builtin tools, with the need it declares", () => {
  const fans = { route: "fans" as const, name: "Fans", needs: "document" as const };
  const tools = plusTools([fans], catalog);
  expect(tools).toEqual([
    fans,
    { route: "page", name: "Voltage drop", needs: "project", page: "snowdon-circuits--tour" },
    { route: "page", name: "Family audit", needs: "family", page: "lib--families" },
    { route: "page", name: "Notes", needs: "nothing", page: "notes" },
  ]);
  // A Page that declares no need opens at once; a model Page asks for its document.
  expect(tools.map(needsDocument)).toEqual([true, true, true, false]);
  const family = tools[2]!;
  expect(toolRefusal(family.name, family.needs, doc(false))).toBe(
    "Family audit works on family documents; Chadds is a project.",
  );
  expect(toolRefusal(family.name, family.needs, doc(true))).toBeNull();
  expect(toolRefusal(tools[1]!.name, tools[1]!.needs, doc(true))).toMatch(/works on projects/);
  expect(plusTools([fans], undefined)).toEqual([fans]);
});
