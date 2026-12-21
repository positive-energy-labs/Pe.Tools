import type { Plugin } from "vite-plus";

const met = /color-mix|contain-intrinsic-size/;
const elsewhere = /-moz-orient/;

function chromiumOnly(css: string) {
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
        ? chromiumOnly(css.slice(open + 1, end - 1)).replace(/[^;}]$/, "$&;")
        : null;
    out += css.slice(at, start) + (kept ?? css.slice(start, end));
    at = end;
  }
  return out + css.slice(at);
}

export const chromiumCss = (): Plugin => ({
  name: "pe:chromium-css",
  apply: "build",
  generateBundle: {
    order: "post",
    handler(_, bundle) {
      for (const asset of Object.values(bundle))
        if (asset.type === "asset" && asset.fileName.endsWith(".css"))
          asset.source = chromiumOnly(String(asset.source));
    },
  },
});
