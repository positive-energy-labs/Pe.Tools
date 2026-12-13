import { linkedCatalog, peRoutes } from "@pe/product-catalog/catalog";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

// Frozen exceptions. Each row authorizes only the named effect at its owner, and can be deleted.
const exceptions = [
  ["app.ts:406", "maybeSetBrowserCookie", ["app.ts middleware"], "Own-origin navigation cookie"],
  [
    "pages-route.ts:802",
    "mintPageLoad",
    ["pages-route.ts /pages/*"],
    "Serve one document's credential",
  ],
  [
    "pages-route.ts:903",
    "mintPageDoor",
    ["pages-route.ts /pages/*"],
    "Scope one Page lookup crossing",
  ],
  [
    "pages-route.ts:827",
    "sse",
    ["pages-route.ts /pages/*"],
    "Attach and release event-stream watchers",
  ],
  ["app.ts:539", "upgrade", ["app.ts /pe/bridge"], "Upgrade the bridge transport"],
  [
    "shell-state.ts:205",
    "issuePlaceTicket",
    ["pe-routes.ts /pe/places"],
    "Place replay ticket via /pe/places and Page state?opening=1",
  ],
  [
    "update-route.ts:155",
    "reader.refresh",
    ["update-route.ts /host/update"],
    "Recover update receipts on recheck or the first plan read",
  ],
  [
    "content-catalog.ts:309",
    "publishPeaSkills",
    ["pe-routes.ts /pe/capabilities", "pe-routes.ts /pe/contributions", "pages-route.ts /pages/*"],
    "Cold catalog refresh for capabilities, contributions and Page find",
  ],
] as const;
const coldCatalogRoutes = new Set(["/pe/capabilities", "/pe/contributions", "/pages/:slug/find"]);
const exceptionalCalls = new Set([
  "maybeSetBrowserCookie",
  "mintPageLoad",
  "mintPageDoor",
  "sse",
  "upgrade",
  "issuePlaceTicket",
  "reader.refresh",
  "publishPeaSkills",
]);

// Method wildcards and path wildcards are both reachable by GET/HEAD. Include the declaration
// and actual mount sites so adding a second handler for a known pattern requires classification.
const wildcards = new Set([
  "command-registry.ts * /pages/* File",
  "pages-route.ts * /pages/* File",
  "command-registry.ts * /family/readings Reading",
  "call-route.ts * /family/readings Reading",
  "command-registry.ts * /demo/instances/* Act",
  "demo-owner.ts * /demo/instances/* Act", // Fixture description, with POST/DELETE handled separately.
  "command-registry.ts * /pe/mcp Command",
  "mcp-route.ts * /pe/mcp Command", // Refuses GET/HEAD before MCP admission.
  "command-registry.ts GET /* Reading",
  "command-registry.ts * /* Reading",
  "command-registry.ts * /* File",
  "app.ts GET /* Reading",
  "app.ts * / Delegate",
  "app.ts * /* Delegate",
  "static-spa.ts GET /* Reading",
  "static-spa.ts * /* File",
  "command-registry.ts GET /schemas/settings/* Reading",
  "command-registry.ts * /schemas/settings/* Reading",
  "app.ts GET /schemas/settings/* Reading",
  "app.ts * /schemas/settings/* Reading", // No-Revit fallback is a 404.
  "command-registry.ts * /host/install Reading",
  "app.ts * /host/install Reading", // No-Revit fallback is a 404.
  "command-registry.ts GET /captures/* File",
  "captures-route.ts GET /captures/* File",
  "command-registry.ts GET /pe/pod-icons/* File",
  "pe-routes.ts GET /pe/pod-icons/* File",
]);
const readOnlyFiles = new Set([
  "/captures/*",
  "/captures/:asset",
  "/pe/pod-icons/*",
  "/pe/revit-command-icons/:asset",
  "/pages/*",
  "/*",
]);
const namedPaths: Record<string, string> = {
  FEED_PATH: "/feed",
  PE_MCP_PATH: "/pe/mcp",
  "hostProcessIdentity.healthPath": "/host/status",
};
// These expressions get their methods from the linked catalog or delegate to the mount above.
const catalogMounts = new Set([
  'call-route.ts requireHostMount(r.method, r.path, "Reading")',
  "command-registry.ts requirePeMount(method, path, expected)",
  "pages-route.ts requirePeMount(route.method, route.path)",
  "pe-routes.ts requirePeMount(route.method, route.path)",
]);
const writeFunctions =
  /^(?:applyHome(?:Edits|Then)?|undoHome|publishWork|writeRouteState|writeHomesConfig|saveApertureGateway|writeSettingTier|writeMember(?:Once)?|saveMember|writeRun|dispatchCommand|resolveCommand|executeCommand|admitCommand|mintWriter)$/;
