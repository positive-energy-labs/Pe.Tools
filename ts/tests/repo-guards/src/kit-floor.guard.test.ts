// Kit primitive floor (substrate MAP, Contract 3): `@pe/kit` package.json `exports` is a closed
// allowlist. Every subpath sits in exactly one group below. Adding an export fails here until it is
// listed; every group (and the root barrel) has a frozen maximum (CEILINGS), so a new entry needs
// another in the same group to leave, or an explicit floor ruling. Slated lists should only shrink:
// when an owner deletes or relocates an export, drop its row and lower its ceiling.
// The root barrel is closed the same way: browser.ts hands it to standalone Pages as `window.pe.kit`,
// so Pods reach its names at runtime where no import census can see them.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";
import ts from "typescript";

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../packages/kit");

/** Styles, tokens, theme, keys, helpers and the master table: the floor's substrate, not primitives. */
const FOUNDATION = [
  ".",
  "./anatomy/press-content",
  "./base.css",
  "./design-lang.css",
  "./keys",
  "./style.css",
  "./theme",
  "./lang/lang.css",
  "./lib/token",
  "./lib/tv",
  "./lib/use-copy",
  "./lib/utils",
  "./table/cell-navigation",
  "./table/cells",
  "./table/master-table-columns",
  "./table/model",
  "./table/query",
  "./table/query-filters",
  "./table/query-workbench",
  "./table/table",
  "./table/view",
] as const;

/** The public UI primitive floor; `/design-system` is its visual authority. */
const CORE = [
  "accordion",
  "artifact-frame",
  "button",
  "button-group",
  "chip",
  "collection",
  "command",
  "dialog",
  "empty",
  "hover-card",
  "input",
  "key-hint",
  "list-view",
  "outcome",
  "popover",
  "row",
  "section",
  "switch",
  "switch-row",
  "switcher",
  "tooltip",
  "value-diff",
  "write-action",
] as const;

/** The help/teaching overlay: owned boundary, kept whole. */
const TEACH = ["gesture-glyph", "list-teaching", "teach", "teaching-layout", "use-teach"] as const;

/** wc-2-kit-cuts: cut, relocate to the owning app/product folder, or promote into CORE by ruling. */
const SLATED_FOR_WC2_CUT = [
  "arming-strip",
  "attention",
  "cell",
  "code",
  "coverage-bar",
  "declutter",
  "edge-gauge",
  "find-sheet",
  "go-to",
  "hover-grace",
  "land",
  "leader-diagram",
  "legend",
  "list-popup",
  "live-orbit",
  "minimap",
  "move",
  "page-map",
  "reach",
  "readout",
  "revit-target",
  "scroll",
  "search-control",
  "shed-words",
  "subject-text",
  "thumb",
  "verdict",
] as const;

/** wc-3-dockview: bespoke pane docking, retired if dockview passes S3. */
const SLATED_FOR_WC3_CUT = [
  "floater",
  "layout-graph",
  "pane",
  "pane-crumb",
  "pane-resize",
  "pane-reveal",
  "work",
] as const;

/** `@pe/kit` root barrel names (src/index.tsx), the standalone Page surface. */
const ROOT_BARREL = [
  "ArtifactFrame",
  "Button",
  "Code",
  "Column",
  "GraphFrameAct",
  "GraphLayoutState",
  "GraphLayoutView",
  "GraphLayoutViewProps",
  "GraphPaneState",
  "GraphSolution",
  "Ground",
  "HoverCard",
  "HoverCardContent",
  "HoverCardTrigger",
  "Input",
  "KeyScope",
  "ListController",
  "ListOptions",
  "ListRowParts",
  "ListState",
  "ListView",
  "Mermaid",
  "PaneApi",
  "Picker",
  "Popover",
  "PopoverClose",
  "PopoverDescription",
  "PopoverTitle",
  "PopoverTrigger",
  "React",
  "SubjectPart",
  "SubjectPopoverContent",
  "SubjectText",
  "SubjectTextContext",
  "SubjectTextScope",
  "Switcher",
  "Table",
  "TableState",
  "ThemeMode",
  "ThemeToggle",
  "Tooltip",
  "TooltipContent",
  "TooltipHint",
  "TooltipProvider",
  "TooltipTrigger",
  "createRoot",
  "emptyListState",
  "graphTeaching",
  "h",
  "readTheme",
  "reduceLayout",
  "subjectDocument",
  "useEffect",
  "useList",
  "useReducer",
  "useState",
  "useThemeMode",
  "writeTheme",
] as const;

