import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const repo = resolve(import.meta.dirname, "../../../..");
/** The host modules that append facts: only a dep one of them names ever moves a read. */
const HOMES = "ts/packages/host-core/src/homes/index.ts";
const COMPOSE = "ts/packages/host-core/src/compose.ts";
const PUBLISHERS = [COMPOSE, "ts/apps/host/src/feed.ts", "ts/apps/host/src/pe-services.ts", HOMES];
/**
 * A tier watcher names every tier it sees, so a setting publisher's variable tier covers each
 * literal tier a reader names. Every other literal (a home key, a capture store) needs its own
 * publisher: a generic home watcher does not watch a home nobody declared (P09a: `pods`).
 */
const ANY_LITERAL = new Set(["settings"]);

type Use = { method: string; arg: string | null; at: string };
/** Each `feedDep.<method>` use: its first argument when it is a string literal, `*` when not. */
function feedDepUses(file: string, text: string): Use[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const uses: Use[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "feedDep"
    ) {
      const call = ts.isCallExpression(node.parent) && node.parent.expression === node;
      const first = call ? (node.parent as ts.CallExpression).arguments[0] : undefined;
      uses.push({
        method: node.name.text,
        arg: !call ? null : first && ts.isStringLiteralLike(first) ? first.text : "*",
        at: `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
      });
    }
    ts.forEachChild(node, visit);
  };
  // Homes also records read dependencies. Only count the publisher's expansion functions.
  if (file === HOMES) {
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === "settingFileDep")
        visit(statement);
      if (ts.isVariableStatement(statement))
        for (const decl of statement.declarationList.declarations)
          if (decl.name.getText(source) === "contentDeps") visit(decl);
    }
  } else visit(source);
  return uses;
}

/**
 * A `feedDep` method spelled from other methods (`ofFile`, `ofHome`) stands for the uses in its own
 * body, read from the contract itself: a composed dep is checked as the deps it can return.
 */
function composedUses(text: string): Map<string, Use[]> {
  const source = ts.createSourceFile("feed.ts", text, ts.ScriptTarget.Latest, true);
  const composed = new Map<string, Use[]>();
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "feedDep"
    ) {
      const literal =
        node.initializer && ts.isAsExpression(node.initializer)
          ? node.initializer.expression
          : node.initializer;
      if (literal && ts.isObjectLiteralExpression(literal))
        for (const property of literal.properties)
          if (
            ts.isPropertyAssignment(property) &&
            ts.isIdentifier(property.name) &&
            ts.isArrowFunction(property.initializer)
          ) {
            const body = feedDepUses("feed.ts", property.initializer.getText(source));
            if (body.length) composed.set(property.name.text, body);
          }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return composed;
}
/** Each use of a composed method becomes the uses it composes, at the caller's site. */
const expand = (uses: Use[], composed: Map<string, Use[]>): Use[] =>
  uses.flatMap(
    (use) => composed.get(use.method)?.map((inner) => ({ ...inner, at: use.at })) ?? [use],
  );

/** A reader's dep no publisher names: a read holding it would never be told it moved. */
function unpublished(readers: Use[], publishers: Use[]): string[] {
  return readers
    .filter(
      (read) =>
        !publishers.some(
          (publish) =>
            publish.method === read.method &&
            (read.arg === null ||
              read.arg === "*" ||
              publish.arg === read.arg ||
              (publish.arg === "*" && ANY_LITERAL.has(read.method))),
        ),
    )
    .map((read) => `${read.at} feedDep.${read.method}(${read.arg ?? ""}) has no publisher`);
}

test("the guard refuses a read dep no publisher names", () => {
  const publish = feedDepUses(
    "p.ts",
    `feedDep.home(name); feedDep.settings(tier, owner); feedDep.machine; feedDep.capture("kept");`,
  );
  const read = (text: string) => unpublished(feedDepUses("r.ts", text), publish);
  expect(read(`feedDep.home(key); feedDep.settings("firm", o); feedDep.machine;`)).toEqual([]);
  expect(read(`feedDep.capture("kept");`)).toEqual([]);
  // Mutant (P09a): a literal home no watcher declares is not covered by the generic home watcher.
  expect(read(`feedDep.home("pods");`)).toHaveLength(1);
  expect(read(`feedDep.capture("family", id);`)).toHaveLength(1);
  expect(read(`feedDep.inventory;`)).toHaveLength(1);
});

test("every dep a host read leaf names has a fact publisher", () => {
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
      COMPOSE,
      HOMES,
      "ts/packages/host-internal/src",
      ":(glob)ts/products/*/host/src/**",
    ],
    { cwd: repo, encoding: "utf8" },
  )
    .split("\0")
    .filter(
      (file) =>
        /\.(?:[cm]?ts|tsx)$/.test(file) && !/\.test\./.test(file) && existsSync(join(repo, file)),
    );
  for (const file of PUBLISHERS) expect(files).toContain(file);
  const composed = composedUses(
    readFileSync(join(repo, "ts/packages/host-contracts/src/agent/feed.ts"), "utf8"),
  );
  expect(composed.get("ofFile")?.map((use) => use.method)).toEqual(["home", "settings"]);
  const uses = (file: string) =>
    expand(feedDepUses(file, readFileSync(join(repo, file), "utf8")), composed);
  const publishers = PUBLISHERS.flatMap(uses);
  const readers = files.filter((file) => !PUBLISHERS.includes(file)).flatMap(uses);
  expect(readers.length).toBeGreaterThan(0);
  expect(unpublished(readers, publishers)).toEqual([]);
});
