import assert from "node:assert/strict";
import { join } from "node:path";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { log, until } from "./crossing-page.ts";

const [origin, target, out, onlyPod] = process.argv.slice(2);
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
assert.ok(
  origin && target && out,
  "usage: pod-examples.ts <host origin> <document key> <folder> [pod]",
);

type PodId = "document-profiler" | "snowdon-ducts";
type StepState = "passed" | "failed" | "skipped";

const ALL_PODS: readonly PodId[] = ["document-profiler", "snowdon-ducts"];
if (onlyPod !== undefined) {
  assert.ok(
    ALL_PODS.includes(onlyPod as PodId),
    `unknown pod '${onlyPod}'; expected one of ${ALL_PODS.join(", ")}`,
  );
}
const selectedPods: readonly PodId[] = onlyPod ? [onlyPod as PodId] : ALL_PODS;

const slug = (name: string) => name.replace(/[^a-z0-9-]+/gi, "-").toLowerCase();

const makeRunner = (pod: PodId, page: BrowserPage, input: ReturnType<typeof gestures>) => {
  const states = new Map<string, StepState>();
  const failures: string[] = [];

  const step = async (name: string, needs: readonly string[], run: () => Promise<void>) => {
    const missing = needs.filter((need) => states.get(need) !== "passed");
    if (missing.length > 0) {
      states.set(name, "skipped");
      log(`SKIP ${pod}: ${name} (needs ${missing.join(", ")})`);
      return false;
    }
    try {
      await run();
      states.set(name, "passed");
      log(`PASS ${pod}: ${name}`);
      return true;
    } catch (error) {
      states.set(name, "failed");
      const why = error instanceof Error ? error.message : String(error);
      await input.shot(join(out, `${pod}-${slug(name)}-failed.png`)).catch(() => {});
      failures.push(`${pod}: ${name}: ${why}`);
      log(`FAIL ${pod}: ${name}: ${why}`);
      return false;
    }
  };

  const inspect = (selector: string) =>
    page.evaluate((where) => {
      const doc = document.querySelector("iframe")?.contentDocument ?? document;
      const found = doc.querySelector<HTMLElement>(where);
      const tag = found?.tagName ?? "";
      const value =
        found && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")
          ? (found as HTMLInputElement).value
          : null;
      const disabled =
        found && "disabled" in found ? Boolean((found as HTMLButtonElement).disabled) : false;
      const imgReady =
        found && tag === "IMG"
          ? (found as HTMLImageElement).complete && (found as HTMLImageElement).naturalWidth > 0
          : false;
      const refusal = doc.querySelector("#pe-refusal")?.textContent?.trim() ?? "";
      const kept = doc.querySelector("#kept")?.textContent?.trim() ?? "";
      const status = doc.querySelector("#status")?.textContent?.trim() ?? "";
      return {
        there: !!found,
        value,
        disabled,
        imgReady,
        text: found?.textContent?.trim() ?? "",
        refusal,
        kept,
        status,
      };
    }, selector);

  const focusElement = (selector: string) =>
    page.evaluate((where) => {
      const doc = document.querySelector("iframe")?.contentDocument ?? document;
      const found = doc.querySelector<HTMLElement>(where);
      if (!found) return { ok: false, reason: `element ${where} not found` };
      if ("disabled" in found && (found as HTMLButtonElement).disabled) {
        return { ok: false, reason: `element ${where} is disabled` };
      }
      found.scrollIntoView({ block: "center" });
      found.focus();
      if ("select" in found && typeof (found as HTMLInputElement).select === "function") {
        (found as HTMLInputElement).select();
      }
      return { ok: true, reason: "" };
    }, selector);

  const pressButton = async (selector: string) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const armed = await page.evaluate((where) => {
        const win = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
          __peClicked?: boolean;
        };
        const doc = win.document;
        const found = doc.querySelector<HTMLElement>(where);
        if (!found) return { ok: false, reason: `button ${where} not found` };
        if ("disabled" in found && (found as HTMLButtonElement).disabled) {
          return { ok: false, reason: `button ${where} is disabled` };
        }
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
        return { ok: true, reason: "" };
      }, selector);
      if (!armed.ok) {
        if (attempt === 2) throw new Error(armed.reason);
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
    throw new Error(`button ${selector} did not receive click on Enter`);
  };

  const cellValue = async (cell: string) =>
    JSON.parse(
      await page.evaluate(async (name) => {
        type Cells = {
          refresh(): Promise<unknown>;
          get(id: string): { value: unknown; by: string } | undefined;
        };
        const framed = (document.querySelector("iframe")?.contentWindow ?? window) as Window & {
          pe: { cells(): Promise<Cells> };
          __journeyCells?: Promise<Cells>;
        };
        const cells = await (framed.__journeyCells ??= framed.pe.cells());
        await cells.refresh();
        return JSON.stringify(cells.get(name) ?? null);
      }, cell),
    ) as { value: unknown; by: string } | null;

  const openPage = async (pageName: string, readyBox: string) => {
    await page.send("Page.navigate", { url: "about:blank" });
    await page.send("Page.navigate", {
      url: `${origin}/pages/${pod}--${pageName}/?target=${encodeURIComponent(target)}`,
    });
    await until(
      `${pod} opens`,
      async () => {
        const state = await inspect(`${readyBox}:not(:disabled)`);
        if (state.refusal) throw new Error(state.refusal);
        if (/could not be read/i.test(state.kept)) throw new Error(state.kept);
        return state.there;
      },
      60_000,
    );
  };

  const typeAndSave = async (box: string, cell: string, typed: string, expected: unknown) => {
    const focused = await focusElement(box);
    if (!focused.ok) throw new Error(focused.reason);
    for (const key of typed) await input.press(key);
    await input.press("Tab");
    await until(
      `${pod} saves ${cell}`,
      async () => {
        const state = await inspect(box);
        if (state.kept) throw new Error(state.kept);
        const stored = await cellValue(cell);
        return stored !== null && stored.value === expected;
      },
      30_000,
    );
  };

  return { step, inspect, focusElement, pressButton, openPage, typeAndSave, failures };
};

