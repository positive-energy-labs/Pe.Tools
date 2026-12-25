import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPage, press, until } from "./crossing-page.ts";

const [origin, revit, title, choice, picture, open] = process.argv.slice(2);
assert(
  origin && revit && title && choice && picture,
  "open-review-live.ts <origin> <Revit year · session> <recent title> <choice|default|list> <picture.png> [open]",
);
const home = await mkdtemp(join(tmpdir(), "pe-open-review-"));
const { browser, page, errors } = await openPage(origin, home);
const asked = new Map<string, string>();
await page.send("Network.enable");
page.subscribe(({ method, params }) => {
  const { requestId, request, response, errorText } = params as {
    requestId: string;
    request?: { url: string; postData?: string };
    response?: { status: number };
    errorText?: string;
  };
  if (method === "Network.requestWillBeSent" && request && /\/pe\/|\/actions/.test(request.url))
    asked.set(
      requestId,
      `pending ${request.url.slice(origin.length)} ${(request.postData ?? "").slice(0, 160)}`,
    );
  const known = asked.get(requestId);
  if (known && method === "Network.responseReceived")
    asked.set(requestId, known.replace(/^pending/, String(response?.status)));
  if (known && method === "Network.loadingFinished") asked.set(requestId, `ended ${known}`);
  if (known && method === "Network.loadingFailed") asked.set(requestId, `${errorText} ${known}`);
});
const body = () => page.evaluate(() => document.body?.innerText ?? "");
const shoot = async (file: string) => {
  const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  writeFileSync(file, Buffer.from(data, "base64"));
};
const dialog = () =>
  page.evaluate(() => {
    const shown = [...document.querySelectorAll("[data-open-plan]")].at(-1);
    return {
      id: shown?.getAttribute("data-open-plan") ?? "",
      says: shown?.textContent ?? "",
      chosen: shown?.parentElement?.querySelector("label:has(:checked)")?.textContent ?? "",
    };
  });
const planned = (wanted?: string, before?: string) =>
  until(
    `what opening it${wanted ? `, ${wanted},` : ""} will do`,
    async () => {
      const shown = await dialog();
      return (!wanted || shown.chosen === wanted) && !!shown.id && shown.id !== before && shown;
    },
    60_000,
  );

try {
  const recentModels = () =>
    until(
      "the recent models on the Desk",
      async () => {
        const rows = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>("[data-desk-recent]")].map(
            (row) => row.innerText,
          ),
        );
        return rows.some((row) => row.includes(title)) && rows;
      },
      45_000,
    );
  const visit = () => page.send("Page.navigate", { url: `${origin}/settings?desk=whole` });
  await visit();
  const recents = await recentModels().catch(async () => {
    await shoot(picture.replace(/\.png$/, "-empty.png"));
    process.stdout.write(`EMPTY DESK ${JSON.stringify([...asked.values()])}\n`);
    asked.clear();
    await visit();
    return recentModels();
  });
  let said: object = { recents };
  if (choice === "list") await shoot(picture);
  else {
    await press(page, { role: "button", name: `Open ${title} in ${revit}` });
    const first = await planned();
    const other = choice !== "default" && choice !== first.chosen;
    if (other) await press(page, { role: "radio", name: choice });
    const shown = other ? await planned(choice, first.id) : first;
    await shoot(picture);
    let ended = "";
    if (open) {
      await press(page, { role: "button", name: "Open" });
      await until("the open to start", async () =>
        (await body()).includes("Opening document…") ? true : (await dialog()).id === "",
      );
      ended = await until(
        "how the open ended",
        async () => {
          const text = await body();
          return !text.includes("Opening document…") && text;
        },
        900_000,
      );
      await shoot(picture.replace(/\.png$/, "-ended.png"));
    }
    said = { recents, first, shown, ended };
  }
  assert.deepEqual(errors, [], "no page errors");
  process.stdout.write(`PAGE ${JSON.stringify(said)}\n`);
} catch (error) {
  await shoot(picture).catch(() => {});
  process.stdout.write(
    `${await body().catch(String)}\nREQUESTS ${JSON.stringify([...asked.values()])}\n`,
  );
  throw error;
} finally {
  await browser.close().catch(() => {});
  await rm(home, { recursive: true, force: true }).catch(() => {});
}
