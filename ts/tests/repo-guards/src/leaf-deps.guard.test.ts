import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const repo = resolve(import.meta.dirname, "../../../..");
/** The one place a leaf object is assembled; everywhere else goes through `leaf()`. */
const DOOR = "ts/packages/host-internal/src/reads/door.ts";
const leafModule = (specifier: string) =>
  /(?:^@pe\/host-internal\/(?:read-graph|reads\/(?:door|evaluator))$)|(?:\/(?:door|evaluator)\.ts$)/.test(
    specifier,
  );

/**
 * Seam 2: every read leaf declares `dep(args)` or `"immutable"`, so a stateless read can name the
 * facts that move it. `leaf()` refuses a missing dep at runtime and its type requires one; this
 * guard refuses the two ways around both: a `leaf(...)` call without its dep argument (an untyped
 * or `any` caller) and a leaf object assembled by hand (`leaf: true`) outside the door.
 */
function leafViolations(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  // The local names the door's `leaf` goes by here: `leaf`, an alias, or `<namespace>.leaf`.
  const names = new Set<string>(file === DOOR ? ["leaf"] : []);
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !leafModule(statement.moduleSpecifier.text)
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        if ((element.propertyName ?? element.name).text === "leaf") names.add(element.name.text);
  }
  const isLeaf = (callee: ts.Expression) =>
    ts.isIdentifier(callee)
      ? names.has(callee.text)
      : ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "leaf" &&
        ts.isIdentifier(callee.expression) &&
        namespaces.has(callee.expression.text);
  const violations: string[] = [];
  const at = (node: ts.Node) =>
    `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && isLeaf(node.expression) && node.arguments.length < 4)
      violations.push(`${at(node)} leaf() declares neither dep(args) nor "immutable"`);
    if (
      file !== DOOR &&
      ts.isObjectLiteralExpression(node) &&
      node.properties.some(
        (property) =>
          ts.isPropertyAssignment(property) &&
          property.name.getText(source) === "leaf" &&
          property.initializer.kind === ts.SyntaxKind.TrueKeyword,
      )
    )
      violations.push(`${at(node)} builds a leaf by hand; use leaf() so it declares its dep`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

test("the guard refuses a leaf with no dep and a leaf built by hand", () => {
  const importing = `import { leaf } from "@pe/host-internal/read-graph";\n`;
  expect(leafViolations("a.ts", `${importing}leaf("x", a, b);`)).toHaveLength(1);
  expect(leafViolations("a.ts", `${importing}leaf("x", a, b, "immutable");`)).toEqual([]);
  expect(
    leafViolations("a.ts", `${importing}leaf("x", a, b, (args) => dep(args), false);`),
  ).toEqual([]);
  expect(leafViolations("a.ts", `const made = { name: "x", leaf: true };`)).toHaveLength(1);
  // Another module's `leaf` (a catalog test helper) is not the read door's.
  expect(leafViolations("a.ts", `const leaf = (k) => k;\nleaf("walk");`)).toEqual([]);
  // Mutant (P10c): an aliased or namespace import of the door's `leaf` escapes the guard.
  expect(
    leafViolations(
      "a.ts",
      `import { leaf as input } from "@pe/host-internal/read-graph";\ninput("x", a, b);`,
    ),
  ).toHaveLength(1);
  expect(
    leafViolations(
      "a.ts",
      `import * as graph from "../reads/evaluator.ts";\ngraph.leaf("x", a, b);`,
    ),
  ).toHaveLength(1);
  expect(
    leafViolations(
      "a.ts",
      `import * as graph from "../reads/evaluator.ts";\ngraph.leaf("x", a, b, "immutable");`,
    ),
  ).toEqual([]);
});

test("every host read leaf declares dep(args) or immutable", () => {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "ts/apps/host/src",
      "ts/packages/host-internal/src",
      ":(glob)ts/products/*/host/src/**",
    ],
    { cwd: repo, encoding: "utf8" },
  ).split("\0");
  const scanned = files.filter(
    (file) =>
      /\.(?:[cm]?ts|tsx)$/.test(file) && !/\.test\./.test(file) && existsSync(join(repo, file)),
  );
  expect(scanned).toContain(DOOR);
  expect(
    scanned.flatMap((file) => leafViolations(file, readFileSync(join(repo, file), "utf8"))),
  ).toEqual([]);
});
