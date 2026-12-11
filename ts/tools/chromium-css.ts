/**
 * Chromium only (root AGENTS.md, browser policy): Tailwind writes @supports branches for other
 * engines. After the build, a block whose condition Chromium 123+ always meets is unwrapped and
 * Tailwind's Safari/Firefox-only branch is dropped. Anything else stays, and
 * apps/host/scripts/stage-web.ts refuses shipped CSS that still carries an @supports.
 * A text pass, not a lightningcss visitor: lightningcss 1.32 cannot hand back the color-mix
 * blocks' rules ("expected an object-like struct named Specifier").
 */
import type { Plugin } from "vite-plus";

const met = /color-mix|contain-intrinsic-size/;
const elsewhere = /-moz-orient/;

export function chromiumOnly(css: string) {
  let out = "";
  let at = 0;
  for (let start = css.indexOf("@supports"); start !== -1; start = css.indexOf("@supports", at)) {
    const open = css.indexOf("{", start);
    let end = open + 1;
    for (let depth = 1; depth; end++) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
    const head = css.slice(start, open);
    const kept = elsewhere.test(head)
      ? ""
      : met.test(head)
        ? // Nested in a rule, the block may hold bare declarations the minifier left unterminated.
          chromiumOnly(css.slice(open + 1, end - 1)).replace(/[^;}]$/, "$&;")
        : null;
    out += css.slice(at, start) + (kept ?? css.slice(start, end));
    at = end;
  }
  return out + css.slice(at);
}

export const chromiumCss = (): Plugin => ({
  name: "pe:chromium-css",
  apply: "build",
  // Last, so a library build's one stylesheet (emitted late by Vite's own CSS plugin) is here too.
  generateBundle: {
    order: "post",
    handler(_, bundle) {
      for (const asset of Object.values(bundle))
        if (asset.type === "asset" && asset.fileName.endsWith(".css"))
          asset.source = chromiumOnly(String(asset.source));
    },
  },
});
