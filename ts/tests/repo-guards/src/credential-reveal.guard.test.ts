import { relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const root = resolve(import.meta.dirname, "../../..");
const allow = new Set([
  "apps/host/src/aps-auth.ts",
  "apps/host/src/chat-browser-launch.ts",
  "apps/host/src/chat-browser-proxy.ts",
  "apps/host/src/cloud-version.ts",
  "apps/host/src/control.ts",
  "apps/host/src/device-routes.ts",
  "apps/host/src/engine/agent-settings.ts",
  "apps/host/src/engine/inference-secrets.ts",
  "apps/host/src/engine/production.ts",
  "apps/host/src/engine/rpc.ts",
  "apps/host/src/engine/run-binding.ts",
  "apps/host/src/host-lifecycle.ts",
  "apps/host/src/mcp-route.ts",
  "apps/host/src/pages-route.ts",
  "apps/host/src/receipt-export.ts",
  "apps/host/src/remote-device.ts",
  "apps/host/src/request-identity.ts",
  "packages/host-contracts/src/shared-keys.ts",
  "packages/host-contracts/src/vendor/pe-service-host.ts",
  "packages/mcps/src/shared/read-document.ts",
]);

function violation(path: string, source: string) {
  if (allow.has(path) || !source.includes("credential-read")) return false;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  return file.statements.some((node) => {
    if (
      (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) ||
      !node.moduleSpecifier ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      !/credential-read(?:\.ts)?$/.test(node.moduleSpecifier.text)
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
  });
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
