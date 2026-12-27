import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { gestures } from "@pe/browser";
import { log, openPage, until } from "./crossing-page.ts";

const [origin, home, out, folder, ...words] = process.argv.slice(2);
assert(
  origin && home && out && folder && words.length,
  "project-folder-list.ts <origin> <browser home> <file without ending> <project folder> <words the list must show>...",
);
const { browser, page } = await openPage(origin, home);
const hand = gestures(page);
const list = () =>
  page.evaluate(
    () => document.querySelector<HTMLElement>('[aria-label="Project folders"]')?.innerText ?? "",
  );
let last = "";
try {
  await page.send("Page.navigate", { url: `${origin}/settings?section=host` });
  await until(
    "the project folder list",
    async () => (await list()).includes("open folder"),
    60_000,
  );
  await hand.type({ role: "textbox", name: "Project folder" }, folder);
  await hand.click({ role: "button", name: "open folder" });
  await until(
    `the list shows ${words.join(", ")}`,
    async () => {
      last = await list();
      await sleep(500);
      return words.every((word) => last.includes(word));
    },
    60_000,
  );
  assert(!last.includes("No model has recorded"), "the list also says that nothing was recorded");
  log(`PASS ${words.join(", ")}`);
} finally {
  writeFileSync(`${out}.txt`, last);
  await hand.shot(`${out}.png`).catch(() => {});
  await browser.close();
}
