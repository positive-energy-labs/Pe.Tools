import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBrowser } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { log } from "./crossing-page.ts";

const [origin, target, out, name, start, message, expectedModel] = process.argv.slice(2);
assert.ok(
  origin && target && out && name && start && message,
  "usage: pea-ask.ts <origin> <document key> <folder> <name> <fan subject | duct-systems> <message> [expected model label]",
);
const FANS = /Velocity limit/;
const normalizeModel = (value: string) =>
  value
    .toLowerCase()
    .replace(/[\s-]+/g, " ")
    .trim();
const matchesModel = (selected: string, expected: string) => {
  const escaped = normalizeModel(expected).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\b)${escaped}(?:$|\\s*[,·(])`).test(normalizeModel(selected));
};
const browser = await openBrowser({ mode: "headless", viewport: { width: 1920, height: 1080 } });
process.env.CDP_PORT = new URL(browser.info.endpoint).port;
process.env.E2E_WEB = origin;
const { journey, requireRevit, sendChat } = await import("./cdp.ts");
try {
  await journey(`pea-ask-${name}`, async (page) => {
    const fansShown = async () => FANS.test(await page.text());
    const onFans = start !== "duct-systems";
    await page.open(
      origin +
        (onFans
          ? routeAddress("fans").link(
              { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(start)] } },
              { target },
            )
          : routeAddress("duct-systems").link({}, { target })),
    );
    await requireRevit(page, 300_000);
    if (onFans) await page.until(fansShown, "the Fans page", 300_000);
    else assert.ok(!(await fansShown()), "the Fans page is open before Pea was asked");
    if (expectedModel) {
      const selected = await page.until(
        () =>
          page.evaluate(
            () =>
              document
                .querySelector<HTMLIFrameElement>("[data-t3-embed] iframe")
                ?.contentDocument?.querySelector("[data-chat-provider-model-picker]")
                ?.getAttribute("aria-label") ?? null,
          ),
        "the Pea composer model",
        30_000,
      );
      assert.ok(
        matchesModel(selected, expectedModel),
        `Expected ${expectedModel} before sending; saw ${selected}`,
      );
      log(`Pea composer uses ${selected}`);
    }
    await sendChat(page, message, 600_000);
    const opened = await page
      .until(fansShown, "the Fans page after the turn", 60_000)
      .catch(() => false);
    await page.gestures.shot(join(out, `${name}.png`));
    writeFileSync(
      join(out, `${name}-page.json`),
      JSON.stringify(
        { fansShown: Boolean(opened), url: await page.url(), text: await page.text() },
        null,
        2,
      ),
    );
    log(`DONE ${name}`);
  });
} finally {
  await browser.close();
}
