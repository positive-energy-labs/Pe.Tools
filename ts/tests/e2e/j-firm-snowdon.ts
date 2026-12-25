import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { log, until } from "./crossing-page.ts";

const [origin, key, out, step] = process.argv.slice(2);
assert.ok(
  origin && key && out && step && /^(configure-settings|verify-ui)$/.test(step),
  "usage: j-firm-snowdon.ts <host origin> <document key> <folder with j-firm-snowdon.json> <configure-settings|verify-ui>",
);
const target = documentKeySchema.parse(key);
const LIMIT = Number(process.env.E2E_WAIT_MS ?? 180_000);
const VALUE = '[role="gridcell"][aria-colindex="2"]';
const plan = JSON.parse(readFileSync(join(out, "j-firm-snowdon.json"), "utf8")) as {
  parameters?: {
    fanFlow: string;
    terminalFlow: string;
    terminalDrop?: string;
    label: string;
    requiredEsp: string;
  };
  fanCode?: string;
  fanMark?: string;
};

const lookRow = (page: BrowserPage, label: string) =>
  page.evaluate((name) => {
    const scroller = document.querySelector<HTMLElement>(
      '[role="grid"][aria-label="Sheet cells"] [data-scroll]',
    );
    const drawn = [...(scroller?.querySelectorAll<HTMLElement>("[data-sheet-cell]") ?? [])];
    if (!scroller || !drawn.length) return null;
    const pane = scroller.getBoundingClientRect();
    const middle = { x: pane.x + pane.width / 2, y: pane.y + scroller.clientHeight / 2 };
    const row = drawn.find((at) => at.dataset.sheetCell === name);
    const box = row?.getBoundingClientRect();
    const y = box && box.y + box.height / 2;
    return {
      middle,
      step: scroller.clientHeight / 2,
      top: scroller.scrollTop,
      atTop: scroller.scrollTop < 1,
      atEnd: scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 1,
      above: y !== undefined && y < middle.y,
      seen: y !== undefined && !!row?.contains(document.elementFromPoint(middle.x, y)),
      drawn: drawn.map((at) => at.dataset.sheetCell!),
    };
  }, label);

const wheelToSetting = async (page: BrowserPage, label: string) => {
  await page.send("Page.bringToFront");
  await until("Settings grid has rows", async () => (await lookRow(page, label)) !== null, LIMIT);
  let passedEnd = false;
  for (;;) {
    const now = (await lookRow(page, label))!;
    if (now.seen) return;
    passedEnd ||= now.atEnd;
    const up = passedEnd || now.above;
    if (up && now.atTop)
      throw new Error(
        `Wheeled Settings grid without finding "${label}"; visible: ${now.drawn.join(", ")}`,
      );
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      ...now.middle,
      deltaX: 0,
      deltaY: up ? -now.step : now.step,
    });
    let last = now.top;
    await until(
      `wheel moves grid toward ${label}`,
      async () => {
        const before = last;
        last = (await lookRow(page, label))!.top;
        return last !== now.top && last === before;
      },
      15_000,
    );
  }
};

