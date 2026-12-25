import assert from "node:assert/strict";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { log, until } from "./crossing-page.ts";

const [origin, target, panels, out] = process.argv.slice(2);
assert(
  origin && target && panels && out,
  "circuit-override.ts <origin> <document key> <panel names> <folder>",
);
const TYPED = "137.25";
const browser = await openBrowser({ mode: "headless" });
const page = await browser.page();
const input = gestures(page);
const field = (label: string) =>
  page.evaluate((name) => {
    const doc = document.querySelector("iframe")?.contentDocument ?? document;
    const found = [...doc.querySelectorAll<HTMLInputElement>("input")].find(
      (box) => box.getAttribute("aria-label") === name,
    );
    return found ? { value: found.value } : null;
  }, label);
const focus = (label: string) =>
  page.evaluate((name) => {
    const doc = document.querySelector("iframe")?.contentDocument ?? document;
    const found = [...doc.querySelectorAll<HTMLElement>("input, button")].find(
      (box) => box.getAttribute("aria-label") === name || box.textContent === name,
    );
    found?.scrollIntoView({ block: "center" });
    found?.focus();
    if (found instanceof HTMLElement && "select" in found) (found as HTMLInputElement).select();
    return !!found;
  }, label);
const kept = async () =>
  JSON.parse(
    await page.evaluate(async () => {
      const framed = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
        pe: { cells(): Promise<{ refresh(): Promise<unknown>; elements(cell: string): unknown }> };
      };
      const cells = await framed.pe.cells();
      await cells.refresh();
      return JSON.stringify(cells.elements("overrides"));
    }),
  ) as { element: string; value: Record<string, string>; by: string }[];
const text = () =>
  page.evaluate(
    () => (document.querySelector("iframe")?.contentDocument ?? document).body?.innerText ?? "",
  );
const open = async () => {
  await page.send("Page.navigate", { url: "about:blank" });
  await page.send("Page.navigate", {
    url: `${origin}/pages/snowdon-circuits--tour/?target=${encodeURIComponent(target)}`,
  });
  await until("the Page opens", async () => !!(await field("Panel names")), 60_000);
};
const readAndSelect = async () => {
  assert(await focus("Panel names"));
  for (const key of panels) await input.press(key);
  assert(await focus("Read circuits"));
  await input.press("Enter");
  await until("circuits of this model", async () => /[1-9]\d* read/.test(await text()), 120_000);
  const picked = await page.evaluate(() => {
    const doc = document.querySelector("iframe")?.contentDocument ?? document;
    const button = [...doc.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      (b.getAttribute("aria-label") ?? "").startsWith("Select "),
    );
    button?.focus();
    return button?.getAttribute("aria-label") ?? null;
  });
  assert(picked, "a circuit row");
  await input.press("Enter");
  await until("the circuit is selected", async () =>
    /Clear circuit overrides|Use measured values/.test(await text()),
  );
};
const lengthLabel = () =>
  page.evaluate(() => {
    const doc = document.querySelector("iframe")?.contentDocument ?? document;
    return (
      [...doc.querySelectorAll("input[type=number]")]
        .map((box) => box.getAttribute("aria-label") ?? "")
        .find((label) => /length/i.test(label)) ?? null
    );
  });
try {
  await page.send("Page.enable");
  await open();
  assert.deepEqual(await kept(), [], "a fresh copy keeps no override");
  await readAndSelect();
  const label = await lengthLabel();
  assert(label, "a length box");
  const measured = (await field(label))!.value;
  assert(await focus(label));
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    modifiers: 2,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    modifiers: 2,
  });
  const began = performance.now();
  for (const key of TYPED) await page.send("Input.dispatchKeyEvent", { type: "char", text: key });
  await input.press("Enter");
  log(`typed ${TYPED.length} keys in ${Math.round(performance.now() - began)} ms`);
  const rows = await until(
    "the override is kept",
    async () => {
      const now = await kept();
      return now.length > 0 && now;
    },
    20_000,
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.value, { length: TYPED }, "the override is saved whole");
  assert.equal((await field(label))!.value, TYPED);
  await input.shot(join(out, "circuit-override-typed.png"));
  log("PASS saved whole");
  await open();
  assert.deepEqual((await kept())[0]?.value, { length: TYPED }, "a reload keeps it");
  const undone = await page.evaluate(async () => {
    const framed = (document.querySelector("iframe")?.contentWindow ?? window) as never as {
      pe: { cells(): Promise<{ undo(): Promise<unknown> }> };
    };
    return JSON.stringify(await (await framed.pe.cells()).undo());
  });
  assert.equal(JSON.parse(undone).ok, true, undone);
  assert.deepEqual(await kept(), [], "one undo takes the whole override back");
  await readAndSelect();
  assert.equal((await field(label))!.value, measured, "the measured length is back");
  log("PASS one undo");
} catch (error) {
  await input.shot(join(out, "circuit-override-failed.png")).catch(() => {});
  log((await text().catch(String)).slice(0, 1500));
  throw error;
} finally {
  await browser.close();
}
