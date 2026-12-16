import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const repo = resolve(import.meta.dirname, "../../../..").replaceAll("\\", "/");
const at = (file: string) => join(repo, file).replaceAll("\\", "/");
/** Where the two Work tables are declared: every alias, re-export or property carries their type. */
const declarations = [
  { file: "ts/packages/host-core/src/history/schema.ts", name: "historySubject" },
  { file: "ts/packages/host-internal/src/sqlite/schema-work.ts", name: "workEdit" },
];
/** The one owner of stored Work rows, and the DDL that declares and exports them. */
const owners = new Set([
  "ts/packages/host-core/src/journal/work-rows.ts",
  "ts/packages/host-core/src/history/schema.ts",
  "ts/packages/host-internal/src/sqlite/schema-work.ts",
  "ts/packages/host-internal/src/sqlite/pe-db.schema.ts",
]);
/** `subject` or `work_edit` after a SQL table keyword, optionally `main.`-qualified and quoted. */
const rawTable =
  /\b(?:from|into|update|join|table)\s+(?:["`[]?main["`\]]?\s*\.\s*)?["`[]?(?:subject|work_edit)\b/i;
const testSetup = (file: string) =>
  /\.(?:test|typecheck)\.[cm]?tsx?$/.test(file) || /(?:^|\/)tests\//.test(file);
/** Only a file that names a table, its schema object, or `work_edit` can reach a table. */
const mentions = /subject|workEdit|work_edit|peDbSchema/;

/**
 * Every place in `files` that reaches a Work table: any expression the type checker types as the
 * `subject` or `work_edit` table (an import under any alias, `peDbSchema.workEdit`,
 * `peDbSchema["subject"]`, `const { subject } = peDbSchema`), or raw SQL naming either table.
 * `virtual` adds in-memory source files, so the guard can be shown a violation without one on disk.
 */
function reaches(files: readonly string[], virtual = new Map<string, string>()): string[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
    jsx: ts.JsxEmit.ReactJSX,
  };
  const host = ts.createCompilerHost(options, true);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (name) => virtual.has(name) || fileExists.call(host, name);
  host.readFile = (name) => virtual.get(name) ?? readFile.call(host, name);
  host.getSourceFile = (name, language, ...rest) => {
    const text = virtual.get(name);
    return text === undefined
      ? getSourceFile.call(host, name, language, ...rest)
      : ts.createSourceFile(name, text, language, true);
  };
  const roots = [...files.map(at), ...virtual.keys()];
  const program = ts.createProgram({
    rootNames: [...roots, ...declarations.map(({ file }) => at(file))],
    options,
    host,
  });
  const checker = program.getTypeChecker();
  const tableTypes = new Set(
    declarations.map(({ file, name }) => {
      const source = program.getSourceFile(at(file))!;
      let found: ts.Type | undefined;
      source.forEachChild(function visit(node) {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name)
          found = checker.getTypeAtLocation(node.name);
        node.forEachChild(visit);
      });
      if (!found) throw Error(`${file} no longer declares ${name}`);
      return found;
    }),
  );
  const violations = new Set<string>();
  for (const name of roots) {
    const source = program.getSourceFile(name);
    if (!source) throw Error(`The guard could not load ${name}`);
    const report = (node: ts.Node, why: string) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.add(`${name.replace(`${repo}/`, "")}:${line + 1} ${why}`);
    };
    source.forEachChild(function visit(node) {
      if (
        (ts.isIdentifier(node) || ts.isElementAccessExpression(node)) &&
        tableTypes.has(checker.getTypeAtLocation(node))
      )
        report(node, `reaches a Work table (${node.getText(source)})`);
      if (
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        rawTable.test(node.text)
      )
        report(node, "names a Work table in raw SQL");
      node.forEachChild(visit);
    });
  }
  return [...violations].sort();
}

/**
 * Work has one owner: `journal/work-rows.ts` reads and writes the `subject` and `work_edit` rows.
 * Everything else goes through WorkRead/WorkWrite. Test setup may seed rows directly.
 */
test("only work-rows touches the stored Work rows", () => {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "ts"],
    { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\0")
    .filter(
      (file) =>
        /\.[cm]?tsx?$/.test(file) &&
        !file.endsWith(".d.ts") &&
        !file.includes("/node_modules/") &&
        !owners.has(file) &&
        !testSetup(file) &&
        existsSync(at(file)),
    );
  expect(files.length).toBeGreaterThan(500);
  const candidates = files.filter((file) => mentions.test(readFileSync(at(file), "utf8")));
  expect(reaches(candidates)).toEqual([]);
}, 120_000);

/** The guard's own negative probe: each repo idiom a second owner could use is caught. */
test("the owner guard catches every way to reach a Work table", () => {
  const probe = (name: string) => at(`ts/apps/host/src/__work-owner-probe-${name}.ts`);
  const virtual = new Map([
    [
      probe("destructure"),
      `import { peDbSchema } from "@pe/host-internal/sqlite";\nconst { subject, workEdit } = peDbSchema;\nexport const both = [subject, workEdit];\n`,
    ],
    [
      probe("property"),
      `import { peDbSchema } from "@pe/host-internal/sqlite";\nexport const a = peDbSchema.workEdit;\nexport const b = peDbSchema["subject"];\n`,
    ],
    [
      probe("alias"),
      `import { subject as s } from "../../../packages/host-internal/src/sqlite/schema-work.ts";\nexport const rows = s.id;\n`,
    ],
    [
      probe("raw"),
      `export const q = "DELETE FROM main.subject WHERE id = ?";\nexport const r = \`UPDATE "work_edit" SET ord = 0\`;\nexport const ok = "SELECT * FROM history_subject";\n`,
    ],
  ]);
  // `history_subject` (line 3 of the raw probe) is another table and stays unflagged.
  const found = reaches([], virtual).map((line) => line.replace(/^ts\/apps\/host\/src\//, ""));
  expect(found).toEqual([
    "__work-owner-probe-alias.ts:1 reaches a Work table (s)",
    "__work-owner-probe-alias.ts:1 reaches a Work table (subject)",
    "__work-owner-probe-alias.ts:2 reaches a Work table (s)",
    "__work-owner-probe-destructure.ts:2 reaches a Work table (subject)",
    "__work-owner-probe-destructure.ts:2 reaches a Work table (workEdit)",
    "__work-owner-probe-destructure.ts:3 reaches a Work table (subject)",
    "__work-owner-probe-destructure.ts:3 reaches a Work table (workEdit)",
    "__work-owner-probe-property.ts:2 reaches a Work table (a)",
    "__work-owner-probe-property.ts:2 reaches a Work table (workEdit)",
    "__work-owner-probe-property.ts:3 reaches a Work table (b)",
    '__work-owner-probe-property.ts:3 reaches a Work table (peDbSchema["subject"])',
    "__work-owner-probe-raw.ts:1 names a Work table in raw SQL",
    "__work-owner-probe-raw.ts:2 names a Work table in raw SQL",
  ]);
}, 120_000);
