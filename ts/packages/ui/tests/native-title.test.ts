/**
 * F7 (overlay SPEC #14, L211): no native `title` hints. Zero JSX `title=` on intrinsic elements
 * other than `<iframe>`, and zero SVG `<title>`. Component props named `title` (Dialog) are fine.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const TS = join(import.meta.dirname, "..", "..", "..");
// widen at ub-delete-kit to ts/apps/web/src and ts/products/*/web: on 2026-12-09 they hold one
// native title, a <span title> in apps/web/src/ops/form.tsx, which only a write/ hint can replace.
const ROOTS = ["packages/ui/src"];

function tsx(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : tsx(path);
    return name.endsWith(".tsx") ? [path] : [];
  });
}

export function nativeTitles(text: string): string[] {
  const attrs = [...text.matchAll(/<([a-z][\w-]*)\b[^<>]*?\stitle=/g)]
    .filter((m) => m[1] !== "iframe")
    .map((m) => m[0]);
  return [...attrs, ...(text.match(/<title[\s>]/g) ?? [])];
}

describe("F7 no native title hints", () => {
  it("catches the forms it guards", () => {
    expect(nativeTitles(`<span className="x"\n title="Delete">`)).toHaveLength(1);
    expect(nativeTitles(`<g><title>Bar</title></g>`)).toHaveLength(1);
    expect(nativeTitles(`<iframe title="Docs" />`)).toHaveLength(0);
    expect(nativeTitles(`<Dialog id="d" title="Delete">`)).toHaveLength(0);
  });
  for (const root of ROOTS)
    it(`${root} has none`, () => {
      const hits = tsx(join(TS, root)).flatMap((path) =>
        nativeTitles(readFileSync(path, "utf8")).map((hit) => `${path}: ${hit}`),
      );
      expect(hits).toEqual([]);
    });
});
