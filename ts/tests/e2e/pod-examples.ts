import assert from "node:assert/strict";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { log, until } from "./crossing-page.ts";

const [origin, target, out] = process.argv.slice(2);
assert.ok(origin && target && out, "usage: pod-examples.ts <host origin> <document key> <folder>");

const pods = [
  {
    pod: "document-profiler",
    page: "profile",
    box: '[data-cell="maxElements"]',
    typed: "2000",
    presses: [
      ['button[data-run="src-MechanicalPlanCensus-cs"]', "#result-src-MechanicalPlanCensus-cs p"],
      ['button[data-run="src-Profile-cs"]', "#result-src-Profile-cs table"],
    ],
  },
  {
    pod: "snowdon-ducts",
    page: "tour",
    box: "#note",
    typed: "Checked on the copy",
    presses: [
      ["#census", "#systems table"],
      ["#systems button.pick", "#inspect:not(:disabled)"],
      ["#inspect", "#run table"],
      ["#show", "#show:not(:disabled)"],
      ["#capture", "#picture img"],
    ],
  },
] as const;

const browser = await openBrowser({ mode: "headless" });
try {
  for (const { pod, page: name, box, typed, presses } of pods) {
    const page = await browser.page();
    await page.send("Page.enable");
    const input = gestures(page);
    const at = (selector: string) =>
      page.evaluate((where) => {
        const doc = document.querySelector("iframe")?.contentDocument ?? document;
        const found = doc.querySelector<HTMLInputElement>(where);
        const said = [...doc.querySelectorAll('.alarm, #kept, #status, [id^="status-"]')]
          .map((line) => line.textContent)
          .join(" ")
          .trim();
        return { there: !!found, value: found?.value ?? null, said };
      }, selector);
    const focus = (selector: string) =>
      page.evaluate((where) => {
        const doc = document.querySelector("iframe")?.contentDocument ?? document;
        const found = doc.querySelector<HTMLInputElement>(where)!;
        found.scrollIntoView({ block: "center" });
        found.focus();
        if ("select" in found) found.select();
        return true;
      }, selector);
    const wait = async (
      what: string,
      selector: string,
      ok: (seen: Awaited<ReturnType<typeof at>>) => boolean,
    ) => {
      let seen: Awaited<ReturnType<typeof at>> | undefined;
      try {
        await until(what, async () => ok((seen = await at(selector))), 180_000);
      } catch (error) {
        await input.shot(join(out, `${pod}-failed.png`));
        throw new Error(`${pod}: ${what}. The Page says: ${seen?.said || "nothing"}`, {
          cause: error,
        });
      }
      log(`PASS ${pod}: ${what}`);
    };
    const open = async () => {
      await page.send("Page.navigate", { url: "about:blank" });
      await page.send("Page.navigate", {
        url: `${origin}/pages/${pod}--${name}/?target=${encodeURIComponent(target)}`,
      });
      await wait("the Page opens", `${box}:not(:disabled)`, ({ there }) => there);
    };

    await open();
    const before = (await at(box)).value;
    assert.equal(before, "", `${pod}: the model already keeps ${before}; use a fresh copy`);
    await focus(box);
    for (const key of typed) await input.press(key);
    await input.press("Tab");
    for (const [button, answer] of presses) {
      await focus(button);
      await input.press("Enter");
      await wait(`${button} shows ${answer}`, answer, ({ there, said }) => there && !said);
    }
    await input.shot(join(out, `${pod}-read.png`));
    await open();
    await wait("the typed value is kept over a reload", box, ({ value }) => value === typed);
    await focus("#undo");
    await input.press("Enter");
    await wait("undo takes it back", box, ({ value }) => value === "");
    await input.shot(join(out, `${pod}-undone.png`));
  }
} finally {
  await browser.close();
}
