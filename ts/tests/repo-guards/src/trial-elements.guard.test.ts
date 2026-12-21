import ts from "typescript";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";

const root = resolve(import.meta.dirname, "../../..");
const rehearsal = (file: string) => `packages/host-core/src/rehearsal/${file}`;
const homes: Readonly<Record<string, readonly string[]>> = {
  trialElements: [rehearsal("store.ts"), rehearsal("trial.ts")],
  TrialElements: [rehearsal("outcome.ts"), rehearsal("store.ts"), rehearsal("trial.ts")],
  trialElementsSchema: [rehearsal("outcome.ts"), rehearsal("store.ts")],
  spelledOutcome: [rehearsal("trial.ts"), rehearsal("ingest.ts")],
};
const NAMESPACE = "rehearsal_created";
const namespaceHome = rehearsal("store.ts");
const production = (path: string) =>
  /\.(ts|tsx)$/.test(path) &&
  !/(^|\/)tests?\//.test(path) &&
  !/\.(test|spec)\.tsx?$/.test(path) &&
  !path.includes("/generated/");

export function privateSetReaches(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  const offenders: string[] = [];
  const at = (node: ts.Node) =>
    `${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node) => {
    const named = ts.isIdentifier(node)
      ? node.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : null;
    if (named !== null && Object.hasOwn(homes, named) && !homes[named]!.includes(path))
      offenders.push(`${at(node)}: names the private created set (${named})`);
    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) &&
      node.text.includes(NAMESPACE) &&
      path !== namespaceHome
    )
      offenders.push(`${at(node)}: names the private created set's namespace`);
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

test("no route or other module names a rehearsal's private created set", () => {
  const offenders = files.flatMap((path) =>
    privateSetReaches(path, readFileSync(resolve(root, path), "utf8")),
  );
  expect(offenders).toEqual([]);
});

test("every home of the private created set exists, so the guard is not vacuous", () => {
  const homesOnDisk = [...new Set([...Object.values(homes).flat(), namespaceHome])];
  for (const home of homesOnDisk) expect(files, home).toContain(home);
  const named = (home: string) => readFileSync(resolve(root, home), "utf8");
  expect(named(namespaceHome)).toContain(NAMESPACE);
  for (const [name, at] of Object.entries(homes))
    for (const home of at) expect(named(home), `${home} names ${name}`).toContain(name);
});

test("the guard sees every accidental spelling of the private set", () => {
  const planted = [
    "const kept = yield* store.trialElements(run); return Response.json(kept);",
    'const kept = yield* store["trialElements"](run);',
    "const { trialElements } = yield* RehearsalOutcomes;",
    "type Row = RehearsalRun & { created: TrialElements };",
    'readKv(db, "rehearsal_created", run);',
    "readKv(db, `rehearsal_created`, run);",
    "const { answer, created } = spelledOutcome(outcome); return created;",
  ];
  const caught = planted.map((line) => privateSetReaches("apps/host/src/routes/x.ts", line).length);
  expect(
    caught.every((n) => n > 0),
    JSON.stringify(caught),
  ).toBe(true);
  expect(privateSetReaches(rehearsal("trial.ts"), "yield* store.trialElements(run);")).toEqual([]);
});
