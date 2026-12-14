import { globSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, test } from "vite-plus/test";

const root = resolve(import.meta.dirname, "../../..");
const host = join(root, "apps/host");
const web = join(root, "apps/web");

// The build walk misses type-only imports, unused files and assets read through fs or new URL.
test("host files never import or address web sources or assets", () => {
  const edges: string[] = [];
  for (const file of globSync(["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"], {
    cwd: host,
    exclude: ["**/node_modules/**", "**/dist/**", "**/dist-installed/**", "**/.cache/**"],
  })) {
    const path = join(host, file);
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
    function inspect(node: ts.Node) {
      function check(value: string, rooted = true) {
        const name = value.replaceAll("\\", "/").split(/[?#]/, 1)[0]!;
        const target = resolve(dirname(path), name);
        if (
          /^@pe\/web(?:\/|$)/.test(name) ||
          target === web ||
          target.startsWith(web + sep) ||
          /^(?:ts\/)?apps\/web\/src(?:\/|$)/.test(name) ||
          (rooted && /^(?:ts\/)?apps\/web(?:\/|$)/.test(name))
        ) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          edges.push(`${relative(root, path)}:${line} ${value}`);
        }
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) check(node.text);
      if (
        ts.isCallExpression(node) &&
        node.arguments.length &&
        /(?:^|\.)(join|resolve)$/.test(node.expression.getText(source))
      ) {
        const relativeBase = !ts.isStringLiteralLike(node.arguments[0]!);
        const parts = node.arguments.slice(relativeBase ? 1 : 0);
        if (parts.length && parts.every(ts.isStringLiteralLike))
          check(parts.map((p) => p.text).join("/"), !relativeBase);
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  expect(edges).toEqual([]);
}, 30_000);
