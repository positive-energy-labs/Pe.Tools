import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";
import { discoverProductAssembly } from "../../../packages/product-catalog/scripts/product-assembly.ts";

const root = resolve(import.meta.dirname, "../../..");
const checkout = resolve(root, "..");
const sharedPackageProducts = new Set(
  discoverProductAssembly(checkout)
    .declared.filter(({ key }) => key !== "./product")
    .map(({ folder, id }) => `${folder}/${id}`),
);
const contractPackage = "packages/host-contracts/";
const contracts = `${contractPackage}src/`;
const tooling = new Set([
  "apps/host/scripts/run-t3-pe.ts",
  "apps/web/vite.config.ts",
  "packages/host-contracts/scripts/native-adapter-schema.ts",
  "packages/host-contracts/scripts/route-links-cs.ts",
  "packages/host-contracts/scripts/verify-live.ts",
]);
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
  return /^(?:.*\/)?(?:generated|vendor)\//.test(name);
}

function sideOf(file: string) {
  if (tooling.has(file)) return `tooling:${file}`;
  if (testOrTool.test(file)) return;
  const area = /^(apps\/[^/]+|packages\/[^/]+|products\/[^/]+\/[^/]+)\/(?:src|page|routes)\//.exec(
    file,
  )?.[1];
  // Each declared product has its own consumers, even when it shares packages with another one.
  // Host Core is a separate caller from the desktop host and its internals.
  if (area === "apps/host" || area === "packages/host-internal") return "host";
  if (area === "apps/pea" || area === "packages/mcps") return "pea";
  if (area === "apps/web" || area === "packages/web-kernel") return "web";
  const [kind, folder, , , feature] = file.split("/");
  if (area && kind === "products" && sharedPackageProducts.has(`${folder}/${feature}`))
    return `${area}/${feature}`;
  return area;
}

const relativePath = (file: string) => relative(root, file).split(sep).join("/");
function moduleName(node: ts.Node) {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  return undefined;
}

type PackageExports = Record<string, string | Record<string, string>>;
function packageEntries() {
  const { exports }: { exports: PackageExports } = JSON.parse(
    readFileSync(resolve(root, contractPackage, "package.json"), "utf8"),
  );
  return Object.entries(exports).flatMap(([subpath, target]) =>
    [...new Set(typeof target === "string" ? [target] : Object.values(target))].map(
      (file) =>
        [posix.join(contractPackage, file), `@pe/host-contracts${subpath.slice(1)}`] as const,
    ),
  );
}

