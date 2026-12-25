import { gestures, openBrowser } from "@pe/browser";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootFans, FAN, fanWorld } from "./fans-put-back-world.ts";

const shots = join(import.meta.dirname, "../../../../.artifacts/fans-put-back");

test("Chromium: Fans says what can be put back before Write, puts one value back, and shows both values for the one changed by hand", async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const world = fanWorld();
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
    await page.send("Page.navigate", {
      url: `${host.baseUrl}/fans?target=${encodeURIComponent(DOC_KEY)}`,
    });
    const input = gestures(page);
    const press = (name: string | RegExp) =>
      expect
        .poll(() => input.click({ role: "button", name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
    const says = (words: string) => expect.poll(text, { timeout: 8_000 }).toContain(words);

    await press("Put back");
    await says("no written fan values to put back");
    await shoot("0-nothing-written");
    await input.press("Escape");

    await host.stageFlow(120);
    await says(" r1 ");
    await press("Write to Revit");
    await says(
      "You can put back 2 parameter values later. Pe cannot put back: drops written on a connector.",
    );
    await shoot("1-before-apply");
    await press("apply");
    await says("Revit warned: Elements have duplicate 'Mark' values.");
    await shoot("2-written-with-warning");

    world.held["equipment-flow"] = 95;
    await press("Put back");
    await says("On the type: changes every fan of this type.");
    await shoot("3-list");
    await press("Put back FC-1 · #77 PE_M_Fan_ExternalStaticPressure");
    await says("Put back to 0.1 in-wg.");
    await press("Put back FC-1 · #100 Observed flow");
    await says("Not put back: FC-1 · #100 · Observed flow why A value goes back only");
    await says("Pe wrote 120 CFM; Revit now has 95 CFM. Nothing was written.");
    await shoot("4-one-back-one-refused");
    await page.send("Page.navigate", {
      url:
        host.baseUrl +
        routeAddress("fans").link(
          { fan: { kind: "ids", ids: [subjectRefCodeSchema.parse(`${FAN}#port:0`)] } },
          { target: DOC_KEY },
        ),
    });
    await says("Velocity limit supply");
    expect((await text()).split("Put back")).toHaveLength(2);
    expect(world.held).toEqual({ equipment: 0.1, "equipment-flow": 95 });
  } catch (error) {
    await failed?.();
    throw error;
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
