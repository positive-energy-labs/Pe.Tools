import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { openBrowser } from "@pe/browser";
import { routeAddress, subjectCode } from "@pe/host-contracts/agent";
import { log, until } from "./crossing-page.ts";

const [origin, target, system, out, words] = process.argv.slice(2);
assert(
  origin && target && system && out,
  "duct-decision.ts <origin> <document key> <system name> <file without ending> [<words the page must show>]",
);
const browser = await openBrowser({ mode: "headless", viewport: { width: 2200, height: 1100 } });
process.env.CDP_PORT = new URL(browser.info.endpoint).port;
process.env.E2E_WEB = origin;
const { journey, requireRevit } = await import("./cdp.ts");

try {
  await journey("duct-decision", async (page) => {
    const ids = [subjectCode({ keyKind: "system-name", key: system })];
    await page.open(
      origin + routeAddress("duct-systems").link({ system: { kind: "ids", ids } }, { target }),
    );
    await requireRevit(page, 300_000);
    const text = async () => (await page.text()).replace(/[ \t]+/g, " ");
    let last = "";
    await until(
      words ? `the page shows ${words}` : "the page has settled",
      async () => {
        const now = await text();
        const settled = now === last && now.includes(system) && !/Walking the opened/.test(now);
        last = now;
        await sleep(3_000);
        return settled && (!words || now.includes(words));
      },
      300_000,
    ).finally(async () => {
      await page.gestures.shot(`${out}.png`);
      writeFileSync(`${out}.txt`, last);
    });
    log(`PASS ${words || "settled"}`);
  });
} finally {
  await browser.close();
}
