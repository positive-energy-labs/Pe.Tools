import ts from "typescript";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hostOwnedOpCatalog } from "@pe/host-contracts/catalog";
import { expect, test } from "vite-plus/test";

/*
 * A host-owned native (`scripts/host-answers.ts`: `rehearsal.native-run`, owned by `rehearsal.run`)
 * implements one host op and is reached only through it. Codegen keeps it out of every public list
 * and the doors refuse it by name; this guard holds the last way in, production code reaching it.
 *
 * Threat model: an accident, not an adversary. It reads the syntax tree, so it sees the key in any
 * quoting (single, double, template), `hostOwnedOpCatalog` by reference, and `RevitRead.owned` by
 * member access (`.owned`, `?.owned`, `["owned"]`) or destructuring (`{ owned }`). Code that builds the
 * key by concatenation, or reaches `owned` through an alias, is deliberate and out of scope: the
 * doors and `RevitRead.native` still refuse the key at run time.
 */
const root = resolve(import.meta.dirname, "../../..");
/** Each host-owned native's one caller (first), and the module that decodes its wire for that caller. */
const owners: Readonly<Record<string, readonly string[]>> = {
  "rehearsal.native-run": [
    "apps/host/src/local/rehearsal-dispatch.ts",
    "packages/host-core/src/rehearsal/outcome.ts",
  ],
};
/** Where `owned` is declared and passed through, never called. */
const ownedHomes = new Set([
  "packages/host-core/src/services.ts",
  "packages/host-core/src/fleet/revit-read.ts",
  "apps/host/src/native-output.ts",
]);
/** Where `hostOwnedOpCatalog` is read: the wire schemas, and the live-bridge key check. */
const catalogReaders = new Set([
  "packages/host-contracts/src/native-schemas.ts",
  "packages/host-contracts/scripts/verify-live.ts",
]);
/** Where the key is declared, not called: the host-answer table and the generated projections. */
const declares = (path: string) =>
  path === "packages/host-contracts/scripts/host-answers.ts" || path.includes("/generated/");
const production = (path: string) =>
  /\.(ts|tsx)$/.test(path) &&
  !/(^|\/)tests?\//.test(path) &&
  !/\.(test|spec)\.tsx?$/.test(path) &&
  !declares(path);

/** Every way `text` reaches a host-owned native, by syntax: key text, catalog, `owned` access. */
export function hostOwnedReaches(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  const offenders: string[] = [];
  const at = (node: ts.Node) =>
    `${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node) => {
    // Any quoting: a string, a template with no substitutions, or any literal part of a template.
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      for (const [key, allowed] of Object.entries(owners)) {
        const tail = key.slice(key.lastIndexOf(".") + 1);
        if (node.text.includes(tail) && !allowed.includes(path))
          offenders.push(`${at(node)}: names host-owned native ${key}`);
      }
    }
    if (ts.isIdentifier(node) && node.text === "hostOwnedOpCatalog" && !catalogReaders.has(path))
      offenders.push(`${at(node)}: reads hostOwnedOpCatalog`);
    const reachesOwned =
      (ts.isPropertyAccessExpression(node) && node.name.text === "owned") ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === "owned") ||
      (ts.isBindingElement(node) &&
        ts.isObjectBindingPattern(node.parent) &&
        (node.propertyName ?? node.name).getText(file) === "owned");
    const callers = Object.values(owners).map((allowed) => allowed[0]);
    if (reachesOwned && !ownedHomes.has(path) && !callers.includes(path))
      offenders.push(`${at(node)}: reaches RevitRead.owned outside a host-owned native's dispatch`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return offenders;
}

const files = execFileSync(
  "git",
  ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages", "products"],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter(production);

test("every host-owned native has exactly one declared owner", () => {
  expect(hostOwnedOpCatalog.map((op) => op.key).sort()).toEqual(Object.keys(owners).sort());
});

test("only its owning dispatch reaches a host-owned native", () => {
  const offenders = files.flatMap((path) =>
    hostOwnedReaches(path, readFileSync(resolve(root, path), "utf8")),
  );
  expect(offenders).toEqual([]);
});

test("the guard sees every accidental spelling of the key, the catalog and owned", () => {
  const planted = [
    `yield* r.owned("rehearsal.native-run", args);`,
    `yield* r.owned('rehearsal.native-run', args);`,
    "yield* r['owned'](`rehearsal.native-run`, args);",
    "const key = `rehearsal.${'native-run'}`;",
    "yield* r?.owned?.(key as never, args);",
    "const { owned } = yield* RevitRead; yield* owned(key, args);",
    "const { owned: run } = yield* RevitRead;",
    `import { hostOwnedOpCatalog } from "@pe/host-contracts/catalog"; const k = hostOwnedOpCatalog[0]!.key;`,
  ];
  const caught = planted.map((line) => hostOwnedReaches("apps/host/src/planted.ts", line).length);
  expect(
    caught.every((n) => n > 0),
    JSON.stringify(caught),
  ).toBe(true);
  // The owner itself, and unrelated `owned` names, pass.
  expect(
    hostOwnedReaches(
      owners["rehearsal.native-run"]![0]!,
      `yield* r.owned("rehearsal.native-run", a);`,
    ),
  ).toEqual([]);
  expect(hostOwnedReaches("apps/web/src/x.ts", "const owned: Part[] = []; f({ owned });")).toEqual(
    [],
  );
});
