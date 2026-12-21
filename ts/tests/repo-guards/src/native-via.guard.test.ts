import ts from "typescript";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hostOpSafety } from "@pe/host-contracts/generated";
import { expect, test } from "vite-plus/test";

/*
 * D-015: Revit's `OpCallGate.Require` refuses an `Internal == true` Read sent without derived-command
 * provenance. `RevitRead.native`'s `via` is typed per key (`NativeVia<K>`), so a literal internal key
 * with `via: null` already fails to compile. This guard holds what a cast hides from the compiler:
 * an internal key reached through a local const or `args as never`, and dynamic `as CatalogReadKey`
 * keys, which only the dynamic `/call` door may use, with `via: null`.
 */
const root = resolve(import.meta.dirname, "../../..");
const internal = new Set(
  Object.entries(hostOpSafety)
    .filter(([, safety]) => safety.internal)
    .map(([key]) => key),
);
/** Doors whose keys are caller-chosen at runtime and that therefore send `via: null`. */
const dynamicDoors = new Set(["apps/host/src/call-route.ts"]);

interface NativeCall {
  readonly at: string;
  readonly key: string | null;
  readonly via: string | null | undefined;
}

/** Each `<x>.native(key, args)` read whose key is a literal, a local string const, or a cast. */
export function nativeViaCalls(path: string, text: string) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  const consts = new Map<string, string>();
  const calls: NativeCall[] = [];
  const offenders: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isStringLiteralLike(node.initializer) &&
      ts.isVariableDeclarationList(node.parent) &&
      node.parent.flags & ts.NodeFlags.Const
    )
      consts.set(node.name.text, node.initializer.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  const scan = (node: ts.Node) => {
    ts.forEachChild(node, scan);
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== "native" ||
      node.arguments.length !== 2
    )
      return;
    const [keyArg, argsArg] = node.arguments as unknown as [ts.Expression, ts.Expression];
    const at = `${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const cast = ts.isAsExpression(keyArg);
    const key = ts.isStringLiteralLike(keyArg)
      ? keyArg.text
      : ts.isIdentifier(keyArg)
        ? (consts.get(keyArg.text) ?? null)
        : null;
    // A typed generic key (`key: K`) is the compiler's to hold.
    if (key === null && !cast) return;
    const via = !ts.isObjectLiteralExpression(argsArg)
      ? undefined
      : (() => {
          const prop = argsArg.properties.find(
            (p): p is ts.PropertyAssignment =>
              ts.isPropertyAssignment(p) && p.name.getText(file) === "via",
          );
          if (!prop) return undefined;
          return prop.initializer.kind === ts.SyntaxKind.NullKeyword
            ? null
            : prop.initializer.getText(file);
        })();
    calls.push({ at, key: cast ? null : key, via });
    if (cast) {
      if (!dynamicDoors.has(path))
        offenders.push(`${at}: a cast native key belongs only to /call or the browser's door`);
      else if (via !== null) offenders.push(`${at}: a dynamic native door must send via: null`);
    } else if (key && internal.has(key) && (via === null || via === undefined))
      offenders.push(`${at}: internal Read '${key}' must name its derived command in via`);
  };
  scan(file);
  return { calls, offenders };
}

const sources = () =>
  execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages", "products"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(
      (path) =>
        /\.tsx?$/.test(path) &&
        !/\.test[.-]|\/tests\/|\.generated\./.test(path) &&
        existsSync(resolve(root, path)),
    );

test("no native read sends an Internal == true Read without derived-command provenance", () => {
  const found = sources().map((path) =>
    nativeViaCalls(path, readFileSync(resolve(root, path), "utf8")),
  );
  expect(found.flatMap((f) => f.offenders)).toEqual([]);
  // Not vacuous: the catalog door's internal read is seen and carries its route provenance, and
  // the dynamic door sends `via: null`.
  const calls = found.flatMap((f) => f.calls);
  expect(calls.filter((c) => c.key !== null && internal.has(c.key))).toEqual([
    expect.objectContaining({
      at: expect.stringMatching(/^apps\/host\/src\/host-catalog\.ts:/),
      key: "revit.read.commands.list",
      via: '"route:capabilities.find"',
    }),
    expect.objectContaining({
      at: expect.stringMatching(/^apps\/host\/src\/local\/rehearsal-dispatch\.ts:/),
      key: "rehearsal.native-run",
      via: '"rehearsal.run"',
    }),
    expect.objectContaining({
      at: expect.stringMatching(/^products\/rooms\/host\/src\/takeoffs\.ts:/),
      key: "takeoffs.record-replacements",
      via: "provenance",
    }),
  ]);
  expect(
    calls.filter((c) => c.key === null).map((c) => [c.at.replace(/:\d+$/, ""), c.via]),
  ).toEqual([["apps/host/src/call-route.ts", null]]);
});

test("the native-via guard catches what a cast hides from the compiler", () => {
  expect(internal.has("revit.read.commands.list")).toBe(true);
  const probe = (path: string, body: string) => nativeViaCalls(path, body).offenders;
  // `via: null` on the internal catalog read: the D-015 regression itself.
  expect(
    probe(
      "apps/host/src/host-catalog.ts",
      `revitRead.native("revit.read.commands.list", { request: {}, target, via: null });`,
    ),
  ).toHaveLength(1);
  // Through a local const with `via` dropped, as `host-catalog.ts` names its operation.
  expect(
    probe(
      "apps/host/src/host-catalog.ts",
      `const operation = "revit.read.commands.list";
       revitRead.native(operation, { request: {}, target });`,
    ),
  ).toHaveLength(1);
  // Through `args as never`, which the compiler would admit.
  expect(
    probe(
      "apps/host/src/host-catalog.ts",
      `revitRead.native("revit.read.commands.list", args as never);`,
    ),
  ).toHaveLength(1);
  // A cast key outside the dynamic door, and a dynamic door that mints provenance.
  expect(
    probe("apps/host/src/elsewhere.ts", `r.native(k as CatalogReadKey, { via: null });`),
  ).toHaveLength(1);
  expect(
    probe("apps/host/src/call-route.ts", `r.native(k as CatalogReadKey, { via: "route:x" });`),
  ).toHaveLength(1);
  // The real shape passes.
  expect(
    probe(
      "apps/host/src/host-catalog.ts",
      `const operation = "revit.read.commands.list";
       revitRead.native(operation, { via: "route:capabilities.find", request: {}, target });`,
    ),
  ).toEqual([]);
});
