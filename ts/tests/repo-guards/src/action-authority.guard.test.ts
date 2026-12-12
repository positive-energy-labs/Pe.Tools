import ts from "typescript";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";

const packages = resolve(import.meta.dirname, "../../../packages");

test("raw Work reads stay inside route-workspace internals", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const paths = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/);
  const offenders = paths.flatMap((path) => {
    if (
      !/\.tsx?$/.test(path) ||
      /\.test[.-]|\/tests\//.test(path) ||
      path === "packages/runtime/src/route-workspace.ts" ||
      !existsSync(resolve(root, path))
    )
      return [];
    const source = readFileSync(resolve(root, path), "utf8");
    return [...source.matchAll(/\.\s*readRaw\s*\(/g)].map(
      (match) => `${path}:${source.slice(0, match.index).split("\n").length}`,
    );
  });
  expect(offenders).toEqual([]);
});

test("Pea has one capability admission door", () => {
  const files = ["mcps", "product-catalog"].flatMap((name) =>
    readdirSync(resolve(packages, name, "src"), { recursive: true }).map(
      (file) => `${name}/src/${file}`,
    ),
  );
  const owners = files
    .filter((path) => String(path).endsWith(".ts"))
    .flatMap((path) =>
      [
        ...readFileSync(resolve(packages, String(path)), "utf8").matchAll(
          /function runCapability\b/g,
        ),
      ].map(() => String(path).replaceAll("\\", "/")),
    );
  expect(owners).toEqual(["product-catalog/src/node/admission.ts"]);
});

test("production workspace acquisitions carry context", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const paths = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(
      (path) =>
        /\.tsx?$/.test(path) &&
        !/\.test[.-]|\/tests\//.test(path) &&
        path !== "packages/runtime/src/route-workspace.ts" &&
        existsSync(resolve(root, path)),
    );
  const candidates = paths.filter((path) =>
    /\.\s*(?:view|read|subscribe)\s*\(/.test(readFileSync(resolve(root, path), "utf8")),
  );
  const program = ts.createProgram(
    candidates.map((path) => resolve(root, path)),
    {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
      noEmit: true,
      strict: true,
      jsx: ts.JsxEmit.ReactJSX,
    },
  );
  const checker = program.getTypeChecker(),
    offenders: string[] = [];
  for (const path of candidates) {
    const source = program.getSourceFile(resolve(root, path))!;
    const visit = (node: ts.Node) => {
      // Name first, type second: getTypeAtLocation is the cost (20 s over every property-access call),
      // so only a call named like a Work acquisition is ever typed.
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ["view", "read", "subscribe"].includes(node.expression.name.text)
      ) {
        const method = node.expression.name.text;
        const type = checker.getNonNullableType(
          checker.getTypeAtLocation(node.expression.expression),
        );
        if (type.getSymbol()?.name === "RouteWorkspace") {
          const required = method === "subscribe" ? 2 : 3;
          const context = node.arguments[required - 1];
          const contextType = context && checker.getTypeAtLocation(context);
          const maybeAbsent = (type: ts.Type): boolean =>
            !!(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) ||
            (type.isUnion() && type.types.some(maybeAbsent));
          if (!contextType || maybeAbsent(contextType))
            offenders.push(
              `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${method}`,
            );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(offenders).toEqual([]);
  // Measured budget, not a guess: createProgram ~5 s plus lazy type resolution of 416 name-matched
  // receivers ~7-10 s (6 are RouteWorkspace; a few Effect-typed sites cost 1-2 s each and are irreducible
  // without changing verdicts). Test wall: 15-19 s quiet (6 runs), 29 s with sibling writers running
  // (observed worst). 90 s = 3x that worst, the 3-4x slowdown this machine shows when busy.
}, 90_000);

test("native evidence mint stays private inside I/O functions (P29-CONTRACT.md V3-A, P57)", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const publicNativeEvidence = readFileSync(
    resolve(root, "packages/host-internal/src/native-evidence.ts"),
    "utf8",
  );
  expect(publicNativeEvidence).not.toMatch(
    /export\s+(?:async\s+)?function\s+(?:mint|combine|seal)/,
  );

  // Deleted v2 cross-module mint API and pre-cutover native-wire/sdk-bridge-transport/action-journal must stay deleted.
  expect(existsSync(resolve(root, "apps/host/src/native-evidence-seal.ts"))).toBe(false);
  expect(existsSync(resolve(root, "apps/host/src/sdk-bridge-transport.ts"))).toBe(false);
  expect(existsSync(resolve(root, "apps/host/src/native-wire.ts"))).toBe(false);
  expect(existsSync(resolve(root, "apps/host/src/action-journal.ts"))).toBe(false);

  const coreFleet = readFileSync(
    resolve(root, "packages/host-core/src/fleet/revit-fleet.ts"),
    "utf8",
  );
  expect(coreFleet).not.toMatch(
    /export\s+(?:async\s+)?function\s+(?:decodeBridgeWireReply|mint|combine|seal)\b/,
  );
  const desktopTransport = readFileSync(
    resolve(root, "apps/host/src/local/revit-transport.ts"),
    "utf8",
  );
  expect(desktopTransport).not.toMatch(
    /export\s+(?:async\s+)?function\s+(?:decodeBridgeWireReply|mint|combine|seal)\b/,
  );

  const files = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "--", "apps", "packages", "tests"],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter((p) => /\.[cm]?tsx?$/.test(p) && existsSync(resolve(root, p)));

  const offenders: string[] = [];
  for (const path of files) {
    const absPath = resolve(root, path);
    const isGuardSelf = path === "tests/repo-guards/src/action-authority.guard.test.ts";
    const source = readFileSync(absPath, "utf8");

    // Ban deleted cross-module mint names and injectable SdkReceiptReader across production code.
    const isProduction =
      (path.startsWith("apps/") || path.startsWith("packages/")) &&
      !/\.test[.-]|\/tests\//.test(path);
    if (!isGuardSelf) {
      const banned = isProduction
        ? /\b(?:mintTransportEvidence|combineTransportEvidence|mintVerifiedNativeEvidence|combineVerifiedEvidence|SdkReceiptReader|settleLateBridgeTerminal)\b/g
        : /\b(?:mintTransportEvidence|combineTransportEvidence|mintVerifiedNativeEvidence|combineVerifiedEvidence)\b/g;
      for (const m of source.matchAll(banned)) {
        offenders.push(`${path}:${source.slice(0, m.index).split("\n").length} ${m[0]}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
