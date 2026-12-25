import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { routeAddress } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { log, until } from "./crossing-page.ts";

const [origin, key, out] = process.argv.slice(2);
assert.ok(
  origin && key && out,
  "usage: j-loads.ts <host origin> <document key> <folder with j-loads.json>",
);
const target = documentKeySchema.parse(key);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 120_000);
const plan: {
  view: string;
  marks: [string, string];
  importedFile: string;
  calculatedFile: string;
  importedHeat: string;
  calculatedHeat: string;
} = JSON.parse(readFileSync(join(out, "j-loads.json"), "utf8"));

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
      await shoot("j-loads-failed");
      throw new Error(`${what}. The page says: ${(await textOf("body")).slice(0, 1500)}`, {
        cause: error,
      });
    }
    log(`PASS ${what}`);
  };

  await page.send("Page.navigate", {
    url: origin + routeAddress("rooms").link({ view: plan.view }, { target }),
  });

  await wait("calculated loads switcher opens", async () => {
    const name = await page.evaluate(
      () =>
        [...document.querySelectorAll("[role=radio], input[type=radio], label")]
          .map((at) => at.getAttribute("aria-label") ?? at.textContent ?? "")
          .find((text) => /calculated loads/.test(text)) ?? null,
    );
    return name !== null && (await input.click({ role: "radio", name })).outcome === "done";
  });

  await wait("both imported and calculated loads render with their totals", async () => {
    const [importedText, calculatedText] = await Promise.all(
      plan.marks.map((mark) => textOf(`section[aria-label="${mark}"]`)),
    );
    return (
      importedText.includes(plan.marks[0]) &&
      importedText.includes(plan.importedFile) &&
      importedText.includes(plan.importedHeat) &&
      calculatedText.includes(plan.marks[1]) &&
      calculatedText.includes(plan.calculatedFile) &&
      calculatedText.includes(plan.calculatedHeat)
    );
  });

  const [importedText, calculatedText] = await Promise.all(
    plan.marks.map((mark) => textOf(`section[aria-label="${mark}"]`)),
  );
  assert.ok(
    !importedText.includes("not ACCA approved"),
    `imported section leaked calculated notice: ${importedText}`,
  );
  assert.ok(
    !calculatedText.includes(plan.marks[0]),
    `calculated section leaked imported mark: ${calculatedText}`,
  );
  assert.ok(
    !importedText.includes(plan.calculatedHeat),
    `imported section leaked calculated heat ${plan.calculatedHeat}: ${importedText}`,
  );
  assert.ok(
    !calculatedText.includes(plan.importedHeat),
    `calculated section leaked imported heat ${plan.importedHeat}: ${calculatedText}`,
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
  log("PASS imported and calculated loads are visually and numerically separated");
  await shoot("j-loads-compare");
} finally {
  await browser.close();
}