test("all workspace imports enter host-contracts through package exports", () => {
  const violations: string[] = [];
  const privateTrees = [`ts/${contracts}`, `ts/${contractPackage}generated/`];
  const storageInternals = new Set([`${contracts}node/store.ts`, `${contracts}store-paths.ts`]);
  for (const [file, subpath] of packageEntries()) {
    if (storageInternals.has(file))
      violations.push(`${subpath} exposes private storage in ${file}`);
  }
  for (const file of trackedAndUnignoredScripts(checkout)) {
    // Relative imports within the same package, including its generators, remain local.
    const internal = file.startsWith(`ts/${contractPackage}`);
    const source = ts.createSourceFile(
      file,
      readFileSync(resolve(checkout, file), "utf8"),
      ts.ScriptTarget.Latest,
    );
    function inspect(node: ts.Node) {
      // Literal module paths include type imports, dynamic imports, re-exports and require().
      if (ts.isStringLiteralLike(node)) {
        const specifier = node.text.replaceAll("\\", "/");
        const app = /^ts\/(apps\/(?:host|web))\//.exec(file)?.[1];
        const from = app && /^[#@]\//.test(specifier) ? `ts/${app}/src` : posix.dirname(file);
        const relative = app && /^[#@]\//.test(specifier) ? `./${specifier.slice(2)}` : specifier;
        const path = /^\.\.?\//.test(relative)
          ? posix.join(from, relative.split(/[?#]/, 1)[0]!)
          : undefined;
        if (
          /^@pe\/host-contracts\/(?:src|generated)\//.test(specifier) ||
          (!internal &&
            path &&
            privateTrees.some((tree) => path === tree.slice(0, -1) || path.startsWith(tree)))
        ) {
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

// OQ-002. These are the exact declarations that protected consumers already import.
// A row must still have its protected consumer and exactly the listed side.
const insulation = [
  {
    side: "packages/host-core",
    reason: "The portable core ports keep their current receipt imports.",
    declarations: [
      ["agent/action-receipts.ts", "NativeReceipt"],
      ["agent/action-receipts.ts", "Observed"],
      ["agent/action-receipts.ts", "Touched"],
    ],
  },
  {
    side: "web",
    reason: "Web keeps its current contract imports.",
    declarations: [
      ["agent/contribution.ts", "pageAddress"],
      ["agent/document-key.ts", "unsaved"],
      ["agent/families.ts", "showFamilyCell"],
      ["agent/family-actions.ts", "familyReadingRoute"],
      ["agent/feed.ts", "feedCursorSchema"],
      ["agent/feed.ts", "staleUnder"],
      ["agent/history.ts", "historyListSchema"],
      ["agent/instances.ts", "InstancesStart"],
      ["agent/machine.ts", "MachineNotice"],
      ["agent/machine.ts", "UpdateTimingReport"],
      ["agent/page-keys.ts", "OrbitLook"],
      ["agent/page-keys.ts", "orbitLooks"],
      ["agent/page-keys.ts", "toggleLayer"],
      ["agent/page-keys.ts", "viewportCodec"],
      ["agent/places.ts", "PlaceOpenTicket"],
      ["agent/pods-actions.ts", "FAMILY_MODEL_SCHEMA"],
      ["agent/pods-actions.ts", "FAMILY_PATCH_SCHEMA"],
      ["agent/pods-actions.ts", "SCHEDULE_PROFILE_SCHEMA"],
      ["agent/pods-actions.ts", "ScheduleApplyResult"],
      ["agent/pods-actions.ts", "ScheduleCaptureResult"],
      ["agent/reading.ts", "Reading"],
      ["agent/reading.ts", "ReadingRequest"],
      ["agent/reading.ts", "readingKey"],
      ["agent/receipts.ts", "ReceiptFaultCode"],
      ["agent/route-address.ts", "placeLink"],
      ["agent/route-address.ts", "placeSearch"],
      ["agent/route-directory.ts", "routePath"],
      ["agent/route-graph.ts", "LayoutNode"],
      ["agent/route-graph.ts", "pane"],
      ["agent/route-graph.ts", "split"],
      ["agent/route-query.ts", "placeQuery"],
      ["agent/route-query.ts", "windowHeldKeys"],
      ["agent/route-query.ts", "withoutWindowKeys"],
      ["agent/route-view.ts", "RouteViewRefusalCode"],
      ["agent/scene-view.ts", "SceneSection"],
      ["agent/scene-view.ts", "SceneView"],
      ["agent/schedule-grid-data.ts", "MeasuredDisplayUnit"],
      ["agent/schedule-grid-data.ts", "MeasuredValue"],
      ["agent/settings.ts", "FileWorkDocument"],
      ["agent/settings.ts", "settingsFieldPointer"],
      ["agent/shell-state.ts", "ShellCut"],
      ["agent/shell-timeline.ts", "ShellTimelineTarget"],
      ["agent/slots/picture.ts", "Mark"],
      ["agent/slots/picture.ts", "PictureScope"],
      ["agent/slots/picture.ts", "Vec3"],
      ["agent/slots/sheet.ts", "servedCells"],
      ["agent/subject-ref.ts", "documentKeyOf"],
      ["agent/subject-ref.ts", "nameOf"],
      ["native-adapter.ts", "NativeMessageEvent"],
      ["native-adapter.ts", "NativeWebView"],
      ["native-adapter.ts", "RendererMessage"],
      ["native-adapter.ts", "postRendererMessage"],
      ["operation-types.ts", "BridgeSessionListEntry"],
      ["operation-types.ts", "OpCallArgs"],
    ],
  },
  {
    side: "products/ducts/contract",
    reason: "The product keeps its current contract imports.",
    declarations: [
      ["agent/product-homes.ts", "entity"],
      ["agent/product-homes.ts", "familyParameter"],
      ["agent/product-homes.ts", "homeFile"],
      ["agent/product-homes.ts", "productRead"],
      ["agent/product-homes.ts", "revitEntity"],
    ],
  },
  {
    side: "products/rooms/contract",
    reason: "The product keeps its current contract imports.",
    declarations: [
      ["agent/product-homes.ts", "externalFile"],
      ["agent/product-homes.ts", "machineFile"],
      ["agent/product-homes.ts", "machineFileHandle"],
    ],
  },
  {
    side: "products/ducts/contract/fans",
    reason: "The product keeps its current contract imports.",
    declarations: [
      ["agent/route.ts", "listFields"],
      ["agent/work-value.ts", "AuthoredValue"],
      ["agent/work-value.ts", "authoredValueSchema"],
    ],
  },
  {
    side: "products/ducts/web/fans",
    reason: "The product keeps its current contract imports.",
    declarations: [["agent/slots/sheet.ts", "espWord"]],
  },
] as const;

// These declarations are the tooling-only surface that predates the guard.
const toolingOnly = [
  [
    "native-adapter.ts#nativeAdapterSchema",
    "packages/host-contracts/scripts/native-adapter-schema.ts",
  ],
  ["node/service-identity.ts#devFrontendPort", "apps/web/vite.config.ts"],
  ["node/service-identity.ts#devT3Home", "apps/host/scripts/run-t3-pe.ts"],
] as const;

function protectedPath(file: string) {
  return /^(?:apps\/web\/src\/|packages\/web-kernel\/src\/|products\/[^/]+\/(?:domain|contract|web)\/|packages\/(?:browser\/|ui\/|runtime\/src\/basis\.ts$|host-core\/src\/ports\.ts$|product-catalog\/src\/client\/))/.test(
    file,
  );
}

// These facades forward the SDK or generated native vocabulary owned by those sources.
// Every other external forwarding site must declare its authority here.
function forwarded(entry: string, origin: string) {
  switch (entry) {
    case `${contracts}sdk-contract.ts`:
      return /\/node_modules\/@pe\/revit-client\/generated\/pe-revit-contract\.ts$/.test(origin);
    case `${contracts}node/sdk-cli.ts`:
      return /\/node_modules\/@pe\/revit-client\/pe-revit-cli\.ts$/.test(origin);
    case `${contracts}node/service-credentials.ts`:
      return /\/node_modules\/@pe\/revit-client\/pe-service\.ts$/.test(origin);
    case `${contracts}agent/catalog.ts`:
      return origin === `${contractPackage}generated/host-ops.generated.ts`;
    // The host answers' generated free-text positions (`scripts/host-answers.ts` classifies them).
    case `${contracts}operation-types.ts`:
      return origin === `${contractPackage}generated/host-answers.generated.ts`;
    default:
      return false;
  }
}

test("each host-contracts export serves at least two production sides", () => {
  const entryPoints = packageEntries();
  const sources = trackedAndUnignoredScripts(root).filter(
    (file) => (file.startsWith(contracts) && !testOrTool.test(file)) || sideOf(file),
  );
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    types: [],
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
    [...new Set([...sources, ...entryPoints.map(([file]) => file)])].map((file) =>
      resolve(root, file),
    ),
    options,
    host,
  );
  const checker = program.getTypeChecker();
  const exported = new Set<ts.Symbol>();
  const entries = new Map<ts.Symbol, Set<string>>();
  const direct = new Map<ts.Symbol, Set<string>>();
  const violations: string[] = [];
  const forwarding = new Map<string, Set<string>>();
  const modules = new Set<ts.Symbol>();
  const origins = new Map<ts.Symbol, Set<ts.Symbol>>();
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
    if (ts.isIdentifier(node)) return checker.getSymbolAtLocation(node);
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

  for (const source of program.getSourceFiles()) {
    const file = relativePath(source.fileName);
    if (!file.startsWith(contractPackage) || testOrTool.test(file)) continue;
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    modules.add(module);
    const exposed = checker.getExportsOfModule(module);
    const candidates = [
      ...checker.getSymbolsInScope(
        source,
        ts.SymbolFlags.Value | ts.SymbolFlags.Type | ts.SymbolFlags.Namespace,
      ),
      ...exposed,
    ];
    for (const candidate of candidates) {
      const symbol = canonical(candidate);
      if (!symbol) continue;
      for (const declaration of symbol.declarations ?? []) {
        if (ts.isSourceFile(declaration) || declaration.getSourceFile() !== source) continue;
        add(declarations, symbol, declaration);
      }
    }
    const subpaths = entryPoints.filter(([path]) => path === file).map(([, subpath]) => subpath);
    for (const name of exposed) {
      const symbol = canonical(name);
      if (!symbol) continue;
      const origin = symbol.declarations?.[0]?.getSourceFile().fileName;
      const path = origin && relativePath(origin);
      if (path?.startsWith(contracts)) {
        exported.add(symbol);
        for (const subpath of subpaths) add(entries, symbol, subpath);
      } else if (file.startsWith(contracts)) {
        if (path && forwarded(file, path)) add(forwarding, file, name.name);
        else
          violations.push(
            `${file}#${name.name}: unexpected forwarding from ${path ?? "unresolved declaration"}`,
          );
      }
    }
  }

  function loadedModule(node: ts.Node) {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const bindings = node.importClause?.namedBindings;
      if (
        !node.importClause?.name &&
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length &&
        bindings.elements.every(({ isTypeOnly }) => isTypeOnly)
      )
        return;
      return checker.getSymbolAtLocation(node.moduleSpecifier);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      if (
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.every(
          ({ isTypeOnly, name }) =>
            isTypeOnly ||
            !((canonical(checker.getSymbolAtLocation(name))?.flags ?? 0) & ts.SymbolFlags.Value),
        )
      )
        return;
      return checker.getSymbolAtLocation(node.moduleSpecifier);
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments.length &&
      ts.isStringLiteralLike(node.arguments[0]!)
    ) {
      return checker.getSymbolAtLocation(node.arguments[0]!);
    }
  }

  for (const module of modules) {
    const source = module.declarations?.find(ts.isSourceFile);
    if (!source) continue;
    // Module-body effects belong to a module load. Declaration bodies and initializers
    // have their own owners and must never credit unrelated exports in that module.
    function inspectEffect(node: ts.Node) {
      const target = canonical(reference(node));
      if (target && declarations.has(target)) add(dependencies, module, target);
      const loaded = loadedModule(node);
      if (loaded && modules.has(loaded)) add(dependencies, module, loaded);
      ts.forEachChild(node, inspectEffect);
    }
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
        const loaded = loadedModule(statement);
        if (loaded && modules.has(loaded)) add(dependencies, module, loaded);
      } else if (
        ts.isExpressionStatement(statement) ||
        ts.isIfStatement(statement) ||
        ts.isTryStatement(statement) ||
        ts.isIterationStatement(statement, false) ||
        ts.isSwitchStatement(statement) ||
        ts.isBlock(statement)
      ) {
        inspectEffect(statement);
      }
    }
  }

  for (const [symbol, nodes] of declarations) {
    function inspect(node: ts.Node) {
      const target = reference(node);
      const dependency = canonical(target);
      if (dependency && dependency !== symbol && declarations.has(dependency))
        add(dependencies, symbol, dependency);
      const loaded = loadedModule(node);
      if (loaded && modules.has(loaded)) add(dependencies, symbol, loaded);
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
    if (!side || (file.startsWith(contractPackage) && !tooling.has(file))) continue;
    const source = program.getSourceFile(resolve(root, file))!;
    const credit = (target: ts.Symbol | undefined) => {
      const symbol = canonical(target);
      if (symbol && declarations.has(symbol)) {
        add(sides, symbol, side);
        add(direct, symbol, file);
        add(origins, symbol, symbol);
      }
    };
    function inspect(node: ts.Node) {
      const loaded = loadedModule(node);
      if (loaded && modules.has(loaded)) {
        add(sides, loaded, side);
        add(origins, loaded, loaded);
      }
      // Imports and re-exports may evaluate a module. Only actual references count as use
      // of the bound declarations, including references through consumer-owned barrels.
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
      credit(reference(node));
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }

  // Propagate from actual references through only the declarations they depend on.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [symbol, targets] of dependencies) {
      for (const target of targets) {
        for (const side of sides.get(symbol) ?? []) changed = add(sides, target, side) || changed;
        for (const origin of origins.get(symbol) ?? [])
          changed = add(origins, target, origin) || changed;
      }
    }
  }

  const allowed = new Set<ts.Symbol>();
  const keyOf = (file: string, name: string) => `${file}#${name}`;
  const definitions = new Map<string, ts.Symbol>();
  for (const symbol of exported) {
    const declaration = [...(declarations.get(symbol) ?? [])][0];
    if (!declaration) continue;
    const file = relativePath(declaration.getSourceFile().fileName);
    if (!contractExempt(file))
      definitions.set(keyOf(file.slice(contracts.length), symbol.name), symbol);
  }
  for (const { side, declarations: frozen } of insulation) {
    for (const [file, name] of frozen) {
      const key = keyOf(file, name);
      const symbol = definitions.get(key);
      const consumers = symbol && direct.get(symbol);
      const callers = symbol && sides.get(symbol);
      if (
        !symbol ||
        allowed.has(symbol) ||
        !consumers?.size ||
        ![...consumers].every(protectedPath) ||
        callers?.size !== 1 ||
        !callers.has(side)
      ) {
        violations.push(`${contracts}${key}: stale or invalid insulation entry (${side})`);
      } else {
        allowed.add(symbol);
      }
    }
  }

  const allowedTooling = new Set<ts.Symbol>();
  for (const [key, file] of toolingOnly) {
    const symbol = definitions.get(key);
    const callers = symbol && sides.get(symbol);
    if (
      !symbol ||
      callers?.size !== 1 ||
      !callers.has(`tooling:${file}`) ||
      !direct.get(symbol)?.has(file)
    )
      violations.push(`${contracts}${key}: stale or invalid tooling-only export (${file})`);
    else allowedTooling.add(symbol);
  }

  const crossModule = new Set<ts.Symbol>();
  for (const [owner, targets] of dependencies) {
    if (!sides.get(owner)?.size) continue;
    const ownerFile = owner.declarations?.[0]?.getSourceFile();
    for (const target of targets) {
      if (target.declarations?.[0]?.getSourceFile() !== ownerFile) crossModule.add(target);
    }
  }

  for (const [key, symbol] of definitions) {
    const callers = [...(sides.get(symbol) ?? [])].sort();
    const roots = [...(origins.get(symbol) ?? [])];
    const demanded = direct.get(symbol)?.size || crossModule.has(symbol);
    const production = callers.some((caller) => !caller.startsWith("tooling:"));
    if (
      (callers.length >= 2 && production && demanded) ||
      allowed.has(symbol) ||
      allowedTooling.has(symbol)
    )
      continue;
    // Only a dependency crossing a source-module boundary needs an export of its own.
    if (crossModule.has(symbol) && roots.length && roots.every((origin) => allowed.has(origin)))
      continue;
    const subpaths = [...(entries.get(symbol) ?? [])].sort();
    violations.push(
      `${contracts}${key} [${subpaths.join(", ") || "package-private export"}]: ${callers.join(", ") || "no production side"}${callers.length && !demanded ? " (same-file only)" : ""}`,
    );
  }
  expect(violations.sort()).toEqual([]);
}, 60_000);
