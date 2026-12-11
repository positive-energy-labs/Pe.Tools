import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

// A Pod bundles only what it imports; the evaluator drags effect in through the host-contracts/agent
// barrel, so the Pod's read door has its own effect-free module (the subject-ref door's rule).
test("the Pod read door imports only zod and effect-free subpaths", () => {
  const door = new URL(import.meta.resolve("@pe/host-internal/read-graph"));
  const source = ts.createSourceFile("door.ts", readFileSync(door, "utf8"), ts.ScriptTarget.Latest);
  const imports = source.statements.flatMap((statement) => {
    if (
      ts.isImportDeclaration(statement) &&
      !statement.importClause?.isTypeOnly &&
      ts.isStringLiteral(statement.moduleSpecifier)
    )
      return [statement.moduleSpecifier.text];
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    )
      return [statement.moduleSpecifier.text];
    return [];
  });
  expect(imports).toEqual([
    "zod",
    "@pe/host-contracts/agent/target",
    "@pe/host-contracts/agent/tiered-setting", // Imports only zod, already admitted by this door.
    "@pe/host-contracts/agent/feed", // Zod and the document key only: the dep constructors.
    "@pe/host-contracts/agent/native-output-read",
    "../native-declaration.ts",
  ]);
  expect(door.href).toBe(
    new URL("../../../packages/host-internal/src/reads/door.ts", import.meta.url).href,
  );
});
