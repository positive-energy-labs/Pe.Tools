import ts from "typescript";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { expect, test } from "vite-plus/test";

const packages = resolve(import.meta.dirname, "../../../packages");

test("raw Work reads stay inside route-workspace internals", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const paths = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/);
  const offenders = paths.flatMap((path) => {
    if (
      !/\.tsx?$/.test(path) ||
      /\.test[.-]|\/tests\//.test(path) ||
      path === "packages/runtime/src/route-workspace.ts"
    )
      return [];
    const source = readFileSync(resolve(root, path), "utf8");
    return [...source.matchAll(/\.\s*readRaw\s*\(/g)].map(
      (match) => `${path}:${source.slice(0, match.index).split("\n").length}`,
    );
  });
  expect(offenders).toEqual([]);
});

test("Pea has one capability admission door", () => {
  const files = ["mcps", "product-catalog"].flatMap((name) =>
    readdirSync(resolve(packages, name, "src"), { recursive: true }).map(
      (file) => `${name}/src/${file}`,
    ),
  );
  const owners = files
    .filter((path) => String(path).endsWith(".ts"))
    .flatMap((path) =>
      [
        ...readFileSync(resolve(packages, String(path)), "utf8").matchAll(
          /function runCapability\b/g,
        ),
      ].map(() => String(path).replaceAll("\\", "/")),
    );
  expect(owners).toEqual(["product-catalog/src/node/admission.ts"]);
});

