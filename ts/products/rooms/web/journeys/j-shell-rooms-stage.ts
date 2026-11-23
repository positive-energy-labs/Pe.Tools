import assert from "node:assert/strict";
import { BOUND, WEB, journey } from "../../../../tests/e2e/cdp.ts";

const plan = 'select[aria-label="Plan"]';

await journey("shell-rooms-stage", async (page, step) => {
  const key = process.env.E2E_TARGET;
  if (!key) throw new Error("PRECONDITION: supply the native roster key as E2E_TARGET");
  const url = new URL("/rooms", WEB);
  url.searchParams.set("target", key);
  await page.send("Page.bringToFront");
  await page.open(url.href);
  await page.until(
    () =>
      page.evaluate(
        ({ selector, key }) =>
          [...document.querySelectorAll(selector)].some(
            (chip) =>
              chip.checkVisibility() &&
              chip.closest("[data-bound-document]")?.getAttribute("data-bound-document") === key,
          ),
        { selector: BOUND, key },
      ),
    "Rooms to bind the owned model",
    90_000,
  );
  const plans = await page.until(
    async () => {
      const options = await page.evaluate(
        (selector) =>
          [...document.querySelectorAll<HTMLOptionElement>(selector + " option")]
            .filter((option) => option.value)
            .map((option) => ({ label: option.label, value: option.value })),
        plan,
      );
      return options.length ? options : null;
    },
    "the native plan roster",
    90_000,
  );
  const hint = process.env.E2E_PLAN;
  const chosen = hint ? plans.find((option) => option.label.includes(hint)) : plans[0];
  assert(chosen, `Plan containing "${hint}" was absent`);
  url.searchParams.set("view", JSON.stringify(chosen.value));
  await page.open(url.href);
  await page.until(
    () =>
      page.evaluate(
        ({ selector, value }) =>
          document.querySelector<HTMLSelectElement>(selector)?.value === value,
        { selector: plan, value: chosen.value },
      ),
    "the addressed plan in the Rooms picker",
    90_000,
  );
  step(`Bound to plan ${chosen.label}.`);

  if (await page.has(/^Start$/)) await page.click(/^Start$/);
  await page.click(/^plan Partition$/i);
  step("Asked Rooms to stage a partition preview without applying it to Revit.");
});