const runDocumentProfiler = async (page: BrowserPage, input: ReturnType<typeof gestures>) => {
  const runner = makeRunner("document-profiler", page, input);
  const box = '[data-cell="maxElements"]';
  const typed = "2000";

  await runner.step("open", [], () => runner.openPage("profile", box));

  await runner.step("fresh-copy", ["open"], async () => {
    const before = (await runner.inspect(box)).value;
    assert.equal(before, "", `the model already keeps ${before}; use a fresh copy`);
  });

  await runner.step("type-maxElements", ["fresh-copy"], () =>
    runner.typeAndSave(box, "maxElements", typed, 2000),
  );

  const runProfilerScript = async (slot: string, expectTable: boolean) => {
    const button = `button[data-run="${slot}"]`;
    const statusSel = `#status-${slot}`;
    const resultSel = `#result-${slot}`;
    await runner.pressButton(button);
    await until(
      `${button} settles`,
      async () => {
        const state = await page.evaluate(
          ({ btn, st, res, table }) => {
            const doc = document.querySelector("iframe")?.contentDocument ?? document;
            const b = doc.querySelector<HTMLButtonElement>(btn);
            const s = doc.querySelector<HTMLElement>(st);
            const r = doc.querySelector<HTMLElement>(res);
            const statusText = s?.textContent?.trim() ?? "";
            const alarm = s?.classList.contains("alarm") ?? false;
            const refusal = doc.querySelector("#pe-refusal")?.textContent?.trim() ?? "";
            const refused = [...(r?.querySelectorAll(".caution") ?? [])]
              .map((el) => el.textContent?.trim() ?? "")
              .find((line) => line.startsWith("Refused:"));
            const hasResult = table ? !!r?.querySelector("table td") : !!r?.querySelector("p");
            return {
              busy: !!b?.disabled || statusText === "Running in Revit.",
              statusText,
              alarm,
              refusal,
              refused: refused ?? "",
              hasResult,
              resultText: r?.textContent?.trim() ?? "",
            };
          },
          { btn: button, st: statusSel, res: resultSel, table: expectTable },
        );
        if (state.alarm) throw new Error(state.statusText || `${button} failed`);
        if (state.refusal) throw new Error(state.refusal);
        if (state.refused) throw new Error(state.refused);
        if (state.busy) return false;
        if (state.statusText) throw new Error(state.statusText);
        if (!state.hasResult) {
          throw new Error(
            `${button} produced no ${expectTable ? "table rows" : "summary"} (${state.resultText.slice(0, 200)})`,
          );
        }
        return true;
      },
      180_000,
    );
  };

  await runner.step("read-plans", ["open"], () =>
    runProfilerScript("src-MechanicalPlanCensus-cs", false),
  );

  await runner.step("read-profile", ["open"], () => runProfilerScript("src-Profile-cs", true));

  await input.shot(join(out, "document-profiler-read.png")).catch(() => {});

  await runner.step("reload-kept", ["type-maxElements"], async () => {
    await runner.openPage("profile", box);
    await until(
      "the typed value is kept over a reload",
      async () => (await runner.inspect(box)).value === typed,
      30_000,
    );
  });

  await runner.step("undo", ["reload-kept"], async () => {
    await runner.pressButton("#undo");
    await until(
      "undo takes it back",
      async () => {
        const state = await runner.inspect(box);
        if (state.kept) throw new Error(state.kept);
        return state.value === "";
      },
      30_000,
    );
    await input.shot(join(out, "document-profiler-undone.png")).catch(() => {});
  });

  return runner.failures;
};

