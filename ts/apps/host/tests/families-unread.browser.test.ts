import { openBrowser } from "@pe/browser";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootFamilies, isOpen } from "./families-unread-world.ts";

const shots =
  process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/families-unread");

test("Chromium: Families tells a person which family was not read and why, until a clean read", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const issues = new Map([["Supply Diffuser", [isOpen("Supply Diffuser")]]]);
  const world = await bootFamilies({
    webRoot: webClient,
    names: ["Supply Diffuser", "Return Grille"],
    issues,
  });
  onTestFinished(() => world.close());
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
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

  await world.read();
  await page.send("Page.navigate", { url: `${world.baseUrl}/families?target=${DOC_KEY}` });
  await expect
    .poll(alerts, { timeout: 15_000 })
    .toEqual([
      "1 family was not fully read: Supply Diffuser ('Supply Diffuser' is open in Revit. Close it there, or release it if Pe holds a temporary copy, then try again.)",
    ]);
  await shoot("1-one-open");

  issues.clear();
  await world.read();
  await expect.poll(alerts, { timeout: 15_000 }).toEqual([]);
  expect(await drawn()).toBe(true);
  await shoot("2-clean");
}, 90_000);
