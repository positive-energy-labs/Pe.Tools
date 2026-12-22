// node scripts/layout-proof.ts '<full /duct-systems or /fans Place URL>' [before|after] [width]
// Use a populated Place with a system or fan open. The browser only changes its own dock size.
import assert from "node:assert/strict";
import { appendFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const url = new URL(process.argv[2]);
const fans = url.pathname === "/fans";
assert(fans || url.pathname === "/duct-systems", "Supply a Fans or Duct Systems URL");
assert(url.searchParams.get("place"), "Open a populated Place first and copy its address");
const phase = process.argv[3] ?? "after";
const sizes = [
  [1280, 800],
  [1600, 900],
  [1920, 1080],
  [2400, 1350],
].filter(([width]) => !process.argv[4] || width === Number(process.argv[4]));
assert(sizes.length, "Choose width 1280, 1600, 1920 or 2400");
const output = resolve(import.meta.dirname, "../../../../.artifacts/tmp/layout-proof.jsonl");
await mkdir(resolve(output, ".."), { recursive: true });

const roster = fans ? "calc-roster" : "e-systems";
const support = fans ? "calc-ledger" : "e-inbox";
const picture = fans ? "picture" : "e-picture";
// Headless Edge uses overlay scrollbars and misses a route scroller stealing pane width.
const browser = await chromium.launch({ channel: "msedge", headless: false });
try {
  for (const [width, height] of sizes) {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(url.href);
      await page
        .locator(`[data-teach="${roster}"] :is([role=option], [role=gridcell])`)
        .first()
        .waitFor();
      await page.locator(`[data-teach="${picture}"] [data-model-picture]`).waitFor();
      await page.locator('[data-teach="pea"] iframe').waitFor();
      const record = async (action: string) => {
        await page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
        const panes = await page.evaluate(
          (ids) =>
            Object.fromEntries(
              ids.map((id) => {
                const el = document.querySelector(`[data-teach="${id}"]`);
                if (!el) throw Error(`Missing pane ${id}`);
                const { x, y, width, height } = el.getBoundingClientRect();
                return [id, { x, y, width, height, overflow: el.scrollWidth - el.clientWidth }];
              }),
            ),
          [roster, picture, support, "pea", "workspace"],
        );
        const row = {
          phase,
          route: url.pathname,
          action,
          viewport: page.viewportSize(),
          panes,
          errors,
        };
        await appendFile(output, JSON.stringify(row) + "\n");
        console.log(row);
        assert.deepEqual(errors, []);
        if (phase !== "before") {
          for (const [id, pane] of Object.entries(panes)) {
            assert(pane.width > 0 && pane.height > 0, `${id} disappeared`);
            assert(pane.overflow <= 1, `${id} overflows horizontally`);
          }
          assert(
            panes[picture].width >= 360 && panes[picture].height >= 100,
            "Picture lost its floor",
          );
          assert(panes[roster].width >= 280, "Roster lost its floor");
          assert(panes.pea.width >= 280, "Pea lost its floor");
        }
        return panes;
      };
      await record("opened");
      if (width === 1920 && phase !== "before") {
        const seam = page.locator('[data-teach="workspace"] > div > [role="separator"]');
        await seam.press("ArrowRight");
        const wide = await record("grow-tools");
        await page.setViewportSize({ width: 1280, height: 800 });
        await record("shrink");
        await page.setViewportSize({ width, height });
        const restored = await record("restore");
        assert.equal(restored.pea.width, wide.pea.width);
      }
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
