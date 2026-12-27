import assert from "node:assert/strict";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { openBrowser } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { log, until } from "./crossing-page.ts";

const [origin, target, subject, out, message] = process.argv.slice(2);
assert(
  origin && target && subject && out && message,
  "fans-review-live.ts <origin> <document key> <fan#port> <folder> <message to Pea>, then stage, accept, undo or reject on stdin",
);
const browser = await openBrowser({ mode: "headless", viewport: { width: 1440, height: 1000 } });
process.env.CDP_PORT = new URL(browser.info.endpoint).port;
process.env.E2E_WEB = origin;
const { journey, requireRevit, sendChat } = await import("./cdp.ts");
const REVIEW = `section[aria-label="Pea's values to review"]`;

try {
  await journey("J2-review", async (page) => {
    const { gestures } = page;
    const press = (what: string, on: string | { role: "button"; name: RegExp }) =>
      until(`press ${what}`, async () => (await gestures.click(on)).outcome === "done", 30_000);
    const review = (open: boolean, ms: number) =>
      until(
        open ? "Pea's values to review" : "nothing left to review",
        async () => (await page.count(REVIEW)) > 0 === open,
        ms,
      );
    const steps: Record<string, () => Promise<unknown>> = {
      stage: () => sendChat(page, message).then(() => review(true, 400_000)),
      accept: () =>
        press("Accept", `${REVIEW} button[aria-label^="Accept"]`).then(() => review(false, 30_000)),
      undo: () =>
        press("Undo", { role: "button", name: /^Undo Accept/ }).then(() => review(true, 30_000)),
      reject: () =>
        press("Reject", `${REVIEW} button[aria-label^="Reject"]`).then(() => review(false, 30_000)),
    };
    const ids = [subjectRefCodeSchema.parse(subject)];
    await page.open(origin + routeAddress("fans").link({ fan: { kind: "ids", ids } }, { target }));
    await requireRevit(page, 300_000);
    await until(
      "the Fans page",
      async () => (await page.text()).includes("Velocity limit"),
      120_000,
    );
    log("OPEN");
    for await (const step of createInterface(process.stdin)) {
      await steps[step]!();
      await gestures.shot(join(out, `review-${step}.png`));
      log(`DONE ${step}`);
    }
  });
} finally {
  await browser.close();
}
