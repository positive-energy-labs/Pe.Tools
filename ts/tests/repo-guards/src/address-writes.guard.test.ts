import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const ROOT = resolve(import.meta.dirname, "../../..");

const repo = join(ROOT, "..");
const adapters = new Set([
  "ts/packages/web-kernel/src/shell/browser-address.ts",
  "ts/apps/web/src/route/address-transport.ts",
  "ts/apps/web/src/route/address-link.tsx",
]);
const directRouterImports = new Set(["Link", "useNavigate", "useLinkProps", "createLink"]);
const rawProperties = new Set(["navigate", "useNavigate", "commitLocation"]);
const routerPackage = (name: string) =>
  /^@tanstack\/(?:react-router|router-core|history)(?:\/|$)/.test(name);

test("web address writes go through the visit-aware adapter", () => {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "ts/apps/web/src",
      "ts/packages/web-kernel/src",
      "ts/packages/kit/src",
      ":(glob)ts/products/*/web/src/**",
    ],
    {
      cwd: repo,
      encoding: "utf8",
    },
  ).split("\0");
  const violations: string[] = [];
  for (const file of new Set(files)) {
    if (
      !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) ||
      /\.(?:test|test-support|test\.fixture)\./.test(file) ||
      adapters.has(file) ||
      !existsSync(join(repo, file))
    )
      continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(join(repo, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const routers = new Set(["router"]);
    const routerFactories = new Set(["useRouter", "createRouter"]);
    const property = (node: ts.Node): string | undefined =>
      ts.isPropertyAccessExpression(node)
        ? node.name.text
        : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)
          ? node.argumentExpression.text
          : undefined;
    const report = (node: ts.Node, why: string) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.push(`${file}:${line + 1} ${why}`);
    };
    function imports(node: ts.Node) {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        routerPackage(node.moduleSpecifier.text)
      ) {
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings))
          report(node, "Use named router imports and the app's address adapter");
        if (bindings && ts.isNamedImports(bindings))
          for (const specifier of bindings.elements) {
            const name = (specifier.propertyName ?? specifier.name).text;
            if (directRouterImports.has(name)) report(specifier, `Use the app's ${name} adapter`);
            if (routerFactories.has(name)) routerFactories.add(specifier.name.text);
          }
      }
      ts.forEachChild(node, imports);
    }
    imports(source);
    const isRouter = (expr: ts.Expression): boolean =>
      ts.isIdentifier(expr)
        ? routers.has(expr.text)
        : ts.isCallExpression(expr) &&
          ts.isIdentifier(expr.expression) &&
          routerFactories.has(expr.expression.text);
    function collect(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.initializer && isRouter(node.initializer)) {
        if (ts.isIdentifier(node.name)) routers.add(node.name.text);
        if (ts.isObjectBindingPattern(node.name))
          for (const binding of node.name.elements) {
            const name = binding.propertyName ?? binding.name;
            if (
              ts.isIdentifier(name) &&
              ["history", "navigate", "commitLocation"].includes(name.text)
            )
              report(binding, "Use the app's address adapter");
          }
      }
      ts.forEachChild(node, collect);
    }
    collect(source);
    function inspect(node: ts.Node) {
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const name = property(node);
        const receiver = node.expression;
        if (name && (rawProperties.has(name) || (name === "history" && isRouter(receiver))))
          report(node, `Direct ${name} bypasses the address adapter`);
      }
      const loaded =
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))
          ? node.arguments[0]
          : ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
            ? node.moduleReference.expression
            : undefined;
      if (loaded && ts.isStringLiteralLike(loaded) && routerPackage(loaded.text))
        report(node, "Use named router imports and the app's address adapter");
      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        routerPackage(node.moduleSpecifier.text)
      )
        report(node, "A router re-export would bypass the address adapter");
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  expect(violations).toEqual([]);
});
