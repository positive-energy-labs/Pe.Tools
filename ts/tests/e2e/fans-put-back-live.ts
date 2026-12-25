import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openBrowser } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { log, until } from "./crossing-page.ts";

const [origin, target, out, mode, ...args] = process.argv.slice(2);
assert(
  origin && target && out && (mode === "visible" || mode === "headless"),
  "fans-put-back-live.ts <origin> <document key> <folder> <visible|headless> [<browser flag>...]",
);
const browser = await openBrowser({
  mode,
  args,
  ...(mode === "headless" && { viewport: { width: 1440, height: 1000 } }),
});
process.env.CDP_PORT = new URL(browser.info.endpoint).port;
process.env.E2E_WEB = origin;
const { journey, requireRevit, sendChat } = await import("./cdp.ts");
const REVIEW = `section[aria-label="Pea's values to review"]`;
const FOREVER = 12 * 3_600_000;

try {
  await journey("J2-live", async (page) => {
    const { gestures } = page;
    const asked = async (name: string): Promise<Record<string, string>> => {
      const file = join(out, `${name}.json`);
      await until(`${name}.json`, async () => existsSync(file), FOREVER);
      return JSON.parse(readFileSync(file, "utf8"));
    };
    const done = async (name: string, said: unknown = null) => {
      await gestures.shot(join(out, `${name}.png`));
      writeFileSync(join(out, `${name}.txt`), await page.text());
      log(`DONE ${JSON.stringify({ step: name, said })}`);
    };
    const press = (name: string | RegExp) =>
      until(
        `press ${name}`,
        async () => (await gestures.click({ role: "button", name })).outcome === "done",
        30_000,
      );
    const says = (words: string | RegExp, ms = 120_000) =>
      until(
        `the page says ${words}`,
        async () => {
          const text = (await page.text()).replace(/\s+/g, " ");
          return typeof words === "string" ? text.includes(words) && words : words.exec(text)?.[0];
        },
        ms,
      );

    const { uniqueId, port } = await asked("open");
    const ids = [subjectRefCodeSchema.parse(`UniqueId:${uniqueId}#port:${port}`)];
    await page.open(origin + routeAddress("fans").link({ fan: { kind: "ids", ids } }, { target }));
    await requireRevit(page, 300_000);
    await says(/Velocity limit/, 300_000);
    await done("open");

    const { message } = await asked("pea");
    if (message) await sendChat(page, message);
    await until("Pea's values to review", async () => (await page.count(REVIEW)) > 0, 400_000);
    await done("pea", await page.textOf(REVIEW));

    await asked("accept");
    await until(
      "press Accept",
      async () =>
        (await gestures.click(`${REVIEW} button[aria-label^="Accept"]`)).outcome === "done",
      30_000,
    );
    await until("nothing left to review", async () => (await page.count(REVIEW)) === 0, 30_000);
    await done("accept");

    await asked("plan");
    await press("Write to Revit");
    const plan = await says(/You can put back \d+ parameter values? later\./, 180_000);
    await done("plan", plan);

    await asked("apply");
    await press("apply");
    await until("the write to end", async () => !(await page.has(/^apply$/)), 180_000);
    await sleep(1_000);
    await done("apply");
    await gestures.press("Escape");

    const first = await asked("back");
    await press("Put back");
    await press(first.button!);
    await done("back", await says(/Put back to [^.]+(\.\d+)?[^.]*\./));

    const second = await asked("refuse");
    if ((await gestures.click({ role: "button", name: second.button! })).outcome !== "done") {
      await press("Put back");
      await press(second.button!);
    }
    await done(
      "refuse",
      await says(/Pe wrote .{1,80}; Revit now has .{1,80} Nothing was written\./),
    );

    await asked("close");
  });
} finally {
  await browser.close();
}