const lang = (names: readonly string[]) => names.map((name) => `./lang/${name}`);
const GROUPS = {
  foundation: FOUNDATION,
  core: lang(CORE),
  teach: lang(TEACH),
  "slated-for-wc2-cut": lang(SLATED_FOR_WC2_CUT),
  "slated-for-wc3-cut": lang(SLATED_FOR_WC3_CUT),
};

const exported = Object.keys(
  (JSON.parse(readFileSync(`${KIT}/package.json`, "utf8")) as { exports: Record<string, string> })
    .exports,
);
const listed = Object.entries(GROUPS).flatMap(([group, keys]) =>
  keys.map((key) => ({ group, key })),
);

it("lists every @pe/kit export (closed allowlist)", () => {
  const known = new Set(listed.map((row) => row.key));
  expect(
    exported.filter((key) => !known.has(key)),
    "unlisted @pe/kit export: remove one, or rule it into a group in kit-floor.guard.test.ts",
  ).toEqual([]);
});

it("keeps no stale allowlist rows (the floor only shrinks)", () => {
  const live = new Set(exported);
  expect(
    listed.filter((row) => !live.has(row.key)),
    "export is gone: delete its allowlist row",
  ).toEqual([]);
});

it("places each export in exactly one group", () => {
  const seen = new Map<string, string[]>();
  for (const { group, key } of listed) seen.set(key, [...(seen.get(key) ?? []), group]);
  expect([...seen].filter(([, groups]) => groups.length > 1)).toEqual([]);
});

/** Frozen maxima: one in, one out per group. Lower these as groups shrink; never raise without a ruling. */
const CEILINGS = {
  foundation: 21,
  // Contract 3 floor ruling (one-surface-20261208): `command` enters CORE ahead of its paired
  // cuts; `wa-2-one-find` deletes `find-sheet` (slated-for-wc2-cut 27 -> 26) and `wc-2-kit-cuts`
  // retires list-search/search-control/list-popup/go-to onto it, so the total export count is
  // net-flat by wave 1 close. No other ceiling moves for it.
  core: 23,
  teach: 5,
  "slated-for-wc2-cut": 27,
  "slated-for-wc3-cut": 7,
  "root-barrel": 58,
} as const;

it("holds every group at its ceiling (one in, one out)", () => {
  const sizes = {
    ...Object.fromEntries(Object.entries(GROUPS).map(([g, keys]) => [g, keys.length])),
    "root-barrel": ROOT_BARREL.length,
  };
  const over = Object.entries(CEILINGS).filter(([g, max]) => (sizes[g] ?? Infinity) > max);
  expect(
    over,
    "group grew past its frozen ceiling: remove one, or raise CEILINGS by ruling",
  ).toEqual([]);
});

const barrelNames = () => {
  const file = `${KIT}/src/index.tsx`;
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  return source.statements.flatMap((node): string[] => {
    if (ts.isExportDeclaration(node))
      return node.exportClause && ts.isNamedExports(node.exportClause)
        ? node.exportClause.elements.map((element) => element.name.text)
        : [`* from ${node.moduleSpecifier?.getText(source)}`];
    if (!ts.canHaveModifiers(node)) return [];
    if (!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return [];
    if (ts.isVariableStatement(node))
      return node.declarationList.declarations.map((d) => d.name.getText(source));
    return "name" in node && node.name ? [(node.name as ts.Identifier).text] : ["<anonymous>"];
  });
};

it("closes the root barrel (one in, one out)", () => {
  expect(barrelNames().sort(), "root barrel drifted: update ROOT_BARREL by ruling").toEqual(
    [...ROOT_BARREL].sort(),
  );
});
