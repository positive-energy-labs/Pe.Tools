import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { log, until } from "./crossing-page.ts";

const [origin, target, out, step] = process.argv.slice(2);
assert.ok(
  origin && target && out && step && /^(apply|record-and-apply|undo)$/.test(step),
  "usage: hydronic.ts <host origin> <document key> <folder> <apply|record-and-apply|undo>",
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
  const said = () => inPage(`doc?.querySelector("article")?.innerText.slice(0, 900) ?? ""`);
  const wait = async (what: string, ok: () => Promise<boolean>) => {
    try {
      await until(what, ok, 300_000);
    } catch (error) {
      await input.shot(join(out, "hydronic-failed.png"));
      throw new Error(`${what}. The Page says: ${await said()}`, { cause: error });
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
      const { capabilities } = await win.pe.find("undo", { kind: "revit" });
      const undo = capabilities.find(({ key }) => /undo/i.test(key));
      if (!undo) return { found: capabilities.map(({ key }) => key) };
      await win.pe.do(undo.key);
      return { key: undo.key };
    })()`);
    assert.ok(posted.key, `no Revit undo command: ${JSON.stringify(posted)}`);
    log(`PASS posted ${posted.key}`);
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
    const chosen = () => inPage(`(await win.pe.cells()).elements("chosen")`);
    await wait(`${choice.pipe} is chosen at ${choice.next} mm`, async () =>
      (await chosen()).some(({ value }: { value: number }) => value === choice.next),
    );
    const [{ element }] = await chosen();
    if (step === "record-and-apply") {
      await focus(`doc.querySelector("article > label input")`);
      for (const key of "Hydronic drive") await input.press(key);
      await focus(button("Record", row));
      await input.press("Enter");
      await says("the choice is recorded", `Recorded ${choice.next} mm for ${choice.pipe}`);
    }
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
