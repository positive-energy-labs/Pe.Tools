import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const root = resolve(import.meta.dirname, "../../..");
const contracts = "packages/host-contracts/src/";
const scriptFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const testOrTool =
  /(?:^|\/)(?:tests?|scripts|fixtures|journeys|__tests__|__fixtures__)(?:\/|$)|\.(?:test|spec|typecheck|fixture)\.[^/]+$/;

function workspaceFiles() {
  const paths = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
    },
  ).split("\0");
  return [...new Set(paths)].filter(
    (file) => scriptFile.test(file) && existsSync(resolve(root, file)),
  );
}

function contractExempt(file: string) {
  const name = file.slice(contracts.length);
  return (
    /^(?:.*\/)?(?:generated|vendor)\//.test(name) ||
    name.endsWith(".generated.ts") ||
    name === "agent/tests/pe-api.typecheck.ts" ||
    name === "agent/tests/write-intent.typecheck.ts" ||
    // Product-Work Insulation Contract: the product-only Work authoring subpath stays stable.
    name === "agent/work-value.ts"
  );
}

function sideOf(file: string) {
  if (testOrTool.test(file)) return;
  const area = /^(apps\/[^/]+|packages\/[^/]+|products\/[^/]+\/[^/]+)\/(?:src|page|routes)\//.exec(
    file,
  )?.[1];
  // Each product layer and independent package is its own caller. In particular host-core
  // is the portable kernel and a separate caller from the desktop host and its internals.
  if (area === "apps/host" || area === "packages/host-internal") return "host";
  if (area === "apps/pea" || area === "packages/mcps") return "pea";
  if (area === "apps/web" || area === "packages/web-kernel") return "web";
  return area;
}

const relativePath = (file: string) => relative(root, file).split(sep).join("/");
function moduleName(node: ts.Node) {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  return undefined;
}

