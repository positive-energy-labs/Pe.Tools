import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBrowser } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { log, until } from "./crossing-page.ts";

const [origin, target, out] = process.argv.slice(2);
assert(
  origin && target && out,
  "fans-look.ts <origin> <document key> <folder with fans-look.json>",
);
const looks = JSON.parse(readFileSync(join(out, "fans-look.json"), "utf8")) as Record<
  string,
  string
>;
const browser = await openBrowser({ mode: "headless", viewport: { width: 1600, height: 1100 } });
process.env.CDP_PORT = new URL(browser.info.endpoint).port;
process.env.E2E_WEB = origin;
const { journey, requireRevit } = await import("./cdp.ts");

try {
  await journey("fans-look", async (page) => {
    for (const [kind, code] of Object.entries(looks)) {
      const ids = [subjectRefCodeSchema.parse(code)];
      await page.open(
        origin + routeAddress("fans").link({ fan: { kind: "ids", ids } }, { target }),
      );
      await requireRevit(page, 300_000);
      let last = "";
      await until(
        `the page settles on ${kind}`,
        async () => {
          const text = await page.text();
          const same = /Velocity limit/.test(text) && text === last;
          last = text;
          return same;
        },
        120_000,
      );
      await page.gestures.shot(join(out, `fans-look-${kind}.png`));
      writeFileSync(join(out, `fans-look-${kind}.txt`), last);
      log(`LOOKED ${kind}`);
    }
  });
} finally {
  await browser.close();
}
