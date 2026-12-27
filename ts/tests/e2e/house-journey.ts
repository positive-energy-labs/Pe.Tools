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
  origin && key && out && step && /^(changes|loads|takeoffs)$/.test(step),
  "usage: house-journey.ts <host origin> <document key> <folder with house-journey.json> <changes|loads|takeoffs>",
);
const target = documentKeySchema.parse(key);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 120_000);
const plan: {
  view: string;
  room: string;
  changes: { changed: number; added: number; removed: number };
  marks: [string, string];
  area: string;
  name: string;
  tag: string;
} = JSON.parse(readFileSync(join(out, "house-journey.json"), "utf8"));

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
  const shoot = (name: string) => input.shot(join(out, `house-${name}.png`));
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, LIMIT);
    } catch (error) {
      await shoot(`${step}-failed`);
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
          const [box, shape] = [svg, svg.querySelector("path")!].map((el) =>
            el.getBoundingClientRect(),
          );
          return (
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
    await open(routeAddress("takeoffs").link({ views: [plan.view] }, { target }));
    await wait("both regions are drawn as shapes", async () => (await shapes(GRID)) >= 2);
    await shoot("takeoffs");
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
        { css, area: plan.area, grid: GRID },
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
    await press("its box is clicked", { role: "checkbox", name: box!.label });
    await wait(
      "the region is chosen",
      async () => (await cell("input[type=checkbox]"))?.checked === true,
    );
    await press("adopt asks first", { role: "button", name: "adopt" });
    await wait("the question names the region", async () =>
      (await textOf("body")).includes("Record these zoning regions"),
    );
    await shoot("adopt-question");
    await press("the adoption is applied", { role: "button", name: "apply" });
    await wait("the page shows it adopted", async () =>
      page.evaluate(
        ({ area, grid }) =>
          [
            ...document.querySelectorAll<HTMLElement>(
              `[role=grid][aria-label="${grid}"] [role=row]`,
            ),
          ].some((row) => row.innerText.includes(area) && /\badopted\b/.test(row.innerText)),
        { area: plan.area, grid: GRID },
      ),
    );
    await shoot("adopted");
  } else {
    await open(routeAddress("rooms").link({ view: plan.view }, { target }));
    await wait(
      "Rooms draws the rooms' shapes",
      async () => (await shapes("Rooms of the house")) > 5,
    );
    await wait("the report side opens", async () => {
      const name = await page.evaluate(
        () =>
          [...document.querySelectorAll("[role=radio], input[type=radio], label")]
            .map((at) => at.getAttribute("aria-label") ?? at.textContent ?? "")
            .find((text) => /report changes \(\d+\)|calculated loads/.test(text)) ?? null,
      );
      return name !== null && (await input.click({ role: "radio", name })).outcome === "done";
    });
    if (step === "changes") {
      const SECTION = 'section[aria-label="Report changes"]';
      await wait("Report changes counts changes, additions and removals", async () => {
        const counts = (await textOf(SECTION)).match(
          /\b(\d+) changed, (\d+) added, (\d+) removed\b/,
        );
        return (
          !!counts &&
          Number(counts[1]) === plan.changes.changed &&
          Number(counts[2]) === plan.changes.added &&
          Number(counts[3]) === plan.changes.removed
        );
      });
      await wait(
        "search for the room in the virtualized report table",
        async () =>
          (await input.type(`${SECTION} input[aria-label="Find a changed room"]`, plan.room))
            .outcome === "done",
      );
      await wait("a changed room is named and flagged", async () =>
        (await textOf(SECTION)).includes(`${plan.room} · needs review`),
      );
      await shoot("changes");
    } else {
      await wait("both kinds of load are shown", async () =>
        (
          await Promise.all(plan.marks.map((mark) => textOf(`section[aria-label="${mark}"]`)))
        ).every((text, index) => text.includes(plan.marks[index]!) && /\d,\d{3}/.test(text)),
      );
      const [imported, calculated] = await page.evaluate(
        (marks) =>
          marks.map((mark) => {
            const side = document.querySelector<HTMLElement>(`section[aria-label="${mark}"]`)!;
            const { borderStyle, color } = getComputedStyle(side.querySelector("p > span")!);
            return { borderStyle, color, left: side.getBoundingClientRect().left };
          }),
        plan.marks,
      );
      assert.deepEqual([imported!.borderStyle, calculated!.borderStyle], ["solid", "dashed"]);
      assert.notEqual(imported!.color, calculated!.color);
      log("PASS the two marks look different");
      await shoot("loads");
    }
  }
} finally {
  await browser.close();
}
