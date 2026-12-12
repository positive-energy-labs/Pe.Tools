import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const repo = resolve(import.meta.dirname, "../../../..");

/**
 * THE TEST-DOUBLES RATCHET. Tests prove behavior through real Layer-swapped harnesses, real
 * `:memory:` SQLite, and real drives, never by replacing the thing they claim to prove. A module
 * mock, spy, stub, or fake function (`vi.mock`, `vi.fn`, `vi.spyOn`, `vi.stubEnv`, ...), a DOM
 * test environment, or a snapshot assertion is refused in every test file except the ones that
 * already carried doubles when this ratchet landed. The list only shrinks: rewriting one onto a
 * real harness removes it here, and the guard fails if a listed file goes clean and stays listed.
 */
const FROZEN = new Set([
  "ts/apps/host/tests/boundary.test.ts",
  "ts/apps/host/tests/host-binding.test.ts",
  "ts/apps/host/tests/runtime-owner-agreement.test.ts",
  "ts/apps/host/tests/websocket-lifetime.test.ts",
  "ts/apps/pea/tests/browser-worker.test.ts",
  "ts/apps/pea/tests/browser.test.ts",
  "ts/packages/browser/tests/cli.test.ts",
  "ts/packages/browser/tests/launch-fallback.test.ts",
  "ts/packages/browser/tests/native-guardian.test.ts",
  "ts/packages/browser/tests/revit-session.test.ts",
  "ts/packages/browser/tests/worker.test.ts",
  "ts/products/ducts/domain/src/calc/joins.test.ts",
]);

const DOUBLE = /^(mock|doMock|unmock|spyOn|fn|stubGlobal|stubEnv|mocked|hoisted|importMock)$/;
const SNAPSHOT = /^(toMatchSnapshot|toMatchInlineSnapshot|toMatchFileSnapshot)$/;
const DOM = /^(jsdom|happy-dom|@testing-library\/)/;
// Spelled in pieces: vitest scans every test file's text for the per-file environment pragma.
const PRAGMA = new RegExp("@" + "vitest-environment\\s+(jsdom|happy-dom)");

const tracked = (...patterns: string[]) =>
  // Untracked files count too: a writer runs guards before committing the test it just wrote.
  execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...patterns],
    {
      cwd: repo,
      encoding: "utf8",
    },
  )
    .split("\n")
    .filter(Boolean);

const isTest = (file: string) =>
  /(^|\/)(tests?|__tests__|e2e)\//.test(file) || /\.(test|spec)\.(ts|tsx|mts)$/.test(file);

function doubles(file: string): string[] {
  const text = readFileSync(resolve(repo, file), "utf8");
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const target = node.expression.expression;
      const name = node.expression.name.text;
      if (
        ts.isIdentifier(target) &&
        (target.text === "vi" || target.text === "jest") &&
        DOUBLE.test(name)
      )
        found.push(`${target.text}.${name}`);
      if (SNAPSHOT.test(name)) found.push(name);
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      DOM.test(node.moduleSpecifier.text)
    )
      found.push(`import ${node.moduleSpecifier.text}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (PRAGMA.test(text)) found.push("per-file DOM environment pragma");
  return found;
}

const testFiles = tracked("ts/*.ts", "ts/*.tsx", "ts/*.mts").filter(
  (file) => isTest(file) && !file.endsWith(".d.ts") && !file.includes("/node_modules/"),
);

test("no new test file replaces what it proves with a double, DOM, or snapshot", () => {
  const offenders = testFiles
    .filter((file) => !FROZEN.has(file))
    .map((file) => [file, doubles(file)] as const)
    .filter(([, found]) => found.length)
    .map(([file, found]) => `${file}: ${[...new Set(found)].join(", ")}`);
  expect(offenders).toEqual([]);
});

test("the frozen list only shrinks: every listed file still exists and still needs its pass", () => {
  const present = new Set(testFiles);
  const stale = [...FROZEN].filter((file) => !present.has(file) || doubles(file).length === 0);
  expect(stale).toEqual([]);
});

test("no vitest config selects a DOM environment", () => {
  const configs = tracked("ts/*vite.config.ts", "ts/*vitest.config.ts", "ts/*vite.config.mts");
  const dom = configs.filter((file) => {
    const text = readFileSync(resolve(repo, file), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    let hit = false;
    const visit = (node: ts.Node) => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(source).replace(/["']/g, "") === "environment" &&
        ts.isStringLiteral(node.initializer) &&
        /dom/.test(node.initializer.text)
      )
        hit = true;
      ts.forEachChild(node, visit);
    };
    visit(source);
    return hit;
  });
  // packages/ui selects jsdom with zero tests behind it (BACKLOG P-002); delete it to clear this.
  expect(dom).toEqual(["ts/packages/ui/vite.config.ts"]);
});
