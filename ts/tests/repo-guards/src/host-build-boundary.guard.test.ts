/** Walk runtime imports from both builds, including Vite globs and lazy routes. */
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import ts from "typescript";

const root = resolve(import.meta.dirname, "../../..");
const slash = (path: string) => path.replaceAll("\\", "/");
const options = (app: string) => {
  const config = ts.readConfigFile(join(root, app, "tsconfig.json"), ts.sys.readFile);
  return ts.parseJsonConfigFileContent(config.config, ts.sys, join(root, app)).options;
};

const runtimeImports = (source: ts.SourceFile) => {
  const imports: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names = clause?.namedBindings;
      if (
        !clause?.isTypeOnly &&
        !(
          !clause?.name &&
          names &&
          ts.isNamedImports(names) &&
          names.elements.length &&
          names.elements.every((name) => name.isTypeOnly)
        )
      )
        imports.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const names = node.exportClause;
      if (
        !(
          names &&
          ts.isNamedExports(names) &&
          names.elements.length &&
          names.elements.every((name) => name.isTypeOnly)
        )
      )
        imports.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      imports.push(node.arguments[0].text);
    // Vite's `import.meta.glob` is an edge too (route/registry.ts reaches every route.ts this way):
    // each match is imported by its relative path.
    else if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "import.meta.glob" &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      for (const match of globSync(node.arguments[0].text, { cwd: dirname(source.fileName) }))
        imports.push(`./${slash(match)}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports;
};

/** Every repo module the build reaches from `entries`, with each forbidden edge `file: specifier`. */
function closure(
  entries: string[],
  compiler: ts.CompilerOptions,
  forbid: (specifier: string, target: string | undefined) => boolean,
) {
  const seen = new Set<string>(),
    offenders: string[] = [];
  const walk = (file: string) => {
    file = slash(ts.sys.realpath?.(file) ?? file);
    if (seen.has(file) || !existsSync(file)) return;
    seen.add(file);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const specifier of runtimeImports(source)) {
      const target = ts.resolveModuleName(specifier, file, compiler, ts.sys).resolvedModule
        ?.resolvedFileName;
      const resolved = target && slash(ts.sys.realpath?.(target) ?? target);
      // Even a deleted file or a non-TS asset still has a destination across the boundary.
      const destination =
        resolved ??
        (specifier.startsWith(".") ? slash(resolve(dirname(file), specifier)) : undefined);
      if (forbid(specifier, destination))
        offenders.push(`${slash(file).slice(root.length + 1)}: ${specifier}`);
      else if (
        resolved &&
        !resolved.includes("/node_modules/") &&
        !/\.d\.[cm]?ts$/.test(resolved) &&
        !resolved.endsWith(".json")
      )
        walk(resolved);
    }
  };
  // A renamed entry must fail here: walking nothing would report a clean build.
  for (const entry of entries) {
    if (!existsSync(entry))
      throw Error(`Build entry is missing: ${slash(entry).slice(root.length + 1)}`);
    walk(entry);
  }
  return { seen, offenders };
}

test(
  "the host registers every screen read and reaches no web module",
  { timeout: 120_000 },
  async () => {
    const { seen, offenders } = closure(
      [join(root, "apps/host/src/plugin.ts")],
      options("apps/host"),
      (specifier, target) =>
        /^(?:react(?:-dom)?(?:\/|$)|@tanstack\/react-|lucide-react|@pe\/web(?:-kernel)?(?:\/|$))|\.(?:css|scss|less)$/.test(
          specifier,
        ) || !!target?.includes("/apps/web/"),
    );
    expect(offenders).toEqual([]);
    const names = ["families", "controls", "ops", "page", "pods", "settings"];
    for (const name of names)
      expect(seen).toContain(slash(join(root, "apps/host/src/reads", name + ".ts")));
    const { makeDesktopReadDefinitions } =
      await import("../../../apps/host/src/reads/desktop-reads.ts");
    const keys = makeDesktopReadDefinitions({}).map((read) => read.key);
    for (const key of [
      "families.view",
      "open.documents",
      "ops.workspace",
      "page.roster",
      "pods.roster",
      "pods.author",
      "settings.machine",
    ])
      expect(keys.filter((k) => k === key)).toEqual([key]);
  },
);

test("the web build reaches its plain file routes and no host module", { timeout: 120_000 }, () => {
  const entries = [
    join(root, "apps/web/src/router.tsx"),
    join(root, "apps/web/src/routes/__root.tsx"),
  ];
  const reached = [
    "apps/web/src/routes/rooms.tsx",
    "apps/web/src/routes/fans.tsx",
    "apps/web/src/routes/ops.tsx",
    "apps/web/src/work/feed.ts",
  ];
  // Vite resolves a client build under the `browser` export condition (@pe/runtime/context's browser twin).
  const { seen, offenders } = closure(
    entries,
    { ...options("apps/web"), customConditions: ["browser"] },
    (specifier, target) =>
      specifier.startsWith("node:") ||
      /^@pe\/host(?:-core|-internal)?(?:\/|$)/.test(specifier) ||
      !!target?.includes("/apps/host/"),
  );
  expect(
    {
      hostEdges: offenders,
      unreached: reached.filter((file) => !seen.has(slash(join(root, file)))),
    },
    "the web build no longer reaches its file routes or its builtin registry from router.tsx",
  ).toEqual({ hostEdges: [], unreached: [] });
});
