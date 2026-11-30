import { expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { render } from "./revit.js";
import type { Ribbon } from "./revit.js";

const spec: Ribbon = {
  t: "ribbon",
  tabs: ["Add-Ins"],
  selected: "Add-Ins",
  panels: [
    { text: "Firm", frame: { src: `/pages/a"b/?x=1&y=<2>`, h: 60 } },
    { text: "Tools", items: [{ label: "Go" }] },
  ],
};

test("a frame panel renders one escaped iframe beside button panels", () => {
  const html = render(spec);
  expect(html).toContain(
    `<div class="rv-panel"><div class="rv-panel-frame"><iframe src="/pages/a&quot;b/?x=1&amp;y=&lt;2&gt;" title="Firm" style="height:60px"></iframe></div><div class="rv-panel-title">Firm</div></div>`,
  );
  expect(html).toContain(`<div class="rv-panel-items"><span class="rv-rbtn">`);
});

test("a panel draws its leading buttons before its frame, over one title", () => {
  const html = render({
    ...spec,
    panels: [{ text: "Mine", items: [{ label: "", glyph: "⚙" }], frame: { src: "/pages/m/" } }],
  });
  expect(html).toContain(
    `<div class="rv-panel"><div class="rv-panel-items"><span class="rv-rbtn"><span class="rv-glyph">⚙</span><span class="rv-rbtn-label"></span></span></div><div class="rv-panel-frame"><iframe src="/pages/m/" title="Mine"></iframe></div><div class="rv-panel-title">Mine</div></div>`,
  );
});

test("revit.js still loads as the /pages/revit.js classic script", () => {
  // Mirrors classicRevit() in ts/apps/host/src/pages-route.ts.
  const source = readFileSync(new URL("./revit.js", import.meta.url), "utf8");
  const exports = /^export \{([^}]*)\};?\s*$/m;
  expect(source.trimEnd().split("\n").at(-1)).toMatch(exports);
  const context: { rv?: { render: typeof render } } = {};
  runInNewContext(`(() => {\n${source.replace(exports, "globalThis.rv = {$1};")}\n})();`, context);
  expect(context.rv?.render(spec)).toBe(render(spec));
});