const writeMethods =
  /(?:^|\.)(?:(?:journal|actionJournal)\.(?:execute|admit)|(?:commands|commandRegistry|commandRuntime|registry)\.(?:resolve|dispatch|execute|admit)|(?:homes|homesService)\.apply|(?:work|workspace|routeState)\.(?:write|publish|start|step|apply)|shell\.answer|state\.(?:append|writeText)|publisher\.publish|(?:settings|podMembers|instances)\.(?:write|save|apply|set|patch|delete|remove|create|update)|lifecycle\.setEnabled|views\.(?:register|retire))$/i;
const beforeDispatch = /(?:^|\.)(?:fleet|revitFleet)\.dispatch$/i;
type Route = { method: string; path: string; kind: string };
const { entries } = linkedCatalog();
const catalogEntry = new Map<string, Route>(
  Object.entries(peRoutes).map(([id, route]) => [
    id,
    {
      method: route.method,
      path: route.path,
      kind: entries.get(`route:${id}`)?.effect ?? "unlinked",
    },
  ]),
);
const canRead = (method: string) => method === "GET" || method === "HEAD" || method === "*";
const name = (node: ts.Node | undefined) =>
  node && (ts.isStringLiteralLike(node) || ts.isIdentifier(node)) ? node.text : undefined;
