import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";
import { makeDesktopReadDefinitions } from "../../../apps/host/src/reads/desktop-reads.ts";

const root = resolve(import.meta.dirname, "../../..");
const registry = "packages/host-core/src/reads/registry.ts";
const core = "packages/host-core/src/compose.ts";

function accessedReadBody(node: ts.Node) {
  if (ts.isPropertyAccessExpression(node) && node.name.text === "run") return node.expression;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    node.argumentExpression.text === "run"
  )
    return node.expression;
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const key = node.propertyName ?? node.name;
    if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === "run") {
      const binding = node.parent.parent;
      return ts.isVariableDeclaration(binding) && binding.initializer
        ? binding.initializer
        : node.parent;
    }
  }
}

test("every served read has one defineRead body, one registry, and no nested execution bypass", () => {
  const sources = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "apps",
      "products",
      "packages",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter(
      (file) =>
        /^(?:apps\/(?:host|web)|products\/[^/]+\/(?:host|contract|web)|packages\/(?:host-internal|host-core|runtime|mcps|product-catalog))\/src\/.*\.tsx?$/.test(
          file,
        ) &&
        !/(?:\.test|\.typecheck)\.tsx?$/.test(file) &&
        existsSync(resolve(root, file)),
    );
  const program = ts.createProgram(
    sources.map((file) => resolve(root, file)),
    {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      allowImportingTsExtensions: true,
    },
  );
  const checker = program.getTypeChecker();
  const bodies: string[] = [];
  const declared: string[] = [];
  const violations: string[] = [];
  const hasReadType = (type: ts.Type, owner: string, name: string): boolean =>
    type.isUnion()
      ? type.types.some((member) => hasReadType(member, owner, name))
      : type
          .getProperties()
          .some((property) =>
            property.declarations?.some(
              (declaration) =>
                ts.isInterfaceDeclaration(declaration.parent) &&
                declaration.parent.name.text === name &&
                relative(root, declaration.getSourceFile().fileName).replaceAll("\\", "/") ===
                  owner,
            ),
          );
  const isDefinition = (type: ts.Type) => hasReadType(type, registry, "RegisteredRead");
  for (const file of sources) {
    const source = program.getSourceFile(resolve(root, file))!;
    function reject(node: ts.Node, reason: string) {
      violations.push(
        `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${reason}`,
      );
    }
    function noteKey(node: ts.Node, type: ts.Type | undefined, target: string[]) {
      const key = type?.getProperty("key");
      const value = key && checker.getTypeOfSymbolAtLocation(key, node);
      // A mapped body must serve every member of its finite key union exactly once.
      const keys = target === bodies && value?.isUnion() ? value.types : [value];
      for (const key of keys) {
        if (key?.isStringLiteral()) target.push(key.value);
        else reject(node, "expected a contract or literal read key");
      }
    }
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const name = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name
          : node.expression;
        let symbol = checker.getSymbolAtLocation(name);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
          symbol = checker.getAliasedSymbol(symbol);
        const declaration = symbol?.valueDeclaration;
        const owner =
          declaration && relative(root, declaration.getSourceFile().fileName).replaceAll("\\", "/");
        if (
          owner === "packages/host-contracts/src/agent/product.ts" &&
          symbol?.name === "product"
        ) {
          const readings = checker.getTypeAtLocation(node).getProperty("readings");
          if (!readings) reject(node, "product has no readings table");
          else
            for (const entry of checker.getTypeOfSymbolAtLocation(readings, node).getProperties()) {
              const handle = checker.getTypeOfSymbolAtLocation(entry, node).getProperty("handle");
              noteKey(node, handle && checker.getTypeOfSymbolAtLocation(handle, node), declared);
            }
        }
        if (
          file.startsWith("apps/web/") &&
          owner === "packages/host-contracts/src/agent/handle.ts" &&
          symbol?.name === "contract"
        )
          noteKey(node, checker.getTypeAtLocation(node), declared);
        if (owner === registry) {
          if (symbol?.name === "defineRead") {
            noteKey(node, checker.getTypeAtLocation(node), bodies);
          } else if (
            symbol?.name === "executeRead" &&
            file !== "packages/host-core/src/reads/door.ts"
          )
            reject(node, "only the read door executes registered bodies");
          else if (
            (symbol?.name === "makeReadRegistry" || symbol?.name === "from") &&
            file !== registry &&
            file !== core
          )
            reject(node, "second read registry");
        }
      }
      const runOwner = accessedReadBody(node);
      if (runOwner) {
        const type = checker.getTypeAtLocation(runOwner);
        if (
          isDefinition(type) ||
          hasReadType(type, "packages/host-contracts/src/agent/handle.ts", "ReadHandle")
        )
          reject(node, "use readValue for a nested read");
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Map" &&
        file !== registry
      ) {
        const type = checker.getTypeAtLocation(node) as ts.TypeReference;
        const value = checker.getTypeArguments(type)[1];
        if (
          value &&
          (isDefinition(value) ||
            ["RegisteredRead", "ReadDefinition"].includes(value.getSymbol()?.name ?? ""))
        )
          reject(node, "second map of executable reads");
      }
      if (
        ts.isStringLiteral(node) &&
        /host-internal\/(?:read-graph|reads\/(?:door|work|local)|builtin-read-handles|resource-content)/.test(
          node.text,
        )
      )
        reject(node, "retired read module");
      if (
        ts.isIdentifier(node) &&
        ["bodyOf", "registeredReads", "HostReadRegistry"].includes(node.text)
      )
        reject(node, "retired nested read registry");
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(violations).toEqual([]);
  const definitions = makeDesktopReadDefinitions({});
  expect(definitions.filter((def) => "run" in def).map((def) => def.key)).toEqual([]);
  const served = definitions.map((def) => def.key).sort();
  expect(declared.filter((key) => !served.includes(key))).toEqual([]);
  expect(served).toEqual([...new Set(served)]);
  expect(bodies.sort()).toEqual(served);
}, 60_000);
