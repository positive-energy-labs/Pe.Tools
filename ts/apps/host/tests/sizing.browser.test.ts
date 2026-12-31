import { gestures, openBrowser } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { houseChoice, MANUAL_J_OPT_IN_ENV } from "@pe/loads/contract/calculated-loads";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { tables } from "../../../products/loads/domain/src/made-up-tables.fixture.ts";
import { house as twoRooms } from "../../../products/loads/domain/src/two-room-house.fixture.ts";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { reportSystem } from "./rooms-house-world.ts";
import { bootSizing, LOADS, type Placed } from "./sizing-world.ts";

const shots = process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/sizing");

test("Chromium: Sizing matches a unit, names a short load without calling anything a pass, records a choice, and asks again after a revised report", async () => {
  const prevManualJ = process.env[MANUAL_J_OPT_IN_ENV];
  process.env[MANUAL_J_OPT_IN_ENV] = "1";
  try {
    const owner = join(webClient, "pe-web-build.json");
    expect(
      existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
      `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
    ).toBe(resolveDesktopHostConfig().serviceName);
    mkdirSync(shots, { recursive: true });
    const placed: Placed[] = [];
    const host = await bootSizing({ webRoot: webClient, placed });
    const settings = join(host.isolatedRoot, "shared-drive", "Software", "Pe.Tools", "Settings");
    mkdirSync(settings, { recursive: true });
    writeFileSync(
      join(settings, "loads.json"),
      JSON.stringify({ manualJTables: host.file("tables.json", JSON.stringify(tables)) }),
    );
    const housePath = host.file(
      "made-up-house.json",
      JSON.stringify({
        ...twoRooms,
        systems: twoRooms.systems.map((system) => ({ ...system, id: "31", name: "AHU-1" })),
        zones: twoRooms.zones.map((zone) => ({ ...zone, systemId: "31" })),
        ventilation: [],
      }),
    );
    const { source } = JSON.parse((await host.call("loads.calculated", { path: housePath })).text);
    await host.act("decisions.record", { decision: houseChoice(source, housePath), saw: [] });
    const cutSheet = host.file("made-up-cut-sheet.txt", "Model MX-24. Made-up capacities.");

    const browser = await openBrowser({ mode: "headless" });
    let failed: (() => Promise<void>) | undefined;
    try {
      const page = await browser.page();
      await page.send("Page.enable");
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 1600,
        height: 1200,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
      const shoot = async (name: string) => {
        const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
          data: string;
        };
        writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
      };
      failed = () => shoot("failed");
      const input = gestures(page);
      const press = (name: string | RegExp) =>
        expect.poll(() => input.click({ role: "button", name })).toMatchObject({ outcome: "done" });
      const says = (words: string) => expect.poll(text).toContain(words);
      const type = async (name: string, value: string) => {
        await expect
          .poll(() => input.click({ role: "textbox", name }))
          .toMatchObject({ outcome: "done" });
        await page.evaluate(() => {
          (document.activeElement as HTMLInputElement).select();
          return true;
        });
        await page.send("Input.insertText", { text: value });
        await input.press("Enter");
      };
      const toned = (tone: string) =>
        page.evaluate(
          (tone) =>
            [
              ...document.querySelectorAll(
                `section:is([aria-label="Units"], [aria-label="AHU-1"]) [data-tone=${tone}]`,
              ),
            ].map((el) => el.textContent ?? ""),
          tone,
        );
      const open = (unit?: string) =>
        page.send("Page.navigate", {
          url:
            host.baseUrl +
            routeAddress("sizing").link(
              unit ? { unit: { kind: "ids", ids: [subjectRefCodeSchema.parse(unit)] } } : {},
              { target: DOC_KEY },
            ),
        });

      await open();
      await says("Place the unit in Revit, then match it.");
      await says("Loads from made-up.r10 · Imported (RHVAC)");
      await shoot("1-no-unit-placed");

      placed.push(
        { id: "unit-a", mark: "AHU-1", family: "Made Up Air Handler" },
        { id: "unit-b", mark: "HEAD-7", family: "Made Up Ductless Head" },
      );
      await host.documentChanged(2);
      await open("UniqueId:unit-a");
      await press("Use 1 AHU-1, which this unit's mark names");
      await press("Record this match");
      await expect
        .poll(async () => (await host.unit("AHU-1")).match)
        .toMatchObject({ staged: null, role: "indoor" });
      await says("Needs capacity. Enter this unit's capacity at design conditions");
      for (const [name, value] of [
        ["Model", "MX-24"],
        ["Sensible capacity", "19,000"],
        ["Latent capacity", "2,100"],
        ["Heating capacity", "26000"],
      ] as const)
        await type(`${name} of AHU-1`, value);
      await says("Needs a source. Attach the cut sheet page these capacities came from.");
      await says("Calculated (Manual J — not ACCA approved), for comparison only:");
      await says("106%");
      expect(await text()).not.toMatch(/\bpass|within your limits|\bOK\b/i);
      expect(await toned("done")).toEqual([]);
      expect(await toned("caution")).toEqual([]);
      await shoot("2-neutral-without-limits");

      await type("Latent capacity of AHU-1", "1500");
      await says("Short by 500 Btu/h");
      expect(await toned("caution")).toContain("Short by 500 Btu/h");
      expect(await toned("done")).toEqual([]);
      const applied = await page.evaluate(() => {
        const row = document.querySelector("section table tbody tr")!;
        const pane = document.querySelector('section[aria-label="AHU-1"]')!;
        return {
          line: getComputedStyle(row).borderTopWidth,
          align: getComputedStyle(row.children[1]!).textAlign,
          gap: parseFloat(getComputedStyle(pane).rowGap) > 0,
        };
      });
      expect(applied).toEqual({ line: "1px", align: "end", gap: true });
      await shoot("3-latent-short");

      await type("Cut sheet file of AHU-1", cutSheet);
      await type("Cut sheet page of AHU-1", "3");
      await press("Record this choice");
      await expect
        .poll(async () => await host.unit("AHU-1"))
        .toMatchObject({ recorded: { model: "MX-24" }, choice: { staged: {} } });
      await says("Recorded: MX-24, by ana@firm");
      await says("from made-up-cut-sheet.txt, page 3 for capacity");
      await shoot("4-recorded");

      await host.report("revised.r10", host.ROOMS, [
        reportSystem(31, 1, { ...LOADS, CalculatedCoolingSensibleLoadAverage: 20_000 }),
        reportSystem(32, 2, LOADS),
      ]);
      await says(
        "The load report changed after this choice was recorded. The choice was not changed.",
      );
      await says("average sensible load: 18,000 → 20,000");
      await says("Look at this choice again");
      await shoot("5-report-changed");
      await press("Keep this choice");
      await expect
        .poll(async () => (await host.unit("AHU-1")).state)
        .toBe("Sensible short by 1,000");
      await expect.poll(text).not.toContain("Look at this choice again");
      await press("Withdraw");
      await expect.poll(async () => (await host.unit("AHU-1")).recorded).toBeNull();
      failed = undefined;
    } finally {
      await failed?.();
      await browser.close();
      await host.close();
    }
  } finally {
    if (prevManualJ === undefined) delete process.env[MANUAL_J_OPT_IN_ENV];
    else process.env[MANUAL_J_OPT_IN_ENV] = prevManualJ;
  }
}, 180_000);
