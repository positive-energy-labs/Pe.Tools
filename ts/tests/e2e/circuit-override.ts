import assert from "node:assert/strict";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { log, until } from "./crossing-page.ts";

const [origin, target, panels, out] = process.argv.slice(2);
const windowless = process.env.E2E_WINDOWLESS === "1";
const needsWindow = async (run: () => Promise<unknown>): Promise<void> => {
  if (!windowless) {
    await run();
    return;
  }
  try {
    await run();
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    if (!/Open it in a Revit window and try again/.test(said)) throw error;
    log(`REFUSED (expected) without a Revit window: ${said.slice(0, 200)}`);
    return;
  }
  throw new Error("Revit has no window for this model, and the Page did not say so");
};
assert(
  origin && target && panels && out,
  "circuit-override.ts <origin> <document key> <panel names> <folder>",
);

type StepState = "passed" | "failed" | "skipped";
const DEFAULT_TYPED = "137.25";
const ALT_TYPED = "142.5";
const POD = "snowdon-circuits";

const browser = await openBrowser({ mode: "headless" });
const states = new Map<string, StepState>();
const failures: string[] = [];

try {
  const page = await browser.page();
  await page.send("Page.enable");
  const input = gestures(page);

  const step = async (name: string, needs: readonly string[], run: () => Promise<void>) => {
    const missing = needs.filter((need) => states.get(need) !== "passed");
    if (missing.length > 0) {
      states.set(name, "skipped");
      log(`SKIP ${POD}: ${name} (needs ${missing.join(", ")})`);
      return false;
    }
    try {
      await run();
      states.set(name, "passed");
      log(`PASS ${POD}: ${name}`);
      return true;
    } catch (error) {
      states.set(name, "failed");
      const why = error instanceof Error ? error.message : String(error);
      await input.shot(join(out, `circuit-override-${name}-failed.png`)).catch(() => {});
      failures.push(`${POD}: ${name}: ${why}`);
      log(`FAIL ${POD}: ${name}: ${why}`);
      return false;
    }
  };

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
      if (!found) return false;
      found.scrollIntoView({ block: "center" });
      found.focus();
      if ("select" in found && typeof (found as HTMLInputElement).select === "function") {
        (found as HTMLInputElement).select();
      }
      return true;
    }, label);

  const pressLabeledButton = async (label: string) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const armed = await page.evaluate((name) => {
        const win = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
          __peClicked?: boolean;
        };
        const doc = win.document;
        const found = [...doc.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.getAttribute("aria-label") === name || button.textContent === name,
        );
        if (!found || found.disabled) return false;
        win.__peClicked = false;
        found.addEventListener(
          "click",
          () => {
            win.__peClicked = true;
          },
          { once: true, capture: true },
        );
        found.scrollIntoView({ block: "center" });
        found.focus();
        return true;
      }, label);
      if (!armed) {
        if (attempt === 2) throw new Error(`button '${label}' not found or disabled`);
        await new Promise((done) => setTimeout(done, 100));
        continue;
      }
      await input.press("Enter");
      const clicked = await page.evaluate(() => {
        const win = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
          __peClicked?: boolean;
        };
        return win.__peClicked === true;
      });
      if (clicked) return;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`button '${label}' did not receive click on Enter`);
  };

  const kept = async () =>
    JSON.parse(
      await page.evaluate(async () => {
        type CellsApi = {
          refresh(): Promise<unknown>;
          elements(cell: string): unknown;
          undo(): Promise<unknown>;
        };
        const framed = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
          pe: { cells(): Promise<CellsApi> };
          __rehearseCells?: Promise<CellsApi>;
        };
        const cells = await (framed.__rehearseCells ??= framed.pe.cells());
        await cells.refresh();
        return JSON.stringify(cells.elements("overrides"));
      }),
    ) as { element: string; value: Record<string, string>; by: string }[];

  const snapshot = () =>
    page.evaluate(() => {
      const doc = document.querySelector("iframe")?.contentDocument ?? document;
      const busy = doc.querySelector<HTMLElement>('p[role="status"]')?.textContent?.trim() ?? "";
      const alerts = [...doc.querySelectorAll<HTMLElement>('[role="alert"]')]
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean);
      const fieldAlerts = [...doc.querySelectorAll<HTMLElement>('span[role="alert"]')]
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean);
      const app = doc.querySelector<HTMLElement>("#app");
      const bootError =
        app && app.childElementCount === 0 && app.textContent?.trim() ? app.textContent.trim() : "";
      const text = doc.body?.innerText ?? "";
      return { busy, alerts, fieldAlerts, bootError, text };
    });

  const open = async () => {
    await page.send("Page.navigate", { url: "about:blank" });
    await page.send("Page.navigate", {
      url: `${origin}/pages/snowdon-circuits--tour/?target=${encodeURIComponent(target)}`,
    });
    await until(
      "the Page opens",
      async () => {
        const state = await snapshot();
        if (state.bootError) throw new Error(state.bootError);
        return !!(await field("Panel names"));
      },
      60_000,
    );
  };

  const readCircuits = async () => {
    assert(await focus("Panel names"), "Panel names box not found");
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
    await input.press("Backspace");
    for (const key of panels) await input.press(key);
    assert.equal(
      (await field("Panel names"))?.value,
      panels,
      "Panel names input did not hold text",
    );
    await pressLabeledButton("Read circuits");
    await until(
      "circuits of this model",
      async () => {
        const state = await snapshot();
        if (state.busy === "Reading circuits") return false;
        if (state.alerts.length > 0) throw new Error(state.alerts.join("; "));
        if (/[1-9]\d* read/.test(state.text)) return true;
        if (/\b0 read\b/.test(state.text) && state.busy === "") {
          throw new Error(`Read circuits returned 0 circuits for panels '${panels}'`);
        }
        return false;
      },
      120_000,
    );
  };

  const selectCircuit = async (preferredTitle?: string) => {
    const picked = await page.evaluate((wantedTitle) => {
      const win = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
        __peClicked?: boolean;
      };
      const doc = win.document;
      const rows = [
        ...doc.querySelectorAll<HTMLTableRowElement>(
          'table[aria-label="Electrical circuits"] tbody tr',
        ),
      ];
      const match = wantedTitle
        ? rows.find((row) => !!row.querySelector(`span[title="${wantedTitle}"]`))
        : rows[0];
      const button =
        match?.querySelector<HTMLButtonElement>("button") ??
        [...doc.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
          (b.getAttribute("aria-label") ?? "").startsWith("Select "),
        );
      if (!button) return null;
      const title =
        button.closest("tr")?.querySelector<HTMLElement>('span[title^="Circuit element "]')
          ?.title ?? null;
      win.__peClicked = false;
      button.addEventListener(
        "click",
        () => {
          win.__peClicked = true;
        },
        { once: true, capture: true },
      );
      button.scrollIntoView({ block: "center" });
      button.focus();
      return { label: button.getAttribute("aria-label") ?? "", title };
    }, preferredTitle ?? null);
    assert(picked, preferredTitle ? `circuit row ${preferredTitle} not found` : "a circuit row");
    await input.press("Enter");
    const clicked = await page.evaluate(() => {
      const win = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
        __peClicked?: boolean;
      };
      return win.__peClicked === true;
    });
    assert(clicked, `circuit row '${picked.label}' did not receive click on Enter`);
    await until(
      "the circuit is selected",
      async () => /Clear circuit overrides|Use measured values/.test((await snapshot()).text),
      30_000,
    );
    return picked;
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

  let pickedTitle: string | undefined;
  let label = "";
  let measured = "";
  let typed = DEFAULT_TYPED;

  await step("open", [], open);

  await step("fresh-copy", ["open"], async () => {
    assert.deepEqual(await kept(), [], "a fresh copy keeps no override");
  });

  await step("read-circuits", ["open"], readCircuits);

  await step("select-circuit", ["read-circuits"], async () => {
    const picked = await selectCircuit();
    pickedTitle = picked.title ?? undefined;
    const foundLabel = await lengthLabel();
    assert(foundLabel, "a length box");
    label = foundLabel;
    measured = (await field(label))!.value;
    typed = measured === DEFAULT_TYPED ? ALT_TYPED : DEFAULT_TYPED;
  });

  await step("highlight-circuit", ["select-circuit"], () =>
    needsWindow(async () => {
      await until(
        "circuit highlight settles",
        async () => {
          const state = await snapshot();
          if (state.busy === "Highlighting circuit") return false;
          if (state.alerts.length > 0) throw new Error(state.alerts.join("; "));
          return true;
        },
        60_000,
      );
    }),
  );

  await step("type-override", ["select-circuit", "fresh-copy"], async () => {
    assert(await focus(label), `length box '${label}' not found`);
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
    for (const key of typed) await page.send("Input.dispatchKeyEvent", { type: "char", text: key });
    await input.press("Enter");
    log(`typed ${typed.length} keys in ${Math.round(performance.now() - began)} ms`);
    const rows = await until(
      "the override is kept",
      async () => {
        const state = await snapshot();
        if (state.fieldAlerts.length > 0) throw new Error(state.fieldAlerts.join("; "));
        const now = await kept();
        return now.length > 0 && now;
      },
      20_000,
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.value, { length: typed }, "the override is saved whole");
    assert.equal((await field(label))!.value, typed);
    await input.shot(join(out, "circuit-override-typed.png")).catch(() => {});
  });

  await step("reload-kept", ["type-override"], async () => {
    await open();
    assert.deepEqual((await kept())[0]?.value, { length: typed }, "a reload keeps it");
  });

  await step("undo", ["reload-kept"], async () => {
    const undone = await page.evaluate(async () => {
      type CellsApi = { undo(): Promise<unknown> };
      const framed = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
        pe: { cells(): Promise<CellsApi> };
        __rehearseCells?: Promise<CellsApi>;
      };
      const cells = await (framed.__rehearseCells ??= framed.pe.cells());
      return JSON.stringify(await cells.undo());
    });
    assert.equal(JSON.parse(undone).ok, true, undone);
    assert.deepEqual(await kept(), [], "one undo takes the whole override back");
  });

  await step("verify-measured-restored", ["undo"], async () => {
    await readCircuits();
    await selectCircuit(pickedTitle);
    assert.equal((await field(label))!.value, measured, "the measured length is back");
  });
} finally {
  await browser.close();
}

if (failures.length > 0) {
  log(`FAILED STEPS (${failures.length}):`);
  for (const line of failures) log(`  - ${line}`);
  process.exit(1);
}
