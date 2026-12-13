/**
 * Wave 2 Phase 1 guard (`B1-Executor` Shape E-B): enforces one executable command path
 * (`@pe/host-core` `Command<I, P>` + `ActionJournal.execute`) with a frozen downward-only
 * legacy allowlist that Phase 2a shrinks to 0 in `products/` and Phase 2b empties completely.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vite-plus/test";

const TS_ROOT = resolve(import.meta.dirname, "../../..");

const prodFiles = () =>
  execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages", "products"],
    { cwd: TS_ROOT, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(
      (p) =>
        /\.tsx?$/.test(p) &&
        !/\.test[.-]|\/tests\/|\/scripts\/|\.d\.ts$/.test(p) &&
        existsSync(resolve(TS_ROOT, p)),
    );

/** Frozen downward-only allowlists (Phase 1 baseline -> Phase 2a products=0 -> Phase 2b empty). */
const ALLOWED_TO_CORE_COMMAND: Readonly<Record<string, number>> = {
  "apps/host/src/command-registry.ts": 1,
};
const ALLOWED_WITH_JOURNALED_DISPATCH: Readonly<Record<string, number>> = {
  "apps/host/src/command-registry.ts": 1,
};
const ALLOWED_RUN_PODS: Readonly<Record<string, number>> = {
  "apps/host/src/call-route.ts": 1,
  "apps/host/src/command-registry.ts": 1,
  "apps/host/src/pod-command-helpers.ts": 2,
  "apps/host/src/pods-actions.ts": 4,
  "products/ducts/host/src/action-runtime.ts": 1,
  "products/fans/host/src/actions.ts": 1,
};
const ALLOWED_COMMAND_EXECUTOR_IMPORTERS = new Set<string>([
  "apps/host/src/catalog-work-actions.ts",
  "apps/host/src/command-registry.ts",
  "apps/host/src/gateway-actions.ts",
  "apps/host/src/product-runtime.ts",
  "apps/host/src/slots/sheet.ts",
  "apps/host/src/work-write-boundary.ts",
  "packages/host-internal/src/product.ts",
  "products/families/host/src/family-actions.ts",
]);

function scanProductionAst() {
  const journalAdmit: string[] = [];
  const toCoreCommand = new Map<string, number>();
  const withJournaledDispatch = new Map<string, number>();
  const runPods = new Map<string, number>();
  const commandExecutorImporters = new Set<string>();
  const directProductFleetDispatch: string[] = [];

  const inc = (map: Map<string, number>, file: string) => map.set(file, (map.get(file) ?? 0) + 1);

  for (const file of prodFiles()) {
    const source = readFileSync(resolve(TS_ROOT, file), "utf8");
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

    const walk = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && node.importClause) {
        if (/\bCommandExecutor\b/.test(node.importClause.getText(sf))) {
          commandExecutorImporters.add(file);
        }
      }
      if (ts.isIdentifier(node) && node.text === "JournalCommand") {
        journalAdmit.push(`${file}:${lineOf(node.getStart(sf))} JournalCommand`);
      }
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (ts.isIdentifier(expr)) {
          if (expr.text === "toCoreCommand") inc(toCoreCommand, file);
          if (expr.text === "withJournaledDispatch") inc(withJournaledDispatch, file);
          if (expr.text === "runPods") inc(runPods, file);
        } else if (ts.isPropertyAccessExpression(expr)) {
          const name = expr.name.text;
          const receiver = expr.expression.getText(sf);
          if (name === "runPods") inc(runPods, file);
          if (name === "admit" && /journal/i.test(receiver)) {
            journalAdmit.push(`${file}:${lineOf(node.getStart(sf))} ${receiver}.admit()`);
          }
          if (
            file.startsWith("products/") &&
            name === "dispatch" &&
            /(?:fleet|revitFleet|bridge)/i.test(receiver)
          ) {
            directProductFleetDispatch.push(
              `${file}:${lineOf(node.getStart(sf))} ${receiver}.dispatch()`,
            );
          }
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
  }

  return {
    journalAdmit,
    toCoreCommand,
    withJournaledDispatch,
    runPods,
    commandExecutorImporters,
    directProductFleetDispatch,
  };
}

function assertRatchet(
  observed: ReadonlyMap<string, number>,
  allowlist: Readonly<Record<string, number>>,
  label: string,
) {
  const violations: string[] = [];
  for (const [file, count] of observed) {
    const cap = allowlist[file] ?? 0;
    if (count > cap) {
      violations.push(`${label}: ${file} has ${count} (allowlist cap ${cap})`);
    }
  }
  expect(violations).toEqual([]);
}

describe("one executable command guard (B1-Executor downward-only ratchet)", () => {
  const scan = scanProductionAst();

  test("bans JournalCommand and journal.admit in all production code (allowlist = 0)", () => {
    expect(scan.journalAdmit).toEqual([]);
  });

  test("bans direct product RevitFleet.dispatch in products/ (allowlist = 0)", () => {
    expect(scan.directProductFleetDispatch).toEqual([]);
  });

  test("ratchets toCoreCommand (<= 1), withJournaledDispatch (<= 1), and runPods (<= 10) strictly down", () => {
    assertRatchet(scan.toCoreCommand, ALLOWED_TO_CORE_COMMAND, "toCoreCommand");
    assertRatchet(
      scan.withJournaledDispatch,
      ALLOWED_WITH_JOURNALED_DISPATCH,
      "withJournaledDispatch",
    );
    assertRatchet(scan.runPods, ALLOWED_RUN_PODS, "runPods");
  });

  test("ratchets legacy CommandExecutor importers strictly down", () => {
    const unexpected = [...scan.commandExecutorImporters]
      .filter((file) => !ALLOWED_COMMAND_EXECUTOR_IMPORTERS.has(file))
      .sort();
    expect(unexpected).toEqual([]);
  });

  test("bans module-global reader registration in home-files.ts", () => {
    const homeFiles = readFileSync(
      resolve(TS_ROOT, "packages/host-internal/src/home-files.ts"),
      "utf8",
    );
    expect(homeFiles).not.toMatch(/\bfunction\s+declareHome\b/);
    expect(homeFiles).not.toMatch(/^const\s+readers\s*=\s*new\s+Map\b/m);
  });
});