const runSnowdonDucts = async (page: BrowserPage, input: ReturnType<typeof gestures>) => {
  const runner = makeRunner("snowdon-ducts", page, input);
  const box = "#note";
  const typed = "Checked on the copy";

  await runner.step("open", [], () => runner.openPage("tour", box));

  await runner.step("fresh-copy", ["open"], async () => {
    const before = (await runner.inspect(box)).value;
    assert.equal(before, "", `the model already keeps ${before}; use a fresh copy`);
  });

  await runner.step("type-note", ["fresh-copy"], () =>
    runner.typeAndSave(box, "note", typed, typed),
  );

  const waitBusy = async (busyLabel: string, verify: () => Promise<boolean>) => {
    await until(
      `${busyLabel} finishes`,
      async () => {
        const state = await runner.inspect("#status");
        if (state.refusal) throw new Error(state.refusal);
        if (state.status === `${busyLabel}...`) return false;
        if (state.status) throw new Error(state.status);
        return verify();
      },
      180_000,
    );
  };

  await runner.step("census", ["open"], async () => {
    await runner.pressButton("#census");
    await waitBusy("Reading census", async () => {
      const pick = await runner.inspect("#systems button.pick");
      if (!pick.there) {
        const systems = await runner.inspect("#systems");
        throw new Error(`census listed no duct systems (${systems.text.slice(0, 200)})`);
      }
      return true;
    });
  });

  await runner.step("pick-system", ["census"], async () => {
    await runner.pressButton("#systems button.pick");
    await until(
      "#inspect enables",
      async () => (await runner.inspect("#inspect:not(:disabled)")).there,
      15_000,
    );
  });

  await runner.step("inspect", ["pick-system"], async () => {
    await runner.pressButton("#inspect");
    await waitBusy("Inspecting", async () => {
      const table = await runner.inspect("#run table");
      if (!table.there) {
        const runText = (await runner.inspect("#run")).text;
        throw new Error(`inspect produced no run table (${runText.slice(0, 200)})`);
      }
      return true;
    });
  });

  await runner.step("show", ["inspect"], async () => {
    const btn = await runner.inspect("#show");
    if (!btn.there || btn.disabled) {
      throw new Error("inspect returned 0 fittings, so #show is disabled");
    }
    await runner.pressButton("#show");
    await needsWindow(() => waitBusy("Showing", async () => true));
  });

  await runner.step("capture", ["inspect"], async () => {
    const btn = await runner.inspect("#capture");
    if (!btn.there || btn.disabled) {
      throw new Error("inspect returned 0 fittings, so #capture is disabled");
    }
    await runner.pressButton("#capture");
    await waitBusy("Capturing", async () => {
      const img = await runner.inspect("#picture img");
      if (!img.there) {
        const pic = await runner.inspect("#picture");
        throw new Error(`capture produced no image (${pic.text.slice(0, 200)})`);
      }
      return img.imgReady;
    });
  });

  await input.shot(join(out, "snowdon-ducts-read.png")).catch(() => {});

  await runner.step("reload-kept", ["type-note"], async () => {
    await runner.openPage("tour", box);
    await until(
      "the typed note is kept over a reload",
      async () => (await runner.inspect(box)).value === typed,
      30_000,
    );
  });

  await runner.step("undo", ["reload-kept"], async () => {
    await runner.pressButton("#undo");
    await until(
      "undo takes it back",
      async () => {
        const state = await runner.inspect(box);
        if (state.kept) throw new Error(state.kept);
        return state.value === "";
      },
      30_000,
    );
    await input.shot(join(out, "snowdon-ducts-undone.png")).catch(() => {});
  });

  return runner.failures;
};

const browser = await openBrowser({ mode: "headless" });
const allFailures: string[] = [];
try {
  for (const pod of selectedPods) {
    const page = await browser.page();
    await page.send("Page.enable");
    const input = gestures(page);
    const failures =
      pod === "document-profiler"
        ? await runDocumentProfiler(page, input)
        : await runSnowdonDucts(page, input);
    allFailures.push(...failures);
  }
} finally {
  await browser.close();
}

if (allFailures.length > 0) {
  log(`FAILED STEPS (${allFailures.length}):`);
  for (const line of allFailures) log(`  - ${line}`);
  process.exit(1);
}
