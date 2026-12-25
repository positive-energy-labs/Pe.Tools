import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { log, until } from "./crossing-page.ts";

const STEPS =
  /^(record-and-apply|unflagged|flagged|after-host-restart|after-revit-restart|second-model|control-pod|apply-for-undo|undo)$/;
const [origin, target, out, step, extra] = process.argv.slice(2);
assert.ok(
  origin && target && out && step && STEPS.test(step),
  "usage: hydronic.ts <host origin> <document key or -> <folder> <step> [extra]",
);

type PipeRecord = {
  system: string;
  systemName: string;
  element: string;
  row: number;
  pipe: string;
  now: number;
  next: number;
};

type RecordedEntry = {
  element: string;
  value: number;
  by?: string;
  why?: string;
  review: { state: string; changes?: { field: string }[]; reason?: string } | null;
};

type RecordedAnswer = {
  ok: boolean;
  values?: RecordedEntry[];
  error?: string;
};

const browser = await openBrowser({ mode: "headless" });
try {
  const page = await browser.page();
  await page.send("Page.enable");
  const input = gestures(page);
  const inPage = async <T = any>(run: string): Promise<T> =>
    JSON.parse(
      await page.evaluate(
        async (body) =>
          JSON.stringify(
            (await new Function("win", "doc", `return (async () => ${body})()`)(
              document.querySelector("iframe")?.contentWindow,
              document.querySelector("iframe")?.contentDocument,
            )) ?? null,
          ),
        run,
      ),
    ) as T;
  const said = () =>
    inPage<string>(`(() => {
      const whole = doc?.querySelector("article") ?? doc?.body;
      if (!whole) return "";
      const listed = [...whole.querySelectorAll("select")].map((select) => select.innerText).filter(Boolean);
      return listed.reduce((text, names) => text.replace(names, ""), whole.innerText);
    })()`);
  const wait = async <T>(
    what: string,
    ok: () => Promise<T | false | null | undefined>,
  ): Promise<T> => {
    try {
      const found = await until(
        what,
        async () => {
          const value = await ok();
          return value ? value : false;
        },
        Number(process.env.E2E_WAIT_MS ?? 300_000),
      );
      log(`PASS ${what}`);
      return found;
    } catch (error) {
      await input.shot(join(out, "hydronic-failed.png"));
      throw new Error(`${what}. The Page says: ${(await said()).slice(0, 900)}`, { cause: error });
    }
  };
  const says = (what: string, words: string) =>
    wait(what, async () => ((await said()).includes(words) ? true : false));
  const focus = (find: string) =>
    wait(`${find} is ready`, () =>
      inPage<boolean>(`(() => {
        const el = ${find};
        if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        el.scrollIntoView({ block: "center" });
        el.focus();
        return doc.activeElement === el;
      })()`),
    );
  const button = (label: string, within = "doc") =>
    `[...${within}.querySelectorAll("button")].find((b) => b.textContent.trim() === "${label}")`;

  const chosenCells = () =>
    inPage<Array<{ element: string; value: number }> | null>(`
      win.pe.cells().then(
        (cells) => cells.elements("chosen"),
        (error) => {
          if (/changed while reading|read\\.refresh-needed/i.test(error.message)) return null;
          throw error;
        },
      )
    `);

  const recordedCells = () =>
    inPage<RecordedAnswer | null>(`
      win.pe.cells()
        .then((cells) => cells.recorded("chosen"))
        .catch((error) => {
          if (/changed while reading|read\\.refresh-needed/i.test(error.message)) return null;
          throw error;
        })
    `);

  const openHydronic = async () => {
    assert.notEqual(target, "-", `step ${step} requires a document key`);
    await page.send("Page.navigate", {
      url: `${origin}/pages/hydronic--sizing/?target=${encodeURIComponent(target)}`,
    });
    let retried = 0;
    await wait("the Page reads and sizes a system", async () => {
      const text = await said();
      if (text.includes("Pump head")) return true;
      if (retried < 3 && /changed while reading|read\.refresh-needed|Revit is busy/i.test(text)) {
        retried++;
        const clicked = await inPage<boolean>(`(() => {
          const btn = ${button("Read system")};
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`);
        if (!clicked) {
          await page.send("Page.navigate", {
            url: `${origin}/pages/hydronic--sizing/?target=${encodeURIComponent(target)}`,
          });
        }
      }
      return false;
    });
  };

  const selectSystem = async (systemId: string) => {
    const current = await inPage<string | null>(
      `doc.querySelector('select[aria-label="Piping system"]')?.value ?? null`,
    );
    if (current === systemId) return;
    await wait("piping system selector is idle", () =>
      inPage<boolean>(`(() => {
        const el = doc.querySelector('select[aria-label="Piping system"]');
        return !!el && !el.disabled;
      })()`),
    );
    const exists = await inPage<boolean>(`(() => {
      const el = doc.querySelector('select[aria-label="Piping system"]');
      if (!el || ![...el.options].some((o) => o.value === ${JSON.stringify(systemId)})) return false;
      Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, "value").set.call(el, ${JSON.stringify(systemId)});
      el.dispatchEvent(new win.Event("change", { bubbles: true }));
      return true;
    })()`);
    assert.ok(exists, `piping system ${systemId} not listed`);
    await wait(`switched to piping system ${systemId}`, () =>
      inPage<boolean>(`(() => {
        const el = doc.querySelector('select[aria-label="Piping system"]');
        const status = doc.querySelector('p[role="status"]')?.textContent ?? "";
        return !!el && !el.disabled && el.value === ${JSON.stringify(systemId)} && !status.includes("Working");
      })()`),
    );
  };

  const readPipeJson = () =>
    JSON.parse(readFileSync(join(out, "hydronic-pipe.json"), "utf8")) as PipeRecord;

  const chooseDiameterOnRow = async (rowExpr: string, diameter: number) => {
    await focus(`${rowExpr}.querySelector("select")`);
    await input.press("Home");
    const steps = await inPage<number>(
      `[...${rowExpr}.querySelector("select").options].findIndex((option) => Number(option.value) === ${diameter})`,
    );
    assert.ok(steps > 0, `diameter ${diameter} not listed on row`);
    for (let at = 0; at < steps; at++) await input.press("ArrowDown");
    await wait(`select holds ${diameter} mm`, async () => {
      const val = await inPage<string>(`${rowExpr}.querySelector("select").value`);
      return Number(val) === diameter;
    });
  };

  if (step === "control-pod") {
    await page.send("Page.navigate", {
      url: `${origin}/pages/activity--time-entries/`,
    });
    await wait("Activity Pod opens without a document", async () => {
      const docVal = await inPage<string | null | undefined>(`win?.pe?.doc`);
      return docVal === null;
    });
    await wait("Activity Pod renders candidate entries", async () => {
      const text = await said();
      if (text.includes("The Host refused the activity read"))
        throw new Error(`Activity Pod refused: ${text}`);
      return text.includes("candidate entries for");
    });
    const grids = await page.evaluate(() => document.querySelectorAll('[role="grid"]').length);
    assert.equal(grids, 0, `Activity Pod unexpectedly showed ${grids} grids`);
    await focus(`doc.querySelector("#reload")`);
    await input.press("Enter");
    await wait("Activity Pod reads again cleanly", async () =>
      (await said()).includes("candidate entries for"),
    );
    await input.shot(join(out, "hydronic-activity.png"));
  } else if (step === "undo") {
    await openHydronic();
    const settled = await wait<{
      capabilities: Array<{ key: string }>;
      sources: Record<string, { state?: string; reason?: string }>;
    }>("Revit commands catalog settles", async () => {
      const answer = await inPage<{
        capabilities: Array<{ key: string }>;
        sources: Record<string, { state?: string; reason?: string }>;
      }>(`win.pe.find("undo", { kind: "revit" })`);
      const status = answer.sources?.["Revit commands"];
      if (status?.state === "unknown" && status.reason === "Reading Revit commands.") return false;
      return answer;
    });
    const undo = settled.capabilities.find(({ key }) => /undo/i.test(key));
    if (undo) {
      await inPage(`win.pe.do(${JSON.stringify(undo.key)}, {}, await win.pe.documentAct())`);
      log(`PASS posted ${undo.key}`);
    } else {
      const found = settled.capabilities.map(({ key }) => key);
      log(`NOT LISTED ${JSON.stringify({ found, sources: settled.sources })}`);
    }
  } else if (step === "apply-for-undo") {
    const targetMm = Number(extra);
    assert.ok(Number.isFinite(targetMm) && targetMm > 0, `invalid target diameter: ${extra}`);
    const pipe = readPipeJson();
    await openHydronic();
    await selectSystem(pipe.system);
    const { idx: rowIndex } = await wait<{ idx: number }>(`row for ${pipe.pipe} is visible`, () =>
      inPage<{ idx: number } | false>(`(() => {
        const rows = [...doc.querySelectorAll("tbody tr")];
        const idx = rows.findIndex((r) => r.cells[0]?.textContent?.trim() === ${JSON.stringify(pipe.pipe)});
        return idx >= 0 ? { idx } : false;
      })()`),
    );
    const rowExpr = `doc.querySelectorAll("tbody tr")[${rowIndex}]`;
    await chooseDiameterOnRow(rowExpr, targetMm);
    await wait(`${pipe.pipe} is chosen at ${targetMm} mm`, async () => {
      const list = await chosenCells();
      return (
        list?.some(({ element, value }) => element === pipe.element && value === targetMm) ?? false
      );
    });
    await focus(button("Apply chosen diameters"));
    await input.press("Enter");
    await says("Apply writes one diameter for undo", "Applied to the model: 1 diameter.");
    await wait(`In model mm reads ${targetMm}`, async () => {
      const text = await inPage<string>(`${rowExpr}.cells[1]?.textContent?.trim() ?? ""`);
      return Number(text) === targetMm;
    });
  } else if (step === "second-model") {
    const pipe = readPipeJson();
    await openHydronic();
    const hasSameSystem = await inPage<boolean>(
      `[...(doc.querySelector('select[aria-label="Piping system"]')?.options ?? [])].some((o) => o.value === ${JSON.stringify(pipe.system)})`,
    );
    if (hasSameSystem) await selectSystem(pipe.system);
    const chosen = await wait<Array<{ element: string; value: number }>>(
      "second model cells read cleanly",
      async () => {
        const list = await chosenCells();
        return list !== null ? list : false;
      },
    );
    assert.equal(
      chosen.length,
      0,
      `second model kept choices from the first: ${JSON.stringify(chosen)}`,
    );
    const selectedValues = await inPage<string[]>(
      `[...doc.querySelectorAll("tbody tr select")].map((s) => s.value).filter(Boolean)`,
    );
    assert.deepEqual(
      selectedValues,
      [],
      `second model dropdowns kept choices: ${JSON.stringify(selectedValues)}`,
    );
    const pageText = await said();
    assert.ok(
      !pageText.includes("Hydronic drive"),
      "second model shows first model's recorded reason",
    );
    assert.ok(!pageText.includes("Needs review"), "second model shows first model's review alert");
    const rec = await wait<RecordedAnswer>(
      "second model recorded choices read cleanly",
      recordedCells,
    );
    if (rec.ok) {
      assert.ok(
        !(rec.values ?? []).some((row) => row.element === pipe.element),
        `second model shows first model's recorded decision: ${JSON.stringify(rec.values)}`,
      );
    }
    await input.shot(join(out, "hydronic-second-model.png"));
  } else if (step === "after-host-restart" || step === "after-revit-restart") {
    const pipe = readPipeJson();
    await openHydronic();
    await selectSystem(pipe.system);
    const kept = await wait<RecordedEntry>(`recorded choice survives ${step}`, async () => {
      const rec = await recordedCells();
      if (!rec || !rec.ok) return false;
      const hit = (rec.values ?? []).find((row) => row.element === pipe.element);
      return hit?.review && (hit.review.state === "unchanged" || hit.review.state === "changed")
        ? hit
        : false;
    });
    assert.equal(kept.value, pipe.next, "the recorded diameter moved after restart");
    assert.equal(kept.why, "Hydronic drive", "the recorded reason changed after restart");
    if (step === "after-host-restart") {
      await wait(`staged choice ${pipe.next} mm survives Host restart`, async () => {
        const list = await chosenCells();
        return (
          list?.some(({ element, value }) => element === pipe.element && value === pipe.next) ??
          false
        );
      });
    }
    await says(`the recorded ${pipe.next} mm is shown after ${step}`, `${pipe.next} mm by `);
    await input.shot(join(out, `hydronic-${step}.png`));
  } else if (step === "unflagged" || step === "flagged") {
    const pipe = readPipeJson();
    await openHydronic();
    await selectSystem(pipe.system);
    const state = step === "flagged" ? "changed" : "unchanged";
    const kept = await wait<RecordedEntry>(`the recorded choice is ${state}`, async () => {
      const rec = await recordedCells();
      if (!rec || !rec.ok) return false;
      const hit = (rec.values ?? []).find((row) => row.element === pipe.element);
      return hit?.review?.state === state ? hit : false;
    });
    assert.equal(kept.value, pipe.next, "the recorded diameter moved");
    if (step === "flagged") {
      assert.ok(
        kept.review?.changes?.some(({ field }) => field === "Flow"),
        `flagged, but not for its flow: ${JSON.stringify(kept.review)}`,
      );
      await wait("the Page says what changed", () =>
        inPage<boolean>(`[...doc.querySelectorAll("[role=alert]")].some((at) => {
          if (!at.textContent.includes("Needs review: Flow was")) return false;
          at.scrollIntoView({ block: "center" });
          return true;
        })`),
      );
    } else {
      assert.ok(
        !(await inPage<boolean>(`doc.querySelector("article").innerText.includes("Needs review")`)),
        "flagged before anything changed",
      );
    }
    await says(`the recorded ${pipe.next} mm is shown again`, `${pipe.next} mm by `);
    await input.shot(join(out, `hydronic-${step}.png`));
  } else {
    await openHydronic();
    const systems = await inPage<Array<{ value: string; name: string }>>(`(() => {
      const el = doc.querySelector('select[aria-label="Piping system"]');
      return el ? [...el.options].map((o) => ({ value: o.value, name: o.textContent.trim() })) : [];
    })()`);
    assert.ok(systems.length > 0, "no piping systems listed");

    const inspectRows = () =>
      inPage<
        | { kept: string }
        | { row: number; pipe: string; now: number; next: number; hasFlow: boolean }
        | null
      >(`(() => {
        let fallback = null;
        for (const row of doc.querySelectorAll("tbody tr")) {
          const select = row.querySelector("select");
          if (!select) continue;
          const now = Number(row.cells[1].textContent);
          const sizes = [...select.options].map((option) => Number(option.value)).filter(Boolean);
          const next = sizes.find((mm) => mm > now);
          if (select.value) return { kept: row.cells[0].textContent + " " + select.value };
          if (sizes.includes(now) && next) {
            const hasFlow = !(row.cells[4]?.textContent ?? "").includes("No known flow");
            const candidate = { row: row.sectionRowIndex, pipe: row.cells[0].textContent.trim(), now, next, hasFlow };
            if (hasFlow) return candidate;
            fallback ??= candidate;
          }
        }
        return fallback;
      })()`);

    type PickedPipe = Omit<PipeRecord, "element">;
    let picked: PickedPipe | null = null;
    let fallbackPick: PickedPipe | null = null;

    for (const sys of systems) {
      await selectSystem(sys.value);
      const found = await inspectRows();
      if (!found) continue;
      if ("kept" in found) {
        assert.fail(`the model already keeps a choice, ${found.kept}; use a fresh copy`);
      }
      const entry = {
        system: sys.value,
        systemName: sys.name,
        row: found.row,
        pipe: found.pipe,
        now: found.now,
        next: found.next,
      };
      if (found.hasFlow) {
        picked = entry;
        break;
      }
      fallbackPick ??= entry;
    }

    if (!picked && fallbackPick) {
      await selectSystem(fallbackPick.system);
      picked = fallbackPick;
    }
    assert.ok(picked, "no pipe in any piping system can go up a size");

    const row = `doc.querySelectorAll("tbody tr")[${picked.row}]`;
    await chooseDiameterOnRow(row, picked.next);
    const chosenEntry = await wait<{ element: string; value: number }>(
      `${picked.pipe} is chosen at ${picked.next} mm`,
      async () => {
        const list = await chosenCells();
        return list?.find(({ value }) => value === picked.next) ?? false;
      },
    );
    await wait(`the grid shows ${picked.next} mm`, () =>
      page.evaluate(
        ([label, size]) => {
          const rows = [...document.querySelectorAll('[aria-label="Pod values"] [role="row"]')];
          if (rows.length > 0) {
            return rows.some((r) => {
              const cells = [...r.querySelectorAll<HTMLElement>('[role="gridcell"]')].map((c) =>
                c.innerText.trim(),
              );
              return cells[0] === label && cells.includes(size);
            });
          }
          return new RegExp(`(^|\\s)${size.replace(".", "\\.")}(\\s|$)`).test(
            document.body.innerText,
          );
        },
        [picked.pipe, String(picked.next)] as const,
      ),
    );
    const { element } = chosenEntry;
    assert.ok(element, "the choice cannot be read once the grid has settled");
    await focus(`doc.querySelector("article > label input")`);
    for (const key of "Hydronic drive") await input.press(key);
    await focus(button("Record", row));
    await input.press("Enter");
    await says("the choice is recorded", `Recorded ${picked.next} mm for ${picked.pipe}`);
    await input.shot(join(out, "hydronic-chosen.png"));
    await focus(button("Apply chosen diameters"));
    await input.press("Enter");
    await says("Apply writes one diameter", "Applied to the model: 1 diameter.");
    await wait(`In model mm reads ${picked.next}`, async () => {
      const text = await inPage<string>(`${row}.cells[1]?.textContent?.trim() ?? ""`);
      return Number(text) === picked.next;
    });
    await input.shot(join(out, "hydronic-applied.png"));
    writeFileSync(join(out, "hydronic-pipe.json"), JSON.stringify({ element, ...picked }));
  }
} finally {
  await browser.close();
}
