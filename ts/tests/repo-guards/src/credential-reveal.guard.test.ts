import { relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const root = resolve(import.meta.dirname, "../../..");
const allow = new Set([
  "apps/host/src/cloud-version.ts",
  "apps/host/src/host-lifecycle.ts",
  "apps/host/src/local/credentials.ts",
  "apps/host/src/mcp-route.ts",
  "apps/host/src/page-identity.ts",
  "apps/host/src/pages-route.ts",
  "apps/host/src/receipt-export.ts",
  "apps/host/src/service-credentials.ts",
  "packages/host-contracts/src/node/shared-keys.ts",
  "packages/host-contracts/src/node/service-credentials.ts",
  "packages/product-catalog/src/node/host-config.ts",
  "packages/mcps/src/shared/read-document.ts",
  "packages/mcps/src/stdio.ts",
  "packages/runtime/src/invocation-context.ts",
]);

function violation(path: string, source: string) {
  if (allow.has(path) || !source.includes("credential-read")) return false;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const credentialModule = (node: ts.Node | undefined) =>
    node && ts.isStringLiteralLike(node) && /credential-read(?:\.ts|\.js)?$/.test(node.text);
  const dynamicAccess = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      Boolean(credentialModule(node.arguments[0]))) ||
    Boolean(ts.forEachChild(node, (child) => dynamicAccess(child) || undefined));
  return (
    dynamicAccess(file) ||
    file.statements.some((node) => {
      if (
        (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) ||
        !credentialModule(node.moduleSpecifier)
      )
        return false;
      if (ts.isExportDeclaration(node))
        return (
          !node.exportClause ||
          !ts.isNamedExports(node.exportClause) ||
          node.exportClause.elements.some(
            (field) => (field.propertyName ?? field.name).text === "reveal",
          )
        );
      const names = node.importClause?.namedBindings;
      return (
        names &&
        (!ts.isNamedImports(names) ||
          names.elements.some((field) => (field.propertyName ?? field.name).text === "reveal"))
      );
    })
  );
}

test("only credential sink modules can import or re-export reveal", () => {
  const files = ts.sys.readDirectory(
    root,
    [".ts", ".tsx"],
    ["**/node_modules", "**/dist"],
    ["apps/*/src/**/*", "packages/*/src/**/*", "products/*/*/src/**/*"],
  );
  const bad = files
    .map(
      (file) => [relative(root, file).replaceAll("\\", "/"), ts.sys.readFile(file) ?? ""] as const,
    )
    .filter(([file, source]) => violation(file, source))
    .map(([file]) => file);
  expect(bad).toEqual([]);
});

test("detects a planted reveal call with an aliased import", () => {
  expect(
    violation(
      "apps/host/src/bystander.ts",
      `
    import { reveal as extract } from "@pe/host-contracts/credential-read";
    extract(secret);
  `,
    ),
  ).toBe(true);
});

test("does not allow retrieving the entire module from an unlisted sink", () => {
  expect(
    violation(
      "apps/host/src/bystander.ts",
      `
    const { reveal } = await import("@pe/host-contracts/credential-read");
    reveal(secret);
  `,
    ),
  ).toBe(true);
});
