import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gestures, openBrowser, type GestureTarget } from "@pe/browser";
import { routeAddress } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { log, until } from "./crossing-page.ts";

const [origin, key, out, step] = process.argv.slice(2);
assert.ok(
  origin && key && out && step && /^(takeoffs|compare)$/.test(step),
  "usage: j-takeoffs-compare.ts <host origin> <document key> <folder with j-takeoffs-compare.json> <takeoffs|compare>",
);
const target = documentKeySchema.parse(key);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 120_000);
const plan: {
  view: string;
  uniqueId?: string;
  area?: string;
  name?: string;
  tag?: string;
  changedRoom?: string;
  addedRoom?: string;
  unchangedRoom?: string;
  wasCfm?: string;
  nowCfm?: string;
  summary?: string;
} = JSON.parse(readFileSync(join(out, "j-takeoffs-compare.json"), "utf8"));

const browser = await openBrowser({
  mode: "headless",
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1800,
    height: 1200,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const textOf = (css: string) =>
    page.evaluate(
      (at) => document.querySelector<HTMLElement>(at)?.innerText.replace(/\s+/g, " ") ?? "",
      css,
    );
  const shoot = (name: string) => input.shot(join(out, `${name}.png`));
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, LIMIT);
    } catch (error) {
      await shoot(`j-takeoffs-compare-${step}-failed`);
      throw new Error(`${what}. The page says: ${(await textOf("body")).slice(0, 1500)}`, {
        cause: error,
      });
    }
    log(`PASS ${what}`);
  };
  const press = (what: string, at: GestureTarget) =>
    wait(what, async () => (await input.click(at)).outcome === "done");
  const open = (url: string) => page.send("Page.navigate", { url: origin + url });
  const shapes = (label: string) =>
    page.evaluate(
      (name) =>
        [
          ...document.querySelectorAll(`[role=grid][aria-label="${name}"] svg[data-room-shape]`),
        ].filter((svg) => {
          const path = svg.querySelector("path");
          if (!path) return false;
          const [box, shape] = [svg, path].map((el) => el.getBoundingClientRect());
          return (
            shape!.width > 4 &&
            shape!.height > 4 &&
            shape!.left >= box!.left - 1 &&
            shape!.right <= box!.right + 1 &&
            shape!.top >= box!.top - 1 &&
            shape!.bottom <= box!.bottom + 1
          );
        }).length,
      label,
    );

  if (step === "takeoffs") {
    const GRID = "Regions on the chosen plans";
    assert.ok(plan.area && plan.name && plan.tag && plan.uniqueId, "missing takeoffs plan fields");
    await open(routeAddress("takeoffs").link({ views: [plan.view] }, { target }));
    await wait(
      "at least two non-empty room shape SVG thumbnails render in @pe/ui/list",
      async () => (await shapes(GRID)) >= 2,
    );
    const cell = (css: string) =>
      page.evaluate(
        ({ css, area, grid }) => {
          const row = [
            ...document.querySelectorAll<HTMLElement>(
              `[role=grid][aria-label="${grid}"] [role=row]`,
            ),
          ].find((at) => at.innerText.split("\n").some((line) => line.trim() === area));
          const found = row?.querySelector<HTMLInputElement>(css);
          found?.scrollIntoView({ block: "center" });
          found?.focus();
          found?.select();
          return found
            ? { checked: found.checked, value: found.value, label: found.ariaLabel ?? "" }
            : null;
        },
        { css, area: plan.area!, grid: GRID },
      );
    const type = async (css: string, text: string) => {
      assert.ok(await cell(css), `no ${css} in the row of ${plan.area}`);
      await page.send("Input.insertText", { text });
      await sleep(500);
      await input.press("Tab");
      await wait(
        `the page keeps ${text}`,
        async () =>
          (await page.evaluate((at) => document.activeElement?.matches(at) ?? false, css)) ===
            false && (await cell(css))?.value === text,
      );
    };
    await type("input[aria-label^='Name of ']", plan.name);
    await type("input[aria-label^='System tag of ']", plan.tag);
    const box = await cell("input[type=checkbox]");
    assert.equal(box?.checked, false, "chosen already");
    await press("region checkbox is clicked", { role: "checkbox", name: box!.label });
    await wait(
      "the region is checked",
      async () => (await cell("input[type=checkbox]"))?.checked === true,
    );
    await press("adopt asks for confirmation", { role: "button", name: "adopt" });
    await wait("adopt preview names the region and its UniqueId", async () => {
      const body = await textOf("body");
      return body.includes("Record these zoning regions") && body.includes(plan.uniqueId!);
    });
    await press("adoption is applied", { role: "button", name: "apply" });
    await wait("the page shows the region adopted", async () =>
      page.evaluate(
        ({ area, grid }) =>
          [
            ...document.querySelectorAll<HTMLElement>(
              `[role=grid][aria-label="${grid}"] [role=row]`,
            ),
          ].some((row) => row.innerText.includes(area) && /\badopted\b/.test(row.innerText)),
        { area: plan.area!, grid: GRID },
      ),
    );
    await shoot("j-takeoffs-adopted");
  } else {
    assert.ok(
      plan.changedRoom &&
        plan.addedRoom &&
        plan.unchangedRoom &&
        plan.wasCfm &&
        plan.nowCfm &&
        plan.summary,
      "missing compare plan fields",
    );
    await open(routeAddress("rooms").link({ view: plan.view }, { target }));
    await wait(
      "Rooms renders non-empty room shape SVG thumbnails",
      async () => (await shapes("Rooms of the house")) >= 2,
    );
    await wait("report changes switcher opens", async () => {
      const name = await page.evaluate(
        () =>
          [...document.querySelectorAll("[role=radio], input[type=radio], label")]
            .map((at) => at.getAttribute("aria-label") ?? at.textContent ?? "")
            .find((text) => /report changes \(\d+\)/.test(text)) ?? null,
      );
      return name !== null && (await input.click({ role: "radio", name })).outcome === "done";
    });
    const SECTION = 'section[aria-label="Report changes"]';
    await wait("Report changes renders summary, changed room, and added room", async () => {
      const text = await textOf(SECTION);
      return (
        text.includes(plan.summary!) &&
        text.includes(`${plan.changedRoom} · needs review`) &&
        text.includes(plan.wasCfm!) &&
        text.includes(plan.nowCfm!) &&
        text.includes(plan.addedRoom!) &&
        text.includes("added")
      );
    });
    const tableText = await textOf(`${SECTION} [role=grid]`);
    assert.ok(
      !tableText.includes(plan.unchangedRoom),
      `unchanged room ${plan.unchangedRoom} should not appear in Report changes table: ${tableText}`,
    );
    log("PASS report-revision diff shows exact changed and added rooms only");
    await shoot("j-takeoffs-compare");
  }
} finally {
  await browser.close();
}
