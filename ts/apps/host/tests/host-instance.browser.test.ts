import { openBrowser } from "@pe/browser";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { startHostInstance } from "../scripts/host-instance.ts";

test("a Host instance serves the built app to a browser that opens its address", async () => {
  const host = await startHostInstance();
  onTestFinished(host.stop);
  const browser = await openBrowser({ mode: "headless", home: join(host.paths.root, "browser") });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.navigate", { url: `${host.url}/` });
  await expect
    .poll(() => page.evaluate(() => document.body.innerText), { timeout: 60_000 })
    .toContain("No Revit window found");
});
