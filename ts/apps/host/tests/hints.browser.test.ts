import { gestures, openBrowser } from "@pe/browser";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, jsonReply } from "./action-host.ts";

type Point = { x: number; y: number };

async function open(path: string, ready: string) {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  const host = await bootHost({
    webRoot: webClient,
    exchange: (_session, request) => {
      const { requestId = randomUUID(), key } = JSON.parse(request.body || "{}");
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  onTestFinished(() => host.close());
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  const input = gestures(page);
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.send("Page.navigate", { url: host.baseUrl + path });
  await expect
    .poll(() => page.evaluate((selector) => !!document.querySelector(selector), ready), {
      timeout: 20_000,
    })
    .toBe(true);
  const mouse = (
    type: "mouseMoved" | "mousePressed" | "mouseReleased",
    at: Point,
    pressed = false,
  ) =>
    page.send("Input.dispatchMouseEvent", {
      type,
      ...at,
      button: pressed ? "left" : "none",
      clickCount: pressed ? 1 : 0,
    });
  return {
    page,
    input,
    middle: (selector: string) =>
      page.evaluate((wanted) => {
        const box = document.querySelector(wanted)!.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }, selector),
    async move(from: Point, to: Point, steps = 8) {
      for (let step = 1; step <= steps; step++)
        await mouse("mouseMoved", {
          x: from.x + ((to.x - from.x) * step) / steps,
          y: from.y + ((to.y - from.y) * step) / steps,
        });
    },
    async press(at: Point) {
      await mouse("mousePressed", at, true);
      await mouse("mouseReleased", at, true);
    },
    hint: () =>
      page.evaluate(() => {
        const tip = document.querySelector("[popover=hint]:popover-open");
        if (!tip) return null;
        const { x, y, width, height } = tip.getBoundingClientRect();
        const middle = { x: x + width / 2, y: y + height / 2 };
        const takesPointer = tip.contains(document.elementFromPoint(middle.x, middle.y));
        return { text: tip.textContent, x, y, width, height, middle, takesPointer };
      }),
  };
}

test("Chromium: one click reaches the grid cell under a hint that an arrow key opened, and the grid keeps the keyboard", async () => {
  const { page, input, middle, move, press, hint } = await open(
    "/settings",
    '[data-grid-cell="3:1"][data-hint]',
  );
  const focused = () =>
    page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.gridCell ?? null);
  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await expect.poll(focused).toBe("0:1");
  const below = await middle('[data-grid-cell="2:1"]');
  await move(await middle('[data-grid-cell="0:1"]'), below);
  await input.press("ArrowDown");
  await expect.poll(focused).toBe("1:1");
  await expect
    .poll(async () => {
      const tip = await hint();
      return (
        !!tip &&
        below.x > tip.x &&
        below.x < tip.x + tip.width &&
        below.y > tip.y &&
        below.y < tip.y + tip.height
      );
    })
    .toBe(true);
  await press(below);
  await expect.poll(hint).toBeNull();
  expect(await focused()).toBe("2:1");
  await input.press("ArrowDown");
  await expect.poll(focused).toBe("3:1");
}, 60_000);

const triggers = [
  ["button[aria-label=hinted]", "a short word"],
  ['[data-hint="a hint on a span"]', "a hint on a span"],
  ['rect[data-hint="a hint on a mark"]', "a hint on a mark"],
] as const;
const away = { x: 700, y: 5 };

async function openHints() {
  const s = await open("/design-system", "button[aria-label=hinted]");
  await s.page.evaluate(() => {
    const span = document.querySelector('[data-hint="a hint on a span"]')!;
    span.insertAdjacentHTML(
      "afterend",
      '<svg width="24" height="24"><rect width="24" height="24" tabindex="0" data-hint="a hint on a mark" /></svg>',
    );
    span.scrollIntoView({ block: "center" });
    return true;
  });
  return {
    ...s,
    async tabTo(trigger: string) {
      await s.page.evaluate((selector) => {
        const stops = [
          ...document.querySelectorAll<HTMLElement>("button, a[href], input, [tabindex='0']"),
        ];
        stops[stops.indexOf(document.querySelector(selector)!) - 1]!.focus({ preventScroll: true });
        return true;
      }, trigger);
      await s.input.press("Tab");
    },
    async leave() {
      await s.move({ x: away.x - 1, y: away.y }, away);
      await s.page.evaluate(() => {
        (document.activeElement as HTMLElement).blur();
        return true;
      });
      await expect.poll(s.hint).toBeNull();
    },
    async staysOpenInside(from: Point, text: string, when: string) {
      const tip = await s.hint();
      expect.soft(tip, when).toMatchObject({ text });
      if (tip) await s.move(from, tip.middle);
      await new Promise((done) => setTimeout(done, 600));
      expect.soft(await s.hint(), when).toMatchObject({ text, takesPointer: true });
    },
  };
}

test("Chromium: a hint the pointer opened stays open under the pointer, also after the keyboard opened the same one", async () => {
  const { middle, move, hint, tabTo, leave, staysOpenInside } = await openHints();
  for (const [trigger, text] of triggers) {
    const at = await middle(trigger);
    const byPointer = async (when: string) => {
      await move(away, at);
      await expect.poll(hint, { message: when }).toMatchObject({ text, takesPointer: true });
      await staysOpenInside(at, text, when);
      await leave();
    };
    await byPointer(`${text}, first`);
    await tabTo(trigger);
    await expect.poll(hint, { message: text }).toMatchObject({ text, takesPointer: false });
    await leave();
    await byPointer(`${text}, after the keyboard`);
  }
}, 60_000);

test("Chromium: a hint the keyboard opened stays open under the pointer once the pointer has reached its trigger", async () => {
  const { middle, move, hint, tabTo, leave, staysOpenInside } = await openHints();
  for (const [trigger, text] of triggers)
    for (const [how, steps] of [
      ["in one movement", 1],
      ["in steps", 8],
    ] as const) {
      const when = `${text}, ${how}`;
      const at = await middle(trigger);
      await tabTo(trigger);
      await expect.poll(hint, { message: when }).toMatchObject({ text, takesPointer: false });
      await move(away, at, steps);
      await staysOpenInside(at, text, when);
      await leave();
    }
}, 60_000);

test("Chromium: a trigger the layout moves under or away from a resting pointer is reached only when the pointer moves onto it", async () => {
  const { page, input, middle, move, hint, tabTo, leave, staysOpenInside } = await openHints();
  for (const [trigger, text] of triggers) {
    const home = await middle(trigger);
    const rest = { x: home.x, y: home.y + 200 };
    const shift = (top: string) =>
      page.evaluate(
        ({ selector, by }) => {
          const found = document.querySelector(selector)!;
          const box = (found.closest("svg") ?? found) as HTMLElement;
          box.style.cssText = by && `position: relative; z-index: 1; top: ${by}`;
          return true;
        },
        { selector: trigger, by: top },
      );
    const hovered = () =>
      page.evaluate((selector) => document.querySelector(selector)!.matches(":hover"), trigger);
    await move(away, rest);
    await shift("200px");
    await expect.poll(hovered).toBe(true);
    await tabTo(trigger);
    await expect.poll(hint, { message: text }).toMatchObject({ text });
    expect.soft(await hint(), `${text}, at rest`).toMatchObject({ takesPointer: false });
    const nudged = { x: rest.x + 2, y: rest.y };
    await move(rest, nudged, 1);
    await staysOpenInside(nudged, text, `${text}, after a nudge`);
    await shift("");
    await leave();

    await move(away, home);
    await expect.poll(hint, { message: text }).toMatchObject({ text, takesPointer: true });
    await input.press("Escape");
    await expect.poll(hint).toBeNull();
    await shift("200px");
    await expect.poll(hovered).toBe(false);
    await tabTo(trigger);
    await expect
      .poll(hint, { message: `${text}, moved away from the pointer` })
      .toMatchObject({ text, takesPointer: false });
    await shift("");
    await leave();
  }
}, 60_000);
