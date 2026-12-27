import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { PictureCaptures } from "../src/captures-route.ts";
import { captureScratchPageHtml } from "../src/page-capture.ts";
import { pageLibrary } from "../src/pages-route.ts";
import { withPageKey } from "../src/page-publication.ts";

describe("captureScratchPageHtml", () => {
  it("renders a scratch Page with rv and inline SVG into a 2x PNG on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-page-capture-"));
    try {
      const storage = stateTree(dir).directory("captures");
      const captures = new PictureCaptures(storage, () => Date.now());
      const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Test Diagram</title>
    <link rel="stylesheet" href="/pages/revit.css" />
    <script src="/pages/revit.js"></script>
  </head>
  <body style="padding:16px;background:#fff;color:#111">
    <svg width="320" height="80" viewBox="0 0 320 80">
      <rect x="8" y="8" width="120" height="48" fill="#dbeafe" stroke="#1d4ed8" />
      <text x="20" y="38" font-size="14">AHU-1</text>
    </svg>
    <div id="rv-host"></div>
    <script>
      document.getElementById("rv-host").innerHTML = rv.render({
        t: "dialog",
        title: "Mechanical Settings",
        body: [{ t: "label", text: "Duct Sizing" }],
      });
    </script>
  </body>
</html>`;

      const result = await captureScratchPageHtml({
        slug: "test-diagram",
        html,
        origin: "http://127.0.0.1:41999",
        library: (pathname) => pageLibrary(pathname),
        withPageKey,
        captures,
        width: 800,
      });

      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(result.capturePath)).toBe(true);
      expect(result.width).toBe(800);
      expect(result.height).toBeGreaterThanOrEqual(120);
      expect(result.byteSize).toBeGreaterThan(500);
      expect(result.captureUrl).toBe(`http://127.0.0.1:41999/captures/${result.sha256}.png`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses a Page that throws a JavaScript exception during render", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-page-capture-err-"));
    try {
      const storage = stateTree(dir).directory("captures");
      const captures = new PictureCaptures(storage, () => Date.now());
      await expect(
        captureScratchPageHtml({
          slug: "broken-page",
          html: "<!doctype html><html><body><script>throw new Error('boom')</script></body></html>",
          origin: "http://127.0.0.1:41999",
          library: (pathname) => pageLibrary(pathname),
          withPageKey,
          captures,
        }),
      ).rejects.toThrow(/boom/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
