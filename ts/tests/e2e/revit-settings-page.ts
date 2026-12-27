import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPage, press, until } from "./crossing-page.ts";

const [origin, session, verb, picture, commit] = process.argv.slice(2);
assert(
  origin && session && verb && picture,
  "revit-settings-page.ts <origin> <session> <verb|recents|census> <picture.png> [<button that commits>]",
);
const home = await mkdtemp(join(tmpdir(), "pe-revit-page-"));
const { browser, page, errors } = await openPage(origin, home);
const body = () => page.evaluate(() => document.body?.innerText ?? "");
const popover = () =>
  page.evaluate(
    () => [...document.querySelectorAll<HTMLElement>(":popover-open")].at(-1)?.innerText ?? "",
  );
const shoot = async () => {
  const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  writeFileSync(picture, Buffer.from(data, "base64"));
};
const answer = async () => {
  if (verb === "census") {
    await page.send("Page.navigate", { url: `${origin}/settings?section=revit` });
    const revits = await until(
      "the open Revits, or why they cannot be read",
      () =>
        page.evaluate(() => {
          const failed = /Tools couldn’t check for open Revit windows\.[^]*/.exec(
            document.body?.innerText ?? "",
          );
          if (failed)
            return [{ label: failed[0].slice(0, 600), text: "", buttons: [] as string[] }];
          const rows = [
            ...document.querySelectorAll<HTMLElement>('section[aria-label^="Revit 20"]'),
          ];
          return (
            rows.length > 0 &&
            rows.map((row) => ({
              label: row.getAttribute("aria-label"),
              text: row.innerText,
              buttons: [...row.querySelectorAll("button")].map(
                (button) => button.getAttribute("aria-label") ?? button.innerText,
              ),
            }))
          );
        }),
      60_000,
    );
    await shoot();
    await page.send("Page.navigate", { url: `${origin}/settings?desk=whole` });
    const boards = await until(
      "documents on the Desk",
      async () => {
        const rows = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>("[data-desk-board][data-row]")].map((row) => ({
            label: row.getAttribute("aria-label") ?? "",
            on: row.querySelector<HTMLElement>("[data-desk-meta]")?.innerText ?? "",
          })),
        );
        return rows.length > 0 && rows;
      },
      60_000,
    );
    return { revits, boards };
  }
  if (verb === "recents") {
    await page.send("Page.navigate", { url: `${origin}/settings?desk=whole` });
    const rows = await until(
      "a recent model on the Desk",
      async () => {
        const seen = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>("[data-desk-recent]")].map(
            (row) => row.innerText,
          ),
        );
        return seen.length > 0 && seen;
      },
      60_000,
    );
    await shoot();
    return { rows };
  }
  await page.send("Page.navigate", { url: `${origin}/settings?section=revit&session=${session}` });
  await until("this Revit", async () => (await body()).includes(`${session}\npid`), 60_000);
  await press(page, { role: "button", name: verb });
  const patience = Date.now() + 20_000;
  const asked = await until(
    `the ${verb} question`,
    async () => {
      const text = await popover();
      const reading =
        /Reading what this sync will publish/.test(text) ||
        (/unknown whether/.test(text) && Date.now() < patience);
      return text && !reading && text;
    },
    60_000,
  );
  await shoot();
  if (commit) {
    await press(page, { role: "button", name: commit });
    const ended = await until(
      "how it ended",
      async () => {
        const text = await body();
        return (
          /Synced with central\.|Not synced\.|The sync may have run|The request ended\.|Revit is still open|Tools couldn’t complete|Check the Revit window|This Revit window is gone/.test(
            text,
          ) && text
        );
      },
      600_000,
    );
    return { asked, ended };
  }
  for (const type of ["keyDown", "keyUp"])
    await page.sendRaw("Input.dispatchKeyEvent", {
      type,
      key: "Escape",
      windowsVirtualKeyCode: 27,
    });
  await until("the question to close", async () => !(await popover()), 10_000);
  return { asked };
};
try {
  const said = await answer();
  assert.deepEqual(errors, [], "no page errors");
  process.stdout.write(`PAGE ${JSON.stringify(said)}\n`);
} catch (error) {
  await shoot().catch(() => {});
  process.stdout.write(`${await body().catch(String)}\n`);
  throw error;
} finally {
  await browser.close().catch(() => {});
  rmSync(home, { recursive: true, force: true });
}
