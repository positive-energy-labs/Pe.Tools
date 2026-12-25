import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { log, until } from "./crossing-page.ts";

const [origin, target, out, step] = process.argv.slice(2);
assert.ok(
  origin && target && out && step && /^(record-and-apply|undo|unflagged|flagged)$/.test(step),
  "usage: hydronic.ts <host origin> <document key> <folder> <record-and-apply|undo|unflagged|flagged>",
);

const browser = await openBrowser({ mode: "headless" });
try {
  const page = await browser.page();
  await page.send("Page.enable");
  const input = gestures(page);
  const inPage = async (run: string) =>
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
    );
  const said = () =>
    inPage(`(() => {
      const whole = doc?.querySelector("article");
      if (!whole) return "";
      const listed = [...whole.querySelectorAll("select")].map((select) => select.innerText).filter(Boolean);
      return listed.reduce((text, names) => text.replace(names, ""), whole.innerText);
    })()`);
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, Number(process.env.E2E_WAIT_MS ?? 300_000));
    } catch (error) {
      await input.shot(join(out, "hydronic-failed.png"));
      throw new Error(`${what}. The Page says: ${(await said()).slice(0, 900)}`, { cause: error });
    }
    log(`PASS ${what}`);
  };
  const says = (what: string, words: string) =>
    wait(what, async () => (await said()).includes(words));
  const focus = (find: string) =>
    wait(`${find} is ready`, () =>
      inPage(`(() => {
        const el = ${find};
        if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        el.scrollIntoView({ block: "center" });
        el.focus();
        return doc.activeElement === el;
      })()`),
    );
  const button = (label: string, within = "doc") =>
    `[...${within}.querySelectorAll("button")].find((b) => b.textContent.trim() === "${label}")`;

  await page.send("Page.navigate", {
    url: `${origin}/pages/hydronic--sizing/?target=${encodeURIComponent(target)}`,
  });
  await says("the Page reads and sizes a system", "Pump head");

  if (step === "undo") {
    const posted = await inPage(`(async () => {
      const { capabilities, sources } = await win.pe.find("undo", { kind: "revit" });
      const undo = capabilities.find(({ key }) => /undo/i.test(key));
      if (!undo) return { found: capabilities.map(({ key }) => key), sources };
      await win.pe.do(undo.key);
      return { key: undo.key };
    })()`);
    assert.ok(posted.key, `no Revit undo command: ${JSON.stringify(posted)}`);
    log(`PASS posted ${posted.key}`);
  } else if (step !== "record-and-apply") {
    const { element, next } = JSON.parse(readFileSync(join(out, "hydronic-pipe.json"), "utf8")) as {
      element: string;
      next: number;
    };
    const recorded = async () =>
      (
        (await inPage(`(await (await win.pe.cells()).recorded("chosen")).values ?? []`)) as {
          element: string;
          value: number;
          review: { state: string; changes?: { field: string }[] } | null;
        }[]
      ).find((row) => row.element === element);
    const state = step === "flagged" ? "changed" : "unchanged";
    await wait(
      `the recorded choice is ${state}`,
      async () => (await recorded())?.review?.state === state,
    );
    const kept = await recorded();
    assert.equal(kept?.value, next, "the recorded diameter moved");
    if (step === "flagged") {
      assert.ok(
        kept.review?.changes?.some(({ field }) => field === "Flow"),
        `flagged, but not for its flow: ${JSON.stringify(kept.review)}`,
      );
      await wait("the Page says what changed", () =>
        inPage(`[...doc.querySelectorAll("[role=alert]")].some((at) => {
          if (!at.textContent.includes("Needs review: Flow was")) return false;
          at.scrollIntoView({ block: "center" });
          return true;
        })`),
      );
    } else
      assert.ok(
        !(await inPage(`doc.querySelector("article").innerText.includes("Needs review")`)),
        "flagged before anything changed",
      );
    await says(`the recorded ${next} mm is shown again`, `${next} mm by `);
    await input.shot(join(out, `hydronic-${step}.png`));
  } else {
    const choice = await inPage(`(() => {
      for (const row of doc.querySelectorAll("tbody tr")) {
        const select = row.querySelector("select");
        const now = Number(row.cells[1].textContent);
        const sizes = [...select.options].map((option) => Number(option.value)).filter(Boolean);
        const next = sizes.find((mm) => mm > now);
        if (select.value) return { kept: row.cells[0].textContent + " " + select.value };
        if (sizes.includes(now) && next)
          return { row: row.sectionRowIndex, pipe: row.cells[0].textContent, now, next };
      }
      return null;
    })()`);
    assert.ok(choice, "no pipe of the first system can go up a size");
    assert.ok(!choice.kept, `the model already keeps a choice, ${choice.kept}; use a fresh copy`);
    const row = `doc.querySelectorAll("tbody tr")[${choice.row}]`;
    await focus(`${row}.querySelector("select")`);
    const steps = await inPage(
      `[...${row}.querySelector("select").options].findIndex((option) => Number(option.value) === ${choice.next})`,
    );
    for (let at = 0; at < steps; at++) await input.press("ArrowDown");
    const chosen = () =>
      inPage(
        `win.pe.cells().then((cells) => cells.elements("chosen"), (error) => { if (/changed while reading/.test(error.message)) return []; throw error; })`,
      );
    await wait(`${choice.pipe} is chosen at ${choice.next} mm`, async () =>
      (await chosen()).some(({ value }: { value: number }) => value === choice.next),
    );
    await wait(`the grid shows ${choice.next} mm`, () =>
      page.evaluate(
        (size) => new RegExp(`(^|\\s)${size}(\\s|$)`).test(document.body.innerText),
        String(choice.next).replace(".", "\\."),
      ),
    );
    const [{ element }] = await chosen();
    assert.ok(element, "the choice cannot be read once the grid has settled");
    await focus(`doc.querySelector("article > label input")`);
    for (const key of "Hydronic drive") await input.press(key);
    await focus(button("Record", row));
    await input.press("Enter");
    await says("the choice is recorded", `Recorded ${choice.next} mm for ${choice.pipe}`);
    await input.shot(join(out, "hydronic-chosen.png"));
    await focus(button("Apply chosen diameters"));
    await input.press("Enter");
    await says("Apply writes one diameter", "Applied to the model: 1 diameter.");
    await input.shot(join(out, "hydronic-applied.png"));
    writeFileSync(join(out, "hydronic-pipe.json"), JSON.stringify({ element, ...choice }));
  }
} finally {
  await browser.close();
}
