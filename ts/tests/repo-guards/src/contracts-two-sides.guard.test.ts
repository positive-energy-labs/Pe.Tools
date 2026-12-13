import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const root = resolve(import.meta.dirname, "../../..");
const checkout = resolve(root, "..");
const contracts = "packages/host-contracts/src/";
const scriptFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const testOrTool =
  /(?:^|\/)(?:tests?|scripts|fixtures|journeys|__tests__|__fixtures__)(?:\/|$)|\.(?:test|spec|typecheck|fixture)\.[^/]+$/;

function trackedAndUnignoredScripts(cwd: string) {
  const paths = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd,
      encoding: "utf8",
    },
  ).split("\0");
  return [...new Set(paths)].filter(
    (file) => scriptFile.test(file) && existsSync(resolve(cwd, file)),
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
  const contractSource = `ts/${contracts}`;
  for (const file of trackedAndUnignoredScripts(checkout)) {
    // Relative imports within the same package, including its generators, remain local.
    if (file.startsWith("ts/packages/host-contracts/")) continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(resolve(checkout, file), "utf8"),
      ts.ScriptTarget.Latest,
    );
    function inspect(node: ts.Node) {
      // Literal module paths include type imports, dynamic imports, re-exports and require().
      if (ts.isStringLiteralLike(node) && /^\.\.?[/\\]/.test(node.text)) {
        const path = posix
          .join(posix.dirname(file), node.text.replaceAll("\\", "/"))
          .split(/[?#]/, 1)[0]!;
        if (path === contractSource.slice(0, -1) || path.startsWith(contractSource)) {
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
  const sources = trackedAndUnignoredScripts(root).filter(
    (file) => file.startsWith(contracts) || sideOf(file),
  );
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
  const modules = new Map<string, Set<ts.Symbol>>();
  const declarations = new Map<ts.Symbol, Set<ts.Declaration>>();
  const sides = new Map<ts.Symbol, Set<string>>();
  const dependencies = new Map<ts.Symbol, Set<ts.Symbol>>();

  function canonical(symbol: ts.Symbol | undefined) {
    if (!symbol) return;
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return checker.getExportSymbolOfSymbol(target);
  }

  function add<K, V>(map: Map<K, Set<V>>, key: K, value: V) {
    const entries = map.get(key);
    if (!entries) {
      map.set(key, new Set([value]));
      return true;
    }
    if (entries.has(value)) return false;
    entries.add(value);
    return true;
  }

  function namespaceAt(node: ts.Node) {
    // A named namespace import has a module alias. An awaited import bound to a local,
    // a destructuring pattern, or a .then parameter carries the module in its type.
    const direct = canonical(checker.getSymbolAtLocation(node));
    if (direct?.declarations?.some(ts.isSourceFile)) return direct;
    const inferred = checker.getTypeAtLocation(node).getSymbol();
    if (inferred?.declarations?.some(ts.isSourceFile)) return inferred;
  }

  function namespaceMember(node: ts.Node, name: string | undefined) {
    const namespace = name === undefined ? undefined : namespaceAt(node);
    return (
      namespace && checker.getExportsOfModule(namespace).find((symbol) => symbol.name === name)
    );
  }

  function reference(node: ts.Node) {
    if (ts.isShorthandPropertyAssignment(node))
      return checker.getShorthandAssignmentValueSymbol(node);
    if (ts.isImportTypeNode(node) && node.qualifier)
      return checker.getSymbolAtLocation(node.qualifier);
    if (ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node))
      return checker.getSymbolAtLocation(
        ts.isPropertyAccessExpression(node) ? node.name : node.right,
      );
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
      return namespaceMember(node.expression, node.argumentExpression.text);
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken)
      return namespaceMember(node.parent, moduleName(node.propertyName ?? node.name));
  }

  for (const file of sources) {
    if (!file.startsWith(contracts)) continue;
    const source = program.getSourceFile(resolve(root, file))!;
    const module = checker.getSymbolAtLocation(source);
    const production = !testOrTool.test(file);
    // The local scope includes private declarations. Module exports add anonymous default
    // declarations. In both cases an alias belongs to the file where its target is defined.
    const candidates = [
      ...checker.getSymbolsInScope(
        source,
        ts.SymbolFlags.Value | ts.SymbolFlags.Type | ts.SymbolFlags.Namespace,
      ),
      ...(module ? checker.getExportsOfModule(module) : []),
    ];
    const definitions = new Set<ts.Symbol>();
    for (const candidate of candidates) {
      const symbol = canonical(candidate);
      if (!symbol) continue;
      // Module augmentations in consumers can share the same TypeScript symbol. Only contract
      // declarations may give it outgoing edges in this graph.
      for (const declaration of symbol.declarations ?? []) {
        if (ts.isSourceFile(declaration) || declaration.getSourceFile() !== source) continue;
        definitions.add(symbol);
        if (production) add(declarations, symbol, declaration);
      }
    }
    // A module with only re-exports has no definitions of its own.
    if (
      definitions.size ||
      source.statements.some(
        (node) => !ts.isExportDeclaration(node) && !ts.isImportDeclaration(node),
      )
    )
      modules.set(file, definitions);
  }

  for (const [symbol, nodes] of declarations) {
    function inspect(node: ts.Node) {
      const target = ts.isIdentifier(node) ? checker.getSymbolAtLocation(node) : reference(node);
      const dependency = canonical(target);
      if (dependency && dependency !== symbol && declarations.has(dependency))
        add(dependencies, symbol, dependency);
      ts.forEachChild(node, inspect);
    }
    for (const declaration of nodes) {
      inspect(declaration);
      if (!ts.isBindingElement(declaration)) continue;
      // A destructured member also relies on the variable's initializer and type. Walk those
      // without crediting its siblings' defaults or namespace members.
      let binding: ts.Node = declaration.parent.parent;
      while (ts.isBindingElement(binding)) binding = binding.parent.parent;
      if (ts.isVariableDeclaration(binding)) {
        if (binding.type) inspect(binding.type);
        if (binding.initializer) inspect(binding.initializer);
      }
    }
  }

  for (const file of sources) {
    const side = sideOf(file);
    if (!side || file.startsWith(contracts)) continue;
    const source = program.getSourceFile(resolve(root, file))!;
    const credit = (target: ts.Symbol | undefined) => {
      const symbol = canonical(target);
      if (symbol && declarations.has(symbol)) add(sides, symbol, side);
    };
    function inspect(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (clause?.name) credit(checker.getSymbolAtLocation(clause.name));
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings))
          for (const { name } of bindings.elements) credit(checker.getSymbolAtLocation(name));
      }
      credit(reference(node));
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }

  // Propagate from each consumed symbol through its own declaration dependencies. A side that
  // uses another export from the same file never confers its ownership on unrelated helpers.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [symbol, targets] of dependencies)
      for (const side of sides.get(symbol) ?? [])
        for (const target of targets) changed = add(sides, target, side) || changed;
  }

  const violations = [...modules]
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([file, definitions]) => {
      if (contractExempt(file)) return [];
      const callers = [
        ...new Set([...definitions].flatMap((symbol) => [...(sides.get(symbol) ?? [])])),
      ].sort();
      return callers.length < 2 ? [`${file}: ${callers.join(", ") || "no production side"}`] : [];
    });
  expect(violations).toEqual([]);
}, 60_000);
