import { gestures, openBrowser } from "@pe/browser";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootFamilies, isOpen } from "./families-unread-world.ts";

const shots =
  process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/families-unread");

const NAMES = [
  "Supply Diffuser",
  "Return Grille",
  "Exhaust Grille",
  "Slot Diffuser",
  "Transfer Grille",
  "Linear Bar Grille",
];
const LINE = "[data-outcome=error] [data-cut]";
const sentence = (names: readonly string[]) =>
  `${names.length === 1 ? "1 family was" : `${names.length} families were`} not fully read: ${names
    .map((name) => `${name} (${isOpen(name).message})`)
    .join("; ")}`;

test("Chromium: Families tells a person which families were not read and why, whole at any width, until a clean read", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const issues = new Map([["Supply Diffuser", [isOpen("Supply Diffuser")]]]);
  const world = await bootFamilies({
    webRoot: webClient,
    names: NAMES,
    issues,
  });
  onTestFinished(() => world.close());
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.enable");
  const input = gestures(page);
  const resize = (width: number) =>
    page.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
  const shoot = async (name: string) => {
    const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
      data: string;
    };
    writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
  };
  const alerts = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-outcome=error]")]
        .filter((line) => line.checkVisibility() && line.getBoundingClientRect().width > 0)
        .map((line) => line.textContent ?? ""),
    );
  const drawn = () =>
    page.evaluate(() => document.querySelector('section[data-teach="families"]') !== null);

  const tableTop = () =>
    page.evaluate(
      () =>
        document.querySelector('section[data-teach="families"] .pe-grid')!.getBoundingClientRect()
          .top,
    );
  const lineHeight = () =>
    page.evaluate(
      (selector) => document.querySelector(selector)!.getBoundingClientRect().height,
      LINE,
    );
  const isCut = () =>
    page.evaluate((selector) => {
      const line = document.querySelector<HTMLElement>(selector)!;
      return line.scrollWidth > line.clientWidth;
    }, LINE);
  const hint = () =>
    page.evaluate(() => {
      const tip = document.querySelector<HTMLElement>("[role=tooltip]:popover-open");
      if (!tip) return null;
      const box = tip.getBoundingClientRect();
      const whole =
        box.left >= 0 &&
        box.top >= 0 &&
        box.right <= innerWidth &&
        box.bottom <= innerHeight &&
        tip.scrollWidth <= tip.clientWidth &&
        tip.scrollHeight <= tip.clientHeight;
      return { text: tip.textContent, whole };
    });
  const leave = async () => {
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    await page.evaluate(() => ((document.activeElement as HTMLElement | null)?.blur(), true));
    await expect.poll(hint).toBeNull();
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...document.querySelectorAll("[role=tooltip]")].some((tip) => tip.checkVisibility()),
        ),
      )
      .toBe(false);
  };
  const settledHint = () =>
    page.evaluate(() => {
      const tip = document.querySelector<HTMLElement>("[role=tooltip]:popover-open");
      return tip && { opacity: getComputedStyle(tip).opacity, moving: tip.getAnimations().length };
    });
  const tabToLine = async () => {
    for (let step = 0; step < 100; step++) {
      await input.press("Tab");
      const there = await page.evaluate(
        (selector) => document.activeElement?.matches(selector) ?? false,
        LINE,
      );
      if (there) return true;
    }
    return false;
  };

  await resize(1600);
  await world.read();
  await page.send("Page.navigate", { url: `${world.baseUrl}/families?target=${DOC_KEY}` });

  const placed: { failed: number; width: number; top: number; line: number }[] = [];

  for (const failed of [1, 5]) {
    const names = NAMES.slice(0, failed);
    for (const name of names) issues.set(name, [isOpen(name)]);
    await world.read();
    const text = sentence(names);
    await expect.poll(alerts, { timeout: 15_000 }).toEqual([text]);
    for (const width of [1600, 900]) {
      await resize(width);
      await leave();
      await shoot(`${failed}-failed-${width}`);
      const cut = await isCut();
      console.log(`[families-unread] failed=${failed} width=${width} cut=${cut}`);
      placed.push({ failed, width, top: await tableTop(), line: await lineHeight() });
      if (width === 900) expect(cut, "the narrow case must test a line that is cut").toBe(true);
      if (!cut) continue;
      expect(await input.hover(LINE)).toMatchObject({ outcome: "done" });
      await expect.poll(hint, { message: "hover" }).toEqual({ text, whole: true });
      await expect
        .poll(settledHint, { message: "the hint is solid" })
        .toEqual({ opacity: "1", moving: 0 });
      await shoot(`${failed}-failed-${width}-open`);
      await leave();
      expect(await tabToLine(), "Tab reaches the line").toBe(true);
      await expect.poll(hint, { message: "keyboard focus" }).toEqual({ text, whole: true });
      await leave();
    }
  }

  await resize(1600);
  issues.clear();
  await world.read();
  await expect.poll(alerts, { timeout: 15_000 }).toEqual([]);
  expect(await drawn()).toBe(true);
  await shoot("clean");
  for (const width of [1600, 900]) {
    await resize(width);
    const clean = await tableTop();
    for (const at of placed.filter((one) => one.width === width)) {
      const pushed = at.top - clean;
      console.log(
        `[families-unread] failed=${at.failed} width=${width} pushed=${pushed} line=${at.line}`,
      );
      expect
        .soft(
          Math.abs(pushed - at.line),
          `${at.failed} failed, ${width} wide: the table moves down ${pushed}px for a line ${at.line}px high`,
        )
        .toBeLessThanOrEqual(4);
    }
  }
}, 120_000);
