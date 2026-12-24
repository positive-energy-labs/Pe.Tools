import { gestures, openBrowser } from "@pe/browser";
import { routeAddress, subjectCode } from "@pe/host-contracts/agent";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { DOC_KEY } from "./action-host.ts";
import { bootRoomsToDucts } from "./rooms-to-ducts-world.ts";

const shots = join(import.meta.dirname, "../../../../.artifacts/rooms-to-ducts");

test("Chromium: a room's terminals are found and accepted, its airflow is drawn, and a changed report is flagged without changing it", async () => {
  mkdirSync(shots, { recursive: true });
  const host = await bootRoomsToDucts({ webRoot: webClient });
  await host.acceptAirflow(120);
  const browser = await openBrowser({
    mode: "headless",
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  let failed: (() => Promise<void>) | undefined;
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 2200,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const input = gestures(page);
    const shoot = (name: string) => input.shot(join(shots, `${name}.png`));
    failed = async () => void (await shoot("failed"));
    const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    const airflow = () =>
      page.evaluate(
        () =>
          document
            .querySelector<HTMLElement>('section[aria-label="Room airflow"]')
            ?.innerText.replace(/\s+/g, " ") ?? "",
      );
    const drawn = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("svg text")].map((label) => label.textContent).join(" | "),
      );
    const says = (words: string) => expect.poll(airflow, { timeout: 8_000 }).toContain(words);
    const press = (name: string, role: "button" | "radio" = "button") =>
      expect
        .poll(() => input.click({ role, name }), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
    const open = () =>
      page.send("Page.navigate", {
        url:
          host.baseUrl +
          routeAddress("duct-systems").link(
            {
              system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: "SA" })] },
            },
            { target: DOC_KEY },
          ),
      });

    await open();
    await press("Find terminals in each room");
    await says("Kitchen · Level 1 · 120 cfm");
    await shoot("1-offered");
    await press("Accept Kitchen");
    await says("Withdraw");
    await shoot("2-accepted");
    await press("schematic", "radio");
    await expect.poll(drawn, { timeout: 8_000 }).toContain("60 cfm design · 4");
    await shoot("3-schematic");
    expect(await text()).not.toContain("terminal flows");
    expect(await text()).not.toContain("Nothing recorded here yet");

    await host.report(140);
    await open();
    await says("Needs review: the load report changed since 120 cfm was accepted.");
    await says("60 cfm");
    await shoot("4-needs-review");
  } catch (error) {
    await failed?.();
    throw error;
  } finally {
    await browser.close();
    await host.close();
  }
}, 120_000);
