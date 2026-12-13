/**
 * Wave 2 Phase 1 guard (`B1-Executor` Shape E-B): enforces one executable command path
 * (`@pe/host-core` `Command<I, P>` + `ActionJournal.execute`) with a frozen downward-only
 * legacy allowlist that Phase 2a shrinks to 0 in `products/` and Phase 2b empties completely.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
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
  "apps/host/src/pod-command-helpers.ts": 2,
  "apps/host/src/pods-actions.ts": 4,
};
const ALLOWED_COMMAND_EXECUTOR_IMPORTERS = new Set<string>([
  "apps/host/src/catalog-work-actions.ts",
  "apps/host/src/command-registry.ts",
  "apps/host/src/gateway-actions.ts",
  "apps/host/src/slots/sheet.ts",
  "apps/host/src/work-write-boundary.ts",
  "packages/host-internal/src/product.ts",
]);

type GuardKind =
  | "toCoreCommand"
  | "withJournaledDispatch"
  | "runPods"
  | "journalAdmit"
  | "productFleetDispatch"
  | "legacyProductCommand";
type ReceiverKind = "journal" | "fleet";

const DIRECT_FN_KINDS: Readonly<Record<string, GuardKind>> = {
  toCoreCommand: "toCoreCommand",
  withJournaledDispatch: "withJournaledDispatch",
  runPods: "runPods",
};
const JOURNAL_RE = /journal/i;
const FLEET_RE = /(?:fleet|revitFleet|bridge)/i;

const unwrapExpr = (expr: ts.Expression): ts.Expression => {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
};

const staticPropName = (
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | null => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const arg = unwrapExpr(node.argumentExpression);
  return ts.isStringLiteralLike(arg) ? arg.text : null;
};

const propKeyText = (name: ts.PropertyName): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;

type FileScan = {
  readonly journalAdmit: string[];
  readonly toCoreCommand: number;
  readonly withJournaledDispatch: number;
  readonly runPods: number;
  readonly importsCommandExecutor: boolean;
  readonly directProductFleetDispatch: string[];
  readonly productViolations: string[];
};

function scanSource(file: string, source: string): FileScan {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const isProduct = /^products\/[^/]+\/host\/src\//.test(file);

  const fnAliases = new Map<string, GuardKind>(
    Object.entries(DIRECT_FN_KINDS) as [string, GuardKind][],
  );
  if (isProduct) fnAliases.set("command", "legacyProductCommand");
  const productViolations: string[] = [];
  const productHit = (node: ts.Node, label: string) =>
    productViolations.push(`${file}:${lineOf(node.getStart(sf))} ${label}`);
  const receiverAliases = new Map<string, ReceiverKind>();
  const journalAdmit: string[] = [];
  const directProductFleetDispatch: string[] = [];
  let toCoreCommand = 0;
  let withJournaledDispatch = 0;
  let runPods = 0;
  let importsCommandExecutor = false;

  const classifyReceiver = (expr: ts.Expression): ReceiverKind | null => {
    const u = unwrapExpr(expr);
    if (ts.isIdentifier(u)) {
      const aliased = receiverAliases.get(u.text);
      if (aliased) return aliased;
      if (JOURNAL_RE.test(u.text)) return "journal";
      if (isProduct && FLEET_RE.test(u.text)) return "fleet";
      return null;
    }
    const text = u.getText(sf);
    if (JOURNAL_RE.test(text)) return "journal";
    if (isProduct && FLEET_RE.test(text)) return "fleet";
    return null;
  };

  const classifyMember = (recv: ts.Expression, prop: string): GuardKind | null => {
    if (prop in DIRECT_FN_KINDS) return DIRECT_FN_KINDS[prop]!;
    if (isProduct && prop === "command") return "legacyProductCommand";
    const rk = classifyReceiver(recv);
    if (prop === "admit" && rk === "journal") return "journalAdmit";
    if (isProduct && prop === "dispatch" && rk === "fleet") return "productFleetDispatch";
    return null;
  };

  const classifyExpr = (expr: ts.Expression): GuardKind | null => {
    const u = unwrapExpr(expr);
    if (ts.isIdentifier(u)) return fnAliases.get(u.text) ?? null;
    if (ts.isPropertyAccessExpression(u) || ts.isElementAccessExpression(u)) {
      const prop = staticPropName(u);
      return prop ? classifyMember(u.expression, prop) : null;
    }
    return null;
  };

  const recordHit = (kind: GuardKind, node: ts.Node, label: string) => {
    if (kind === "toCoreCommand") toCoreCommand++;
    else if (kind === "withJournaledDispatch") withJournaledDispatch++;
    else if (kind === "runPods") runPods++;
    else if (kind === "journalAdmit")
      journalAdmit.push(`${file}:${lineOf(node.getStart(sf))} ${label}`);
    else if (kind === "legacyProductCommand") productHit(node, label);
    else if (kind === "productFleetDispatch")
      directProductFleetDispatch.push(`${file}:${lineOf(node.getStart(sf))} ${label}`);
  };

  const walk = (node: ts.Node) => {
    if (isProduct) {
      const specifier =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) &&
              (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                node.expression.getText(sf) === "require")
            ? node.arguments[0]
            : undefined;
      if (
        specifier &&
        ts.isStringLiteralLike(specifier) &&
        (specifier.text.startsWith("node:") || isBuiltin(specifier.text))
      )
        productHit(node, specifier.text);
      if (
        (ts.isIdentifier(node) && ["Buffer", "ActionExecution", "RunPods"].includes(node.text)) ||
        (ts.isElementAccessExpression(node) && staticPropName(node) === "Buffer")
      )
        productHit(node, node.getText(sf));
    }
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings) {
      const bindings = node.importClause.namedBindings;
      if (ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const orig = el.propertyName ? el.propertyName.text : el.name.text;
          const local = el.name.text;
          if (orig === "CommandExecutor") importsCommandExecutor = true;
          if (orig === "JournalCommand") {
            journalAdmit.push(`${file}:${lineOf(el.getStart(sf))} JournalCommand`);
          }
          if (isProduct && orig === "command") fnAliases.set(local, "legacyProductCommand");
          if (orig in DIRECT_FN_KINDS) fnAliases.set(local, DIRECT_FN_KINDS[orig]!);
        }
      }
    }

    if (
      ts.isIdentifier(node) &&
      node.text === "JournalCommand" &&
      !ts.isImportSpecifier(node.parent)
    ) {
      journalAdmit.push(`${file}:${lineOf(node.getStart(sf))} JournalCommand`);
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpr(node.initializer);
      if (ts.isIdentifier(node.name)) {
        const fk = classifyExpr(init);
        if (fk) fnAliases.set(node.name.text, fk);
        const rk = classifyReceiver(init);
        if (rk) receiverAliases.set(node.name.text, rk);
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const prop = el.propertyName
            ? propKeyText(el.propertyName)
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
          if (!prop || !ts.isIdentifier(el.name)) continue;
          const fk = classifyMember(init, prop);
          if (fk) fnAliases.set(el.name.text, fk);
          if (JOURNAL_RE.test(prop)) receiverAliases.set(el.name.text, "journal");
          if (isProduct && FLEET_RE.test(prop)) receiverAliases.set(el.name.text, "fleet");
        }
      }
    }

    if (ts.isTypeReferenceNode(node) && ts.isQualifiedName(node.typeName)) {
      if (node.typeName.right.text === "CommandExecutor") importsCommandExecutor = true;
    }

    if (ts.isCallExpression(node)) {
      const kind = classifyExpr(node.expression);
      if (kind) recordHit(kind, node, `${node.expression.getText(sf)}()`);
    }

    ts.forEachChild(node, walk);
  };
  walk(sf);

  return {
    journalAdmit,
    toCoreCommand,
    withJournaledDispatch,
    runPods,
    importsCommandExecutor,
    directProductFleetDispatch,
    productViolations,
  };
}

function scanProductionAst() {
  const journalAdmit: string[] = [];
  const toCoreCommand = new Map<string, number>();
  const withJournaledDispatch = new Map<string, number>();
  const runPods = new Map<string, number>();
  const commandExecutorImporters = new Set<string>();
  const directProductFleetDispatch: string[] = [];
  const productViolations: string[] = [];

  for (const file of prodFiles()) {
    const source = readFileSync(resolve(TS_ROOT, file), "utf8");
    const res = scanSource(file, source);
    journalAdmit.push(...res.journalAdmit);
    directProductFleetDispatch.push(...res.directProductFleetDispatch);
    productViolations.push(...res.productViolations);
    if (res.toCoreCommand > 0) toCoreCommand.set(file, res.toCoreCommand);
    if (res.withJournaledDispatch > 0) withJournaledDispatch.set(file, res.withJournaledDispatch);
    if (res.runPods > 0) runPods.set(file, res.runPods);
    if (res.importsCommandExecutor) commandExecutorImporters.add(file);
  }

  return {
    journalAdmit,
    toCoreCommand,
    withJournaledDispatch,
    runPods,
    commandExecutorImporters,
    directProductFleetDispatch,
    productViolations,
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

  test("ratchets toCoreCommand (<= 1), withJournaledDispatch (<= 1), and runPods (<= 6) strictly down", () => {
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

  test("bans legacy command and Node-only code in product hosts", () => {
    expect(scan.productViolations).toEqual([]);
  });

  test("bans module-global reader registration in home-files.ts", () => {
    const homeFiles = readFileSync(
      resolve(TS_ROOT, "packages/host-internal/src/home-files.ts"),
      "utf8",
    );
    expect(homeFiles).not.toMatch(/\bfunction\s+declareHome\b/);
    expect(homeFiles).not.toMatch(/^const\s+readers\s*=\s*new\s+Map\b/m);
  });

  test("catches renamed imports, local aliases, destructuring, and bracket access (W2-C1-GUARD-ALIASES)", () => {
    const hostProbe = scanSource(
      "apps/host/src/__alias_probe.ts",
      `
        import {
          toCoreCommand as wrapLegacy,
          withJournaledDispatch as wrapDispatch,
          runPods as execPod,
          type CommandExecutor as LegacyExec,
        } from "./legacy.ts";
        import * as ns from "./ns.ts";
        const f1 = wrapLegacy;
        const f2 = f1;
        f2();
        wrapDispatch();
        const { runPods: rp } = ns;
        rp();
        ns["toCoreCommand"]();
        const j = ctx.actionJournal;
        const { admit: submit } = j;
        submit();
        j["admit"]();
        const { actionJournal: j2 } = ctx;
        j2.admit();
      `,
    );
    expect(hostProbe.importsCommandExecutor).toBe(true);
    expect(hostProbe.toCoreCommand).toBe(2);
    expect(hostProbe.withJournaledDispatch).toBe(1);
    expect(hostProbe.runPods).toBe(1);
    expect(hostProbe.journalAdmit).toHaveLength(3);

    const productProbe = scanSource(
      "products/ducts/host/src/__alias_probe.ts",
      `
        import * as prod from "@pe/host-internal/product";
        import { command as old } from "@pe/host-internal/product";
        import crypto from "node:crypto";
        old();
        prod["command"]();
        globalThis["Buffer"];
        Buffer.from("data");
        type T = prod.CommandExecutor;
        const fl = ctx.revitFleet;
        const { dispatch: send } = fl;
        send();
        fl["dispatch"]();
        const { revitFleet: rf } = ctx;
        rf.dispatch();
      `,
    );
    expect(productProbe.importsCommandExecutor).toBe(true);
    expect(productProbe.directProductFleetDispatch).toHaveLength(3);
    expect(productProbe.productViolations).toHaveLength(5);
  });
});