const browser = await openBrowser({
  mode: "headless",
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const runtimeErrors: string[] = [];
try {
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  page.subscribe(({ method, params }) => {
    if (method === "Runtime.exceptionThrown")
      runtimeErrors.push(
        JSON.stringify(
          (params as { exceptionDetails?: { exception?: { description?: string } } })
            .exceptionDetails?.exception?.description ?? params,
        ),
      );
  });
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 1100,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const bodyText = () => page.evaluate(() => document.body?.innerText.replace(/\s+/g, " ") ?? "");
  const assertNoPe = (where: string, text: string) => {
    const idx = text.indexOf("PE_");
    assert.equal(
      idx,
      -1,
      `Found forbidden "PE_" in ${where}: ${text.slice(Math.max(0, idx - 30), idx + 50)}`,
    );
  };
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, LIMIT);
    } catch (error) {
      await input.shot(join(out, `j-firm-snowdon-${step}-failed.png`));
      throw new Error(`${what}. The page says: ${(await bodyText()).slice(0, 1500)}`, {
        cause: error,
      });
    }
    log(`PASS ${what}`);
  };

  if (step === "configure-settings") {
    assert.ok(plan.parameters, "parameters required for configure-settings");
    await page.send("Page.navigate", {
      url: `${origin}/settings?target=${encodeURIComponent(target)}`,
    });
    await wait("Settings page loads", async () => (await bodyText()).includes("Design friction"));

    await wait("Setting owner has ducts", async () =>
      page.evaluate(() => {
        const select = document.querySelector<HTMLSelectElement>(
          'select[aria-label="Setting owner"]',
        );
        return !!select && [...select.options].some((o) => o.value === "ducts");
      }),
    );
    const chosenOwner = await page.evaluate(
      () =>
        document.querySelector<HTMLSelectElement>('select[aria-label="Setting owner"]')?.value ??
        null,
    );
    if (chosenOwner !== "ducts") {
      await input.click('select[aria-label="Setting owner"]');
      await input.press("d");
      await input.press("Enter");
    }
    await wait("Setting owner is ducts", async () =>
      page.evaluate(
        () =>
          document.querySelector<HTMLSelectElement>('select[aria-label="Setting owner"]')?.value ===
          "ducts",
      ),
    );

    const firmChoice = 'fieldset[aria-label="Setting tier"] label:nth-of-type(3) input';
    await wait("Setting tier is firm", async () => {
      await input.click(firmChoice);
      return page.evaluate(
        (selector) => !!document.querySelector<HTMLInputElement>(selector)?.checked,
        firmChoice,
      );
    });

    const typeSetting = async (label: string, words: string) => {
      if (!words) return;
      const selector = `[data-sheet-cell="${label}"] ${VALUE}`;
      const editor = `${selector} input`;
      await wheelToSetting(page, label);
      const draft = () =>
        page.evaluate((sel) => {
          const field = document.querySelector<HTMLInputElement>(sel);
          return field && !field.readOnly && document.activeElement === field ? field.value : null;
        }, editor);
      await wait(`open ${label} for editing`, async () => {
        if ((await draft()) !== null) return true;
        const first = await input.press(words[0]!, { target: selector });
        return first.outcome === "done" && (await draft()) !== null;
      }).catch(async (error) => {
        const cell = await page.evaluate((sel) => {
          const at = document.querySelector<HTMLElement>(sel);
          return {
            hint: at?.dataset.hint ?? null,
            focused: document.activeElement?.tagName ?? null,
          };
        }, selector);
        throw new Error(`${label} editor did not open: ${JSON.stringify(cell)}`, { cause: error });
      });
      assert.equal(await draft(), words[0], `${label} begins with the first keystroke`);
      if (words.length > 1) await page.send("Input.insertText", { text: words.slice(1) });
      await wait(`type ${words} into ${label}`, async () => (await draft()) === words);
      await input.press("Enter");
      await wait(`${label} staged`, async () =>
        page.evaluate(
          (sel) => document.querySelector<HTMLElement>(sel)?.dataset.staged === "human",
          selector,
        ),
      );
    };

    await typeSetting("fanFlow slot", plan.parameters.fanFlow);
    await typeSetting("terminalFlow slot", plan.parameters.terminalFlow);
    if (plan.parameters.terminalDrop)
      await typeSetting("terminalDrop slot", plan.parameters.terminalDrop);
    await typeSetting("Equipment label", plan.parameters.label);
    if (plan.parameters.requiredEsp)
      await typeSetting("requiredEsp slot (empty writes nowhere)", plan.parameters.requiredEsp);

    await wait(
      "Save ducts settings at firm",
      async () =>
        (await input.click('[aria-label="Save ducts settings at firm"]')).outcome === "done",
    );
    await wait("staged cells clear after save", async () =>
      page.evaluate(
        (sel) => !document.querySelector<HTMLElement>(sel)?.dataset.staged,
        `[data-sheet-cell="fanFlow slot"] ${VALUE}`,
      ),
    );
    const settingsText = await bodyText();
    assertNoPe("Settings page", settingsText);
    await input.shot(join(out, "j-firm-snowdon-settings.png"));
  } else {
    assert.ok(plan.fanCode, "fanCode required for verify-ui");
    const ids = [subjectRefCodeSchema.parse(plan.fanCode)];
    await page.send("Page.navigate", {
      url: origin + routeAddress("fans").link({ fan: { kind: "ids", ids } }, { target }),
    });
    let last = "";
    await wait(`Fans page settles on ${plan.fanMark ?? "fan"}`, async () => {
      const text = await bodyText();
      const ready = /required ESP/i.test(text) && text === last;
      last = text;
      return ready;
    });
    assertNoPe("/fans page", last);
    await input.shot(join(out, "j-firm-snowdon.png"));
    writeFileSync(join(out, "j-firm-snowdon-fans.txt"), last);

    await page.send("Page.navigate", {
      url: origin + routeAddress("duct-systems").link({}, { target }),
    });
    let ductsLast = "";
    await wait("Ducts page settles", async () => {
      const text = await bodyText();
      const ready = text.length > 40 && !/Loading\b/i.test(text) && text === ductsLast;
      ductsLast = text;
      return ready;
    });
    assertNoPe("/duct-systems page", ductsLast);
    writeFileSync(join(out, "j-firm-snowdon-ducts.txt"), ductsLast);
  }
  assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join("; ")}`);
} finally {
  await browser.close();
}
