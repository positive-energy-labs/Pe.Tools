// Kit primitive floor (substrate MAP, Contract 3, Wave 2 wc-2-kit-cuts):
// `@pe/kit` package.json `exports` is a closed allowlist. Every subpath sits in exactly one group
// below. Every group (and the root barrel) must match its exact frozen size in CEILINGS (B2-1: no
// free slack — growing or shrinking a group requires an explicit floor update).
// The root barrel is closed the same way: browser.ts hands it to standalone Pages as `window.pe.kit`,
// so Pods reach its names at runtime where no import census can see them.
// B2-2: direct source imports of `@radix-ui/*` are forbidden across `ts/{apps,packages,products}`
// (`cmdk`'s transitive dependency inside `node_modules` stays encapsulated behind `@pe/kit/lang/command`).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";
import ts from "typescript";

const TS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const KIT = resolve(TS_ROOT, "packages/kit");

/** Styles, tokens, theme, keys, helpers and the master table: the floor's substrate, not primitives. */
const FOUNDATION = [
  ".",
  "./base.css",
  "./design-lang.css",
  "./keys",
  "./lang/lang.css",
  "./lib/token",
  "./lib/utils",
  "./table",
  "./table/model",
  "./theme",
] as const;

/** The public UI primitive floor (<= 20); `/design-system` is its visual authority. */
const CORE = [
  "attention",
  "button",
  "cell",
  "chip",
  "command",
  "dialog",
  "empty",
  "input",
  "key-hint",
  "list",
  "outcome",
  "pane",
  "popover",
  "revit-target",
  "scroll",
  "section",
  "switch",
  "switcher",
  "tooltip",
  "write-action",
] as const;

/** The help/teaching overlay: owned boundary, kept whole. */
const TEACH = ["teach", "teaching-layout", "use-teach"] as const;

/** Shared rich-content frames owned by kit (`artifact-frame`, `code` incl. Mermaid). */
const CONTENT = ["artifact-frame", "code"] as const;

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
  content: lang(CONTENT),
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

/** Exact frozen sizes (B2-1: zero free slack; CORE <= 20). Update only by explicit floor ruling. */
const CEILINGS = {
  foundation: 10,
  core: 20,
  teach: 3,
  content: 2,
  "root-barrel": 57,
} as const;

it("holds every group at its exact frozen size (B2-1: no free slack)", () => {
  expect(CORE.length, "CORE must stay <= 20").toBeLessThanOrEqual(20);
  const sizes: Record<string, number> = {
    ...Object.fromEntries(Object.entries(GROUPS).map(([g, keys]) => [g, keys.length])),
    "root-barrel": ROOT_BARREL.length,
  };
  const drifted = Object.entries(CEILINGS)
    .filter(([g, expected]) => sizes[g] !== expected)
    .map(([g, expected]) => ({ group: g, actual: sizes[g], expected }));
  expect(
    drifted,
    "group size drifted from CEILINGS (exact match required, no free slack): update CEILINGS by ruling",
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

const walkTs = (dir: string, rel = ""): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory())
      return ["node_modules", "dist", "dist-installed", ".output"].includes(entry.name)
        ? []
        : walkTs(join(dir, entry.name), path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });

const RADIX_IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*)["']@radix-ui\/[^"']+["']/;

it("bans direct source imports of @radix-ui/* (B2-2; Base UI is the UI primitive layer)", () => {
  const roots: string[] = [];
  for (const kind of ["apps", "packages"]) {
    const parent = join(TS_ROOT, kind);
    if (!existsSync(parent)) continue;
    for (const name of readdirSync(parent)) {
      const src = join(parent, name, "src");
      if (existsSync(src)) roots.push(...walkTs(src, `${kind}/${name}/src`));
    }
  }
  const products = join(TS_ROOT, "products");
  if (existsSync(products)) {
    for (const product of readdirSync(products)) {
      for (const layer of ["web", "domain"]) {
        const src = join(products, product, layer, "src");
        if (existsSync(src)) roots.push(...walkTs(src, `products/${product}/${layer}/src`));
      }
    }
  }
  const hits = roots.filter((rel) => RADIX_IMPORT.test(readFileSync(join(TS_ROOT, rel), "utf8")));
  expect(
    hits,
    "direct @radix-ui/* source import forbidden (B2-2): use @base-ui/react or @pe/kit/lang/command",
  ).toEqual([]);
});
