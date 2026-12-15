// Drive the real built Pe desk and P3. No model calls, settings writes or Revit required.
// node ts/apps/web/scripts/pea-proof.ts http://127.0.0.1:<checkout port>
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const origin = new URL(process.argv[2]!).origin;
const browser = await chromium.launch({
  ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  headless: true,
});
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/pea");
  const pane = page.frameLocator('iframe[title="Pea"]');
  const search = pane.getByRole("button", { name: "Search conversations" });
  await search.waitFor();
  assert.equal(await page.getByText("Full T3", { exact: false }).count(), 0);
  const deskColor = await page.locator("body").evaluate((el) => getComputedStyle(el).color);
  assert.equal(
    await pane.locator("[data-pea-part=head]").evaluate((el) => getComputedStyle(el).color),
    deskColor,
  );
  await pane.getByRole("button", { name: "Toggle main sidebar" }).click();
  await pane.getByRole("navigation", { name: "Conversation history" }).waitFor();
  await page.keyboard.press("Escape");
  await search.click();
  await pane.getByText("Pea settings", { exact: true }).waitFor();
  await page.keyboard.type("worktree");
  await pane.getByText("No matches", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await pane.getByRole("link", { name: "Pea settings" }).click();
  const tabs = pane.getByRole("navigation", { name: "Settings", exact: true });
  await tabs.waitFor();
  assert.deepEqual(await tabs.getByRole("link").allTextContents(), ["Chat", "Voice", "Providers"]);
  for (const tab of ["Voice", "Providers"]) {
    const link = tabs.getByRole("link", { name: tab });
    await link.click();
    await tabs.locator('a[aria-current="page"]').filter({ hasText: tab }).waitFor();
  }
  const frame = page.frames().find((candidate) => candidate.name() === "pe-conversation");
  assert(frame);
  await frame.goto(origin + "/_t3/settings/worktrees");
  await frame.waitForURL("**/_t3/settings/chat");
  await tabs.waitFor();
  assert.deepEqual(errors, []);
  console.log("Pea passed theme, history, search, settings and direct navigation checks.");
} finally {
  await browser.close();
}