const property = (object: ts.ObjectLiteralExpression, key: string) =>
  object.properties.find(
    (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && name(p.name) === key,
  )?.initializer;
const literal = (node: ts.Node | undefined) =>
  node && ts.isStringLiteralLike(node) ? node.text : undefined;

function requestTest(node: ts.Expression, method: "GET" | "HEAD"): boolean | undefined {
  if (ts.isParenthesizedExpression(node)) return requestTest(node.expression, method);
  if (!ts.isBinaryExpression(node)) return undefined;
  const left = requestTest(node.left, method);
  const right = requestTest(node.right, method);
  switch (node.operatorToken.kind) {
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return left === false || right === false
        ? false
        : left === true && right === true
          ? true
          : undefined;
    case ts.SyntaxKind.BarBarToken:
      return left === true || right === true
        ? true
        : left === false && right === false
          ? false
          : undefined;
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsEqualsToken: {
      if (
        !ts.isPropertyAccessExpression(node.left) ||
        node.left.name.text !== "method" ||
        !["req", "request"].includes(name(node.left.expression) ?? "")
      )
        return undefined;
      const compared = literal(node.right);
      if (!compared) return undefined;
      return node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        ? method === compared
        : method !== compared;
    }
  }
}

function returns(statement: ts.Statement): boolean {
  return (
    ts.isReturnStatement(statement) ||
    ts.isThrowStatement(statement) ||
    (ts.isBlock(statement) && statement.statements.some(returns))
  );
}

/** Source-level tripwire for the mounted handlers and same-file helpers, including method branches. */
export function getRouteViolations(sources: Readonly<Record<string, string>>): string[] {
  const options = { noResolve: true, noLib: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (file, version) =>
    Object.hasOwn(sources, file)
      ? ts.createSourceFile(file, sources[file]!, version, true)
      : undefined;
  const program = ts.createProgram(Object.keys(sources), options, host);
  const checker = program.getTypeChecker();
  const violations = new Set<string>();
  for (const file of Object.keys(sources)) {
    const source = program.getSourceFile(file)!;
    const seenWildcards = new Set<string>();
    const mark = (node: ts.Node, reason: string) =>
      violations.add(
        `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${reason}`,
      );
    const declaration = (id: ts.Node) =>
      checker
        .getSymbolAtLocation(id)
        ?.declarations?.find((decl) => decl.getSourceFile() === source);
    const initializer = (id: ts.Node) => {
      const decl = declaration(id);
      return decl && ts.isVariableDeclaration(decl) ? decl.initializer : undefined;
    };
    const checkEffect = (node: ts.Node, method: string, path: string, operation: string) => {
      if (
        exceptionalCalls.has(operation) &&
        !exceptions.some(
          ([, allowed, sites]) =>
            operation === allowed && sites.some((site) => site === `${file} ${path}`),
        )
      )
        mark(node, `${method} ${path} has an unapproved effect: ${operation}`);
    };
    const inspect = (root: ts.Node, path: string, method: "GET" | "HEAD") => {
      const visited = new Set<ts.Node>();
      const checkMember = (node: ts.Node, receiver: ts.Expression, member: string) => {
        const access = `${receiver.getText(source).replace(/\s+/g, "")}.${member}`;
        const arg =
          ts.isCallExpression(node.parent) && node.parent.expression === node
            ? node.parent.arguments[0]
            : undefined;
        const key =
          arg && ts.isObjectLiteralExpression(arg) ? literal(property(arg, "key")) : undefined;
        const safeDispatch =
          key && ["Read", "TransactRead"].includes(entries.get(`op:${key}`)?.effect ?? "");
        if (
          writeMethods.test(access) ||
          writeFunctions.test(member) ||
          (beforeDispatch.test(access) && !safeDispatch)
        )
          mark(node, `${method} ${path} references ${access}`);
        checkEffect(node, method, path, exceptionalCalls.has(access) ? access : member);
      };
      const visit = (node: ts.Node): void => {
        if (visited.has(node)) return;
        visited.add(node);
        if (ts.isFunctionDeclaration(node)) {
          if (node.body) visit(node.body);
          return;
        }
        if (ts.isBlock(node)) {
          for (const statement of node.statements) {
            if (ts.isFunctionDeclaration(statement)) continue;
            visit(statement);
            if (returns(statement)) break;
            if (ts.isIfStatement(statement)) {
              const selected = requestTest(statement.expression, method);
              const branch =
                selected === true
                  ? statement.thenStatement
                  : selected === false
                    ? statement.elseStatement
                    : undefined;
              if (branch && returns(branch)) break;
            }
          }
          return;
        }
        if (ts.isIfStatement(node)) {
          visit(node.expression);
          const selected = requestTest(node.expression, method);
          if (selected !== false) visit(node.thenStatement);
          if (selected !== true && node.elseStatement) visit(node.elseStatement);
          return;
        }
        if (ts.isVariableDeclaration(node)) {
          if (node.initializer && !ts.isFunctionLike(node.initializer)) visit(node.initializer);
          return;
        }
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
          const member = ts.isPropertyAccessExpression(node)
            ? node.name.text
            : literal(node.argumentExpression);
          if (member) checkMember(node, node.expression, member);
          // Follow executable receivers, but avoid walking every property on a service object.
          if (!ts.isIdentifier(node.expression)) visit(node.expression);
          if (ts.isElementAccessExpression(node)) visit(node.argumentExpression);
          return;
        }
        if (ts.isIdentifier(node)) {
          if (writeFunctions.test(node.text))
            mark(node, `${method} ${path} references ${node.text}`);
          checkEffect(node, method, path, node.text);
          const decl = declaration(node);
          if (decl && ts.isFunctionDeclaration(decl)) visit(decl);
          if (decl && ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
            const variable = decl.parent.parent;
            const member = !decl.dotDotDotToken && name(decl.propertyName ?? decl.name);
            if (member && ts.isVariableDeclaration(variable) && variable.initializer)
              checkMember(node, variable.initializer, member);
          }
          const value = initializer(node);
          if (value) visit(value);
          return;
        }
        ts.forEachChild(node, visit);
      };
      visit(root);
    };
    const check = (node: ts.Node, { method, path, kind }: Route) => {
      if (!canRead(method)) return;
      const signature = `${file} ${method} ${path} ${kind}`;
      if (method === "*" || path.includes("*")) {
        if (!wildcards.has(signature) || seenWildcards.has(signature))
          mark(node, `unclassified wildcard ${method} ${path} (${kind})`);
        seenWildcards.add(signature);
      }
      if (kind === "Read" || kind === "Reading" || (kind === "File" && readOnlyFiles.has(path)))
        return;
      if (
        kind === "SessionWrite" &&
        exceptions.some(([, operation]) => operation === "publishPeaSkills") &&
        coldCatalogRoutes.has(path)
      )
        return;
      if (method === "*" && wildcards.has(signature)) return;
      mark(node, `${method} ${path} declares ${kind}; expected Read or Reading`);
    };
    const scan = (node: ts.Node, route: Route) => {
      if (canRead(route.method))
        inspect(node, route.path, route.method === "HEAD" ? "HEAD" : "GET");
      if (route.method === "*" || route.method === "GET") inspect(node, route.path, "HEAD");
    };
    const mount = (node: ts.Node | undefined, report = false) => {
      if (
        !node ||
        !ts.isCallExpression(node) ||
        !ts.isIdentifier(node.expression) ||
        !["requireHostMount", "requirePeMount"].includes(node.expression.text)
      )
        return;
      const [m, p, k] = node.arguments;
      const method = literal(m);
      if (!method) {
        if (report && !catalogMounts.has(`${file} ${node.getText(source)}`))
          mark(node, `unclassified mount method ${m?.getText(source)}`);
        return;
      }
      if (!canRead(method)) return;
      const path = literal(p) ?? (p && namedPaths[p.getText(source)]);
      const kind = literal(k) ?? "undeclared";
      if (path) return [{ method, path, kind }];
      if (file === "pe-routes.ts" && p?.getText(source) === "path") {
        const declaration = checker.getSymbolAtLocation(p)?.declarations?.[0];
        const loop = declaration?.parent.parent;
        if (!loop) return;
        if (
          ts.isForOfStatement(loop) &&
          ts.isAsExpression(loop.expression) &&
          ts.isArrayLiteralExpression(loop.expression.expression)
        )
          return loop.expression.expression.elements.flatMap((element) => {
            const fixed = literal(element);
            return fixed ? [{ method, path: fixed, kind }] : [];
          });
      }
      if (report) mark(node, `unclassified read mount path ${p?.getText(source)}`);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const [first, second, third] = node.arguments;
        for (const route of mount(node, true) ?? []) check(node, route);
        const callee = node.expression.getText(source);
        if (/^(?:HttpRouter|router)\.(?:add|route)$/.test(callee)) {
          if (
            first &&
            ts.isSpreadElement(first) &&
            ts.isPropertyAccessExpression(first.expression)
          ) {
            for (const route of mount(first.expression.expression) ?? [])
              if (second) scan(second, route);
          } else if (
            first &&
            ts.isPropertyAccessExpression(first) &&
            first.name.text === "method"
          ) {
            const declaration = initializer(first.expression);
            for (const route of mount(declaration) ?? []) if (third) scan(third, route);
            if (
              file === "call-route.ts" &&
              declaration?.getText(source) === 'requireHostMount(r.method, r.path, "Reading")' &&
              third
            )
              scan(third, { method: "*", path: "product readings", kind: "Reading" });
          } else {
            const method = literal(first);
            const path = literal(second);
            if (method && path && third) {
              const kind =
                file === "app.ts" && third.getText(source) === "httpApp"
                  ? "Delegate"
                  : file === "static-spa.ts" && third.getText(source) === "serveWeb"
                    ? "Reading"
                    : "undeclared";
              const route = { method, path, kind };
              check(node, route);
              scan(third, route);
            }
          }
        }
        if (file === "call-route.ts" && callee === "route" && third) {
          const route = catalogEntry.get(literal(first) ?? "");
          if (route) {
            const declared = { ...route, kind: literal(second) ?? "undeclared" };
            check(node, declared);
            scan(third, declared);
          }
        }
      }
      if (file === "command-registry.ts" && ts.isObjectLiteralExpression(node)) {
        const method = literal(property(node, "method"));
        const pathNode = property(node, "path");
        const path = literal(pathNode) ?? (pathNode && namedPaths[pathNode.getText(source)]);
        const kind = literal(property(node, "kind"));
        if (method && path && kind) check(node, { method, path, kind });
      }
      if (file === "pe-routes.ts" && ts.isPropertyAssignment(node)) {
        const route = catalogEntry.get(name(node.name) ?? "");
        if (route) scan(node.initializer, route);
      }
      // These shared dispatchers use the declared GET projection. Native-view registration and
      // plug-in activation additionally require a JSON request body, which Web Request forbids on HEAD.
      if (
        (file === "pages-route.ts" &&
          ts.isVariableDeclaration(node) &&
          name(node.name) === "nativeHandler" &&
          node.initializer) ||
        (file === "plugins-handler.ts" &&
          ts.isFunctionDeclaration(node) &&
          name(node.name) === "createPluginsHandler")
      ) {
        inspect(ts.isVariableDeclaration(node) ? node.initializer! : node, "catalog GET", "GET");
      }
      if (
        file === "app.ts" &&
        ts.isVariableDeclaration(node) &&
        name(node.name) === "coreRequestIdentityMiddleware" &&
        node.initializer
      )
        inspect(node.initializer, "middleware", "GET");
      if (ts.isMethodDeclaration(node) && name(node.name) === "fetch") {
        const path =
          file === "mcp-route.ts"
            ? "/pe/mcp"
            : file === "demo-owner.ts"
              ? "/demo/instances/*"
              : undefined;
        if (path) scan(node, { method: "*", path, kind: "Reading" });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const [id, route] of catalogEntry) {
    if (!canRead(route.method)) continue;
    if (route.method === "*" || route.path.includes("*"))
      violations.add(`unclassified catalog wildcard ${id}: ${route.method} ${route.path}`);
    if (
      route.kind !== "Read" &&
      !(
        route.kind === "SessionWrite" &&
        exceptions.some(([, operation]) => operation === "publishPeaSkills") &&
        coldCatalogRoutes.has(route.path)
      )
    )
      violations.add(`catalog ${id}: ${route.method} ${route.path} declares ${route.kind}`);
  }
  return [...violations].sort();
}

test("No GET/HEAD route can dispatch an application command or change durable user/project state", () => {
  const host = resolve(import.meta.dirname, "../../../apps/host/src");
  const sources = Object.fromEntries(
    readdirSync(host, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => [file.replaceAll("\\", "/"), readFileSync(resolve(host, file), "utf8")]),
  );
  expect(exceptions.length).toBeLessThanOrEqual(8);
  expect(getRouteViolations(sources)).toEqual([]);
});

test.each([
  [
    'const read = () => journal.execute(command); HttpRouter.add(...requireHostMount("GET", "/probe", "Reading").address, read);',
    "GET /probe references journal.execute",
  ],
  [
    'const read = () => { const { execute } = journal; return execute(command); }; HttpRouter.add(...requireHostMount("GET", "/probe", "Reading").address, read);',
    "GET /probe references journal.execute",
  ],
  [
    'const { execute: run } = journal; const read = () => run(command); HttpRouter.add(...requireHostMount("HEAD", "/probe", "Reading").address, read);',
    "HEAD /probe references journal.execute",
  ],
  [
    'const run = journal.execute; const read = () => run(command); HttpRouter.add(...requireHostMount("GET", "/probe", "Reading").address, read);',
    "GET /probe references journal.execute",
  ],
  [
    'HttpRouter.add(...requireHostMount("*", "/probe/*", "Reading").address, read);',
    "unclassified wildcard * /probe/*",
  ],
  [
    'HttpRouter.add(...requireHostMount("GET", "/probe", "Act").address, read);',
    "GET /probe declares Act",
  ],
])("rejects a planted route violation %#", (source, violation) => {
  expect(getRouteViolations({ "planted.ts": source })).toEqual(
    expect.arrayContaining([expect.stringContaining(violation)]),
  );
});
