import { gestures, openBrowser } from "@pe/browser";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootFans, FAN, fanWorld } from "./fans-put-back-world.ts";

const shots = join(import.meta.dirname, "../../../../.artifacts/fans-readiness");

test("Chromium: a fan says before Write why its pressure cannot be written, where airflow was read, and accepts several drops as one step", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const world = fanWorld(null, { target: "missing", terminals: [40, 41, 42] });
  const host = await bootFans(world, webClient);
  const browser = await openBrowser({ mode: "headless" });
  let failed: (() => Promise<void>) | undefined;
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    const shoot = async (name: string) => {
      await page.evaluate(() =>
        Promise.all(
          document.getAnimations().map(({ finished }) => finished.catch(() => null)),
        ).then(() => null),
      );
      const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
    };
    failed = () => shoot("failed");
    const input = gestures(page);
    const press = (name: string | RegExp) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
    const says = (words: string) => expect.poll(text, { timeout: 8_000 }).toContain(words);
    const links = (kind: string) =>
      page.evaluate((kind) => {
        const row = [...document.querySelectorAll("[data-blocker]")].find((one) =>
          one.querySelector(`[aria-label="${kind}"]`),
        );
        return [...(row?.querySelectorAll("a") ?? [])].map((a) => new URL(a.href).pathname);
      }, kind);
    await page.send("Page.navigate", {
      url:
        host.baseUrl +
        routeAddress("fans").link(
          { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(`${FAN}#port:0`)] } },
          { target: DOC_KEY },
        ),
    });
    await says(
      "Add 'PE_M_Fan_ExternalStaticPressure' to family 'Fan Coil', or choose a parameter in Settings",
    );
    await says("nothing typed, no load, and 'Revit Flow' is empty");
    expect(await links("write-target")).toContain("/settings");
    expect(await links("no-flow")).toContain("/settings");
    await page.evaluate(() => {
      document.querySelector('[aria-label="write-target"]')?.scrollIntoView({ block: "center" });
      return null;
    });
    await shoot("1-parameter-missing");
    await page.evaluate(() => {
      document.querySelector('[aria-label="no-flow"]')?.scrollIntoView({ block: "center" });
      return null;
    });
    await shoot("2-no-airflow");

    const before = await host.work();
    await press(/^accept all 2 /);
    const drops = async () =>
      Object.values((await host.doc()).terminalDrops as Record<string, { edit?: unknown }>).filter(
        (cell) => cell.edit,
      );
    await expect.poll(async () => (await drops()).length, { timeout: 8_000 }).toBe(2);
    expect(await drops()).toMatchObject([
      { edit: { value: { inWg: 0.03 }, by: "human" } },
      { edit: { value: { inWg: 0.03 }, by: "human" } },
    ]);
    expect((await host.work()).revision).toBe(before.revision + 1);
    await shoot("3-accepted");
    await says(` r${before.revision + 1} `);
    await press(/^Undo /);
    await expect.poll(async () => (await drops()).length, { timeout: 8_000 }).toBe(0);
    await shoot("4-undone");
  } catch (error) {
    await failed?.();
    throw error;
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
