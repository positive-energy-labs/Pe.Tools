import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const repo = resolve(import.meta.dirname, "../../../..");
/** The one owner of stored Work rows, and the DDL that declares them. */
const owners = new Set([
  "ts/packages/host-core/src/journal/work-rows.ts",
  "ts/packages/host-core/src/history/schema.ts",
  "ts/packages/host-internal/src/sqlite/schema-work.ts",
  "ts/packages/host-internal/src/sqlite/pe-db.schema.ts",
]);
const tables = new Set(["subject", "workEdit", "historySubject"]);
const rawTable = /\b(?:from|into|update|join|table)\s+["`]?(?:subject|work_edit)\b/i;
const testSetup = (file: string) => /\.test\.[cm]?tsx?$/.test(file) || /(?:^|\/)tests\//.test(file);

/**
 * Work has one owner: `journal/work-rows.ts` reads and writes the `subject` and `work_edit` rows.
 * Everything else goes through WorkRead/WorkWrite. Production code that imports either table, reaches
 * it through a schema namespace (`peDbSchema.subject`), or names it in raw SQL is a second owner.
 * Test setup may seed rows directly. Mutant: import `workEdit` into `checkpoint-history.ts`.
 */
test("only work-rows touches the stored Work rows", () => {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "ts"],
    {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  )
    .split("\0")
    .filter(
      (file) =>
        /\.[cm]?tsx?$/.test(file) &&
        !file.includes("/node_modules/") &&
        !owners.has(file) &&
        !testSetup(file) &&
        existsSync(join(repo, file)),
    );
  expect(files.length).toBeGreaterThan(100);
  const violations: string[] = [];
  for (const file of new Set(files)) {
    const text = readFileSync(join(repo, file), "utf8");
    if (!/subject|workEdit|work_edit/.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const schemaNamespaces = new Set(["peDbSchema"]);
    const report = (node: ts.Node, why: string) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.push(`${file}:${line + 1} ${why}`);
    };
    const visit = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        /schema|sqlite/.test(node.moduleSpecifier.text)
      ) {
        const bindings = ts.isImportDeclaration(node)
          ? node.importClause?.namedBindings
          : node.exportClause;
        if (bindings && ts.isNamespaceImport(bindings)) schemaNamespaces.add(bindings.name.text);
        if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)))
          for (const specifier of bindings.elements)
            if (tables.has((specifier.propertyName ?? specifier.name).text))
              report(
                specifier,
                `imports the Work table ${(specifier.propertyName ?? specifier.name).text}`,
              );
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        tables.has(node.name.text) &&
        ts.isIdentifier(node.expression) &&
        schemaNamespaces.has(node.expression.text)
      )
        report(node, `reaches the Work table ${node.getText(source)}`);
      if (
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        rawTable.test(node.text)
      )
        report(node, "names a Work table in raw SQL");
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(violations).toEqual([]);
});