test("production workspace acquisitions carry context", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const paths = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(
      (path) =>
        /\.tsx?$/.test(path) &&
        !/\.test[.-]|\/tests\//.test(path) &&
        path !== "packages/runtime/src/route-workspace.ts",
    );
  const candidates = paths.filter((path) =>
    /\.\s*(?:view|read|subscribe)\s*\(/.test(readFileSync(resolve(root, path), "utf8")),
  );
  const program = ts.createProgram(
    candidates.map((path) => resolve(root, path)),
    {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
      noEmit: true,
      strict: true,
      jsx: ts.JsxEmit.ReactJSX,
    },
  );
  const checker = program.getTypeChecker(),
    offenders: string[] = [];
  for (const path of candidates) {
    const source = program.getSourceFile(resolve(root, path))!;
    const visit = (node: ts.Node) => {
      // Name first, type second: getTypeAtLocation is the cost (20 s over every property-access call),
      // so only a call named like a Work acquisition is ever typed.
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ["view", "read", "subscribe"].includes(node.expression.name.text)
      ) {
        const method = node.expression.name.text;
        const type = checker.getNonNullableType(
          checker.getTypeAtLocation(node.expression.expression),
        );
        if (type.getSymbol()?.name === "RouteWorkspace") {
          const required = method === "subscribe" ? 2 : 3;
          const context = node.arguments[required - 1];
          const contextType = context && checker.getTypeAtLocation(context);
          const maybeAbsent = (type: ts.Type): boolean =>
            !!(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) ||
            (type.isUnion() && type.types.some(maybeAbsent));
          if (!contextType || maybeAbsent(contextType))
            offenders.push(
              `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${method}`,
            );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(offenders).toEqual([]);
  // Measured budget, not a guess: createProgram ~5 s plus lazy type resolution of 416 name-matched
  // receivers ~7-10 s (6 are RouteWorkspace; a few Effect-typed sites cost 1-2 s each and are irreducible
  // without changing verdicts). Test wall: 15-19 s quiet (6 runs), 29 s with sibling writers running
  // (observed worst). 90 s = 3x that worst, the 3-4x slowdown this machine shows when busy.
}, 90_000);

test("native evidence mint stays private inside I/O functions (P29-CONTRACT.md V3-A, P57)", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const publicNativeEvidence = readFileSync(
    resolve(root, "packages/host-internal/src/native-evidence.ts"),
    "utf8",
  );
  expect(publicNativeEvidence).not.toMatch(
    /export\s+(?:async\s+)?function\s+(?:mint|combine|seal)/,
  );

  // Deleted v2 cross-module mint API must stay deleted.
  expect(existsSync(resolve(root, "apps/host/src/native-evidence-seal.ts"))).toBe(false);

  const bridgeTransport = readFileSync(
    resolve(root, "apps/host/src/sdk-bridge-transport.ts"),
    "utf8",
  );
  expect(bridgeTransport).not.toMatch(/export\s+(?:async\s+)?function\s+decodeBridgeWireReply\b/);

  // I/O module's own export surface must stay fixed: NO exported mint/combine/seal functions.
  const wireRelPath = "apps/host/src/native-wire.ts";
  const wireAbsPath = resolve(root, wireRelPath);
  const wireStem = wireAbsPath.replace(/\.[mc]?[tj]sx?$/, "");
  const wireSource = ts.createSourceFile(
    wireAbsPath,
    readFileSync(wireAbsPath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const wireExports: string[] = [];
  for (const stmt of wireSource.statements) {
    const isExported =
      ts.canHaveModifiers(stmt) &&
      ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(stmt) && isExported && stmt.name) {
      wireExports.push(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && isExported) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) wireExports.push(decl.name.text);
      }
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) wireExports.push(el.name.text);
      } else {
        wireExports.push("*");
      }
    } else if (ts.isExportAssignment(stmt)) {
      wireExports.push("default");
    }
  }
  expect(wireExports.sort()).toEqual([
    "fetchBridgeBytes",
    "fetchBridgeOp",
    "spawnPeRevit",
    "verifiedEvidenceSha",
  ]);

  // V3-A (R1b): pin the I/O entry-point parameter signatures so no optional trailing
  // callerStdout / bytes / reader parameter can ever be added.
  const spawnDecl = wireSource.statements.find(
    (stmt): stmt is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(stmt) && stmt.name?.text === "spawnPeRevit",
  );
  expect(spawnDecl).toBeDefined();
  expect(
    spawnDecl!.parameters.map((param) =>
      ts.isIdentifier(param.name) ? param.name.text : param.name.getText(wireSource),
    ),
  ).toEqual(["args", "limit"]);

  const fetchOpDecl = wireSource.statements
    .filter(ts.isVariableStatement)
    .flatMap((stmt) => stmt.declarationList.declarations)
    .find((decl) => ts.isIdentifier(decl.name) && decl.name.text === "fetchBridgeOp");
  expect(fetchOpDecl?.initializer && ts.isCallExpression(fetchOpDecl.initializer)).toBe(true);
  const fetchOpCall = fetchOpDecl!.initializer as ts.CallExpression;
  const fetchOpBody = fetchOpCall.arguments[0];
  expect(fetchOpBody && ts.isFunctionExpression(fetchOpBody)).toBe(true);
  expect(
    (fetchOpBody as ts.FunctionExpression).parameters.map((param) =>
      ts.isIdentifier(param.name) ? param.name.text : param.name.getText(wireSource),
    ),
  ).toEqual(["endpoint", "path", "options"]);

  const ioTransportCallers = new Set([
    "apps/host/src/sdk-bridge-transport.ts",
    "apps/host/src/sdk-dispatch.ts",
    "apps/host/src/native-receipts.ts",
  ]);
  // Journal/persistence callers share native-wire.ts's
  // WeakMap only via `verifiedEvidenceSha`; they may NEVER import I/O primitives, namespace,
  // dynamic import(), or re-export anything from it.
  const verifierOnlyCallers = new Set([
    "apps/host/src/action-journal.ts",
    "apps/host/src/journal-rows.ts",
  ]);

  const targetsWire = (absFile: string, specifier: string): boolean => {
    const cleaned = specifier.split(/[?#]/, 1)[0] ?? specifier;
    if (/(?:^|\/)native-wire(?:\.[mc]?[tj]sx?)?$/.test(cleaned)) return true;
    if (cleaned.startsWith(".") || cleaned.startsWith("/")) {
      const resolved = resolve(dirname(absFile), cleaned).replace(/\.[mc]?[tj]sx?$/, "");
      if (resolved === wireStem) return true;
    }
    return false;
  };

  const unwrapExpr = (expr: ts.Expression): ts.Expression => {
    let cur = expr;
    for (;;) {
      if (
        ts.isParenthesizedExpression(cur) ||
        ts.isAsExpression(cur) ||
        ts.isSatisfiesExpression(cur) ||
        ts.isNonNullExpression(cur)
      ) {
        cur = cur.expression;
      } else {
        return cur;
      }
    }
  };

  const referencesLocalDirect = (expr: ts.Expression, locals: ReadonlySet<string>): boolean => {
    const inner = unwrapExpr(expr);
    if (ts.isIdentifier(inner)) return locals.has(inner.text);
    if (ts.isObjectLiteralExpression(inner)) {
      return inner.properties.some((prop) => {
        if (ts.isShorthandPropertyAssignment(prop)) return locals.has(prop.name.text);
        if (ts.isPropertyAssignment(prop)) return referencesLocalDirect(prop.initializer, locals);
        if (ts.isSpreadAssignment(prop)) return referencesLocalDirect(prop.expression, locals);
        return false;
      });
    }
    if (ts.isArrayLiteralExpression(inner)) {
      return inner.elements.some((el) =>
        ts.isSpreadElement(el)
          ? referencesLocalDirect(el.expression, locals)
          : referencesLocalDirect(el, locals),
      );
    }
    return false;
  };

  const paths = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages", "tests"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(
      (path) =>
        /\.[mc]?[tj]sx?$/.test(path) && path !== wireRelPath && existsSync(resolve(root, path)),
    );

  const offenders: string[] = [];
  for (const path of paths) {
    const absFile = resolve(root, path);
    const source = readFileSync(absFile, "utf8");
    const isGuardSelf = path === "tests/repo-guards/src/action-authority.guard.test.ts";

    // Fast path: AST-inspect any file referencing native-wire (or any allowed caller).
    if (
      source.includes("native-wire") ||
      ioTransportCallers.has(path) ||
      verifierOnlyCallers.has(path)
    ) {
      const sf = ts.createSourceFile(absFile, source, ts.ScriptTarget.Latest, true);
      const lineOf = (node: ts.Node) =>
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const importedWireLocals = new Set<string>();

      const inspectImportsAndReexports = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const spec = node.moduleSpecifier.text;
          if (targetsWire(absFile, spec)) {
            if (!ioTransportCallers.has(path) && !verifierOnlyCallers.has(path)) {
              offenders.push(`${path}:${lineOf(node)} forbidden import of ${spec}`);
            } else if (!node.importClause) {
              offenders.push(`${path}:${lineOf(node)} side-effect import of ${spec}`);
            } else if (node.importClause.name) {
              offenders.push(`${path}:${lineOf(node)} default import of ${spec}`);
            } else if (
              !node.importClause.namedBindings ||
              !ts.isNamedImports(node.importClause.namedBindings)
            ) {
              offenders.push(`${path}:${lineOf(node)} namespace import of ${spec}`);
            } else {
              for (const el of node.importClause.namedBindings.elements) {
                const imported = (el.propertyName ?? el.name).text;
                importedWireLocals.add(el.name.text);
                if (verifierOnlyCallers.has(path) && imported !== "verifiedEvidenceSha") {
                  offenders.push(
                    `${path}:${lineOf(el)} verifier-only caller imported ${imported} from ${spec}`,
                  );
                }
              }
            }
          }
        } else if (
          ts.isExportDeclaration(node) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          const spec = node.moduleSpecifier.text;
          if (targetsWire(absFile, spec)) {
            offenders.push(`${path}:${lineOf(node)} forbidden re-export from ${spec}`);
          }
        } else if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteralLike(node.moduleReference.expression)
        ) {
          const spec = node.moduleReference.expression.text;
          if (targetsWire(absFile, spec)) {
            offenders.push(`${path}:${lineOf(node)} forbidden require-import of ${spec}`);
          }
        } else if (
          ts.isImportTypeNode(node) &&
          ts.isLiteralTypeNode(node.argument) &&
          ts.isStringLiteral(node.argument.literal)
        ) {
          const spec = node.argument.literal.text;
          if (targetsWire(absFile, spec)) {
            offenders.push(`${path}:${lineOf(node)} forbidden import() type of ${spec}`);
          }
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
          const arg = node.arguments[0];
          if (arg && ts.isStringLiteralLike(arg) && targetsWire(absFile, arg.text)) {
            offenders.push(`${path}:${lineOf(node)} forbidden dynamic import of ${arg.text}`);
          } else if (arg && arg.getText(sf).includes("native-wire")) {
            offenders.push(`${path}:${lineOf(node)} forbidden dynamic import of native-wire`);
          }
        }
        ts.forEachChild(node, inspectImportsAndReexports);
      };
      inspectImportsAndReexports(sf);

      if (importedWireLocals.size > 0) {
        const inspectLocalReexports = (node: ts.Node) => {
          if (
            ts.isExportDeclaration(node) &&
            !node.moduleSpecifier &&
            node.exportClause &&
            ts.isNamedExports(node.exportClause)
          ) {
            for (const el of node.exportClause.elements) {
              const local = (el.propertyName ?? el.name).text;
              if (importedWireLocals.has(local)) {
                offenders.push(
                  `${path}:${lineOf(el)} forbidden local re-export of native-wire binding ${local}`,
                );
              }
            }
          } else if (ts.isExportAssignment(node)) {
            if (referencesLocalDirect(node.expression, importedWireLocals)) {
              offenders.push(
                `${path}:${lineOf(node)} forbidden default re-export of native-wire binding`,
              );
            }
          } else if (
            ts.isVariableStatement(node) &&
            ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
          ) {
            for (const decl of node.declarationList.declarations) {
              if (decl.initializer && referencesLocalDirect(decl.initializer, importedWireLocals)) {
                offenders.push(
                  `${path}:${lineOf(decl)} forbidden exported alias of native-wire binding`,
                );
              }
            }
          }
          ts.forEachChild(node, inspectLocalReexports);
        };
        inspectLocalReexports(sf);
      }
    }

    // Ban deleted cross-module mint names and injectable SdkReceiptReader across production code.
    const isProduction =
      (path.startsWith("apps/") || path.startsWith("packages/")) &&
      !/\.test[.-]|\/tests\//.test(path);
    if (!isGuardSelf) {
      const banned = isProduction
        ? /\b(?:mintTransportEvidence|combineTransportEvidence|mintVerifiedNativeEvidence|combineVerifiedEvidence|SdkReceiptReader|settleLateBridgeTerminal)\b/g
        : /\b(?:mintTransportEvidence|combineTransportEvidence|mintVerifiedNativeEvidence|combineVerifiedEvidence)\b/g;
      for (const m of source.matchAll(banned)) {
        offenders.push(`${path}:${source.slice(0, m.index).split("\n").length} ${m[0]}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