test("all workspace imports enter host-contracts through package exports", () => {
  const violations: string[] = [];
  for (const file of workspaceFiles()) {
    // Relative imports within the same package, including its generators, remain local.
    if (file.startsWith("packages/host-contracts/")) continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(resolve(root, file), "utf8"),
      ts.ScriptTarget.Latest,
    );
    function inspect(node: ts.Node) {
      // Literal module paths include type imports, dynamic imports, re-exports and require().
      if (ts.isStringLiteralLike(node) && /^\.\.?[/\\]/.test(node.text)) {
        const path = posix
          .join(posix.dirname(file), node.text.replaceAll("\\", "/"))
          .split(/[?#]/, 1)[0]!;
        if (path === contracts.slice(0, -1) || path.startsWith(contracts)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          violations.push(`${file}:${line} use a package export instead of ${node.text}`);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  expect(violations).toEqual([]);
});

test("host-contracts definitions serve at least two production sides", () => {
  const sources = workspaceFiles().filter((file) => file.startsWith(contracts) || sideOf(file));
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    skipLibCheck: true,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  host.resolveModuleNameLiterals = (literals, containingFile) => {
    const file = relativePath(containingFile);
    const app = /^(apps\/(?:host|web))\//.exec(file)?.[1];
    return literals.map(({ text }) => {
      const specifier =
        app && /^(?:#|@)\//.test(text) ? resolve(root, app, "src", text.slice(2)) : text;
      return ts.resolveModuleName(specifier, containingFile, options, host, resolutionCache);
    });
  };
  const resolutionCache = ts.createModuleResolutionCache(root, host.getCanonicalFileName, options);
  const program = ts.createProgram(
    sources.map((file) => resolve(root, file)),
    options,
    host,
  );
  const checker = program.getTypeChecker();
  const sides = new Map<string, Set<string>>();
  const imports = new Map<string, Set<string>>();
  const definitions = new Set<string>();

  const resolveAlias = (symbol: ts.Symbol | undefined) =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

  function add(map: Map<string, Set<string>>, key: string, value: string) {
    const entries = map.get(key);
    if (!entries) {
      map.set(key, new Set([value]));
      return true;
    }
    if (entries.has(value)) return false;
    entries.add(value);
    return true;
  }

  for (const file of sources) {
    const source = program.getSourceFile(resolve(root, file))!;
    const internal = file.startsWith(contracts);
    const side = sideOf(file);
    if (internal && testOrTool.test(file) && !contractExempt(file)) {
      // A test under contract source still needs to live with the tests, never count as a caller.
      definitions.add(file);
      continue;
    }
    // A pure barrel introduces no definitions. Alias resolution credits each downstream
    // import to its declaration, through any number of named and star re-exports.
    if (
      internal &&
      !contractExempt(file) &&
      source.statements.some(
        (node) => !ts.isExportDeclaration(node) && !ts.isImportDeclaration(node),
      )
    ) {
      definitions.add(file);
    }

    function credit(symbol: ts.Symbol | undefined, sideEffect = false) {
      for (const decl of resolveAlias(symbol)?.declarations ?? []) {
        if (ts.isSourceFile(decl) && !sideEffect) continue;
        const owner = relativePath(decl.getSourceFile().fileName);
        if (!owner.startsWith(contracts) || owner === file) continue;
        if (internal) add(imports, file, owner);
        else if (side) add(sides, owner, side);
      }
    }

    function creditBinding(module: ts.Symbol | undefined, binding: ts.BindingName | undefined) {
      if (!module || !binding || !ts.isObjectBindingPattern(binding)) return;
      const exports = checker.getExportsOfModule(module);
      for (const item of binding.elements) {
        const name = moduleName(item.propertyName ?? item.name);
        credit(exports.find((symbol) => symbol.name === name));
      }
    }

    function inspect(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (!clause) credit(checker.getSymbolAtLocation(node.moduleSpecifier), true);
        if (clause?.name) credit(checker.getSymbolAtLocation(clause.name));
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings))
          for (const { name } of bindings.elements) credit(checker.getSymbolAtLocation(name));
      }
      if (ts.isImportTypeNode(node) && node.qualifier)
        credit(checker.getSymbolAtLocation(node.qualifier));
      if (ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node)) {
        const receiver = ts.isPropertyAccessExpression(node) ? node.expression : node.left;
        const member = ts.isPropertyAccessExpression(node) ? node.name : node.right;
        if (
          resolveAlias(checker.getSymbolAtLocation(receiver))?.declarations?.some(ts.isSourceFile)
        )
          credit(checker.getSymbolAtLocation(member));
      }
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
        const module = resolveAlias(checker.getSymbolAtLocation(node.expression));
        const key = node.argumentExpression.text;
        if (module?.declarations?.some(ts.isSourceFile))
          credit(checker.getExportsOfModule(module).find(({ name }) => name === key));
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isObjectBindingPattern(node.name)
      ) {
        const expression = ts.isAwaitExpression(node.initializer)
          ? node.initializer.expression
          : node.initializer;
        const module =
          ts.isCallExpression(expression) &&
          expression.expression.kind === ts.SyntaxKind.ImportKeyword
            ? checker.getSymbolAtLocation(expression.arguments[0]!)
            : resolveAlias(checker.getSymbolAtLocation(expression));
        if (module?.declarations?.some(ts.isSourceFile)) creditBinding(module, node.name);
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "then" &&
        ts.isCallExpression(node.expression.expression) &&
        node.expression.expression.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        const callback = node.arguments[0];
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)))
          creditBinding(
            checker.getSymbolAtLocation(node.expression.expression.arguments[0]!),
            callback.parameters[0]?.name,
          );
      }
      ts.forEachChild(node, inspect);
    }
    if (!testOrTool.test(file)) inspect(source);
  }

  // Local dependencies inherit every side of their consumers. Iterate to a fixed point
  // because declarations can share helpers several edges away, including through cycles.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [file, dependencies] of imports)
      for (const side of sides.get(file) ?? [])
        for (const dependency of dependencies) changed = add(sides, dependency, side) || changed;
  }

  expect(
    [...definitions].sort().flatMap((file) => {
      const callers = [...(sides.get(file) ?? [])].sort();
      return callers.length < 2 ? [`${file}: ${callers.join(", ") || "no production side"}`] : [];
    }),
  ).toEqual([]);
}, 30_000);
