import ts from "typescript";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";

/*
 * A rehearsal's bare created set (ADR 0075, J9) is its run row's one private column. Ingest spells
 * the native outcome once (`spelledOutcome`), stores the spelled row, and sets the bare set aside
 * (`RehearsalOutcomes.trialElements`, kv namespace `rehearsal_created`), outside the row type, so a
 * route that serializes a run row cannot carry it. This guard holds the other way out: no HTTP or
 * MCP route module, nor any other module, can name the set, its accessor or the spelling step.
 *
 * Threat model: an accident, not an adversary. It reads the syntax tree, so it sees each name as an
 * identifier, a member (`.trialElements`, `["trialElements"]`), a binding (`{ trialElements }`) or a
 * type, and the namespace in any quoting. Reaching it through an alias or built text is deliberate
 * and out of scope.
 */
const root = resolve(import.meta.dirname, "../../..");
const rehearsal = (file: string) => `packages/host-core/src/rehearsal/${file}`;
/** Each name of the private set, and the only modules that may write it. */
const homes: Readonly<Record<string, readonly string[]>> = {
  /** The reader: the store declares it, and the rehearsed Space answer's re-spelling reads it. */
  trialElements: [rehearsal("store.ts"), rehearsal("trial.ts")],
  TrialElements: [rehearsal("outcome.ts"), rehearsal("store.ts"), rehearsal("trial.ts")],
  trialElementsSchema: [rehearsal("outcome.ts"), rehearsal("store.ts")],
  /** The one spelling step: it returns the bare set beside the answer, to ingest alone. */
  spelledOutcome: [rehearsal("trial.ts"), rehearsal("ingest.ts")],
};
const NAMESPACE = "rehearsal_created";
const namespaceHome = rehearsal("store.ts");
const production = (path: string) =>
  /\.(ts|tsx)$/.test(path) &&
  !/(^|\/)tests?\//.test(path) &&
  !/\.(test|spec)\.tsx?$/.test(path) &&
  !path.includes("/generated/");

/** Every place `text` names the private created set outside its homes. */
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
  // Its homes pass.
  expect(privateSetReaches(rehearsal("trial.ts"), "yield* store.trialElements(run);")).toEqual([]);
});
