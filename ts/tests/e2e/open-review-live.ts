import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gestures } from "@pe/browser";
import { openPage, until } from "./crossing-page.ts";

const [origin, revit, title, choice, picture, open] = process.argv.slice(2);
assert(
  origin && revit && title && choice && picture,
  "open-review-live.ts <origin> <Revit year · session> <recent title> <choice|default|list> <picture.png> [open]",
);
const READING_FAILURES = [
  "Settings can’t connect. Check that Tools is running.",
  "Tools couldn’t check for open Revit windows.",
  "Tools couldn’t check for installed Revit years.",
  "Tools couldn’t read recent models.",
];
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
const press = async (target: Parameters<ReturnType<typeof gestures>["click"]>[0]) => {
  let last: Awaited<ReturnType<ReturnType<typeof gestures>["click"]>> | undefined;
  await until(
    `press ${JSON.stringify(target)}`,
    async () => {
      const result = await gestures(page as never).click(target);
      last = result;
      if (result.outcome === "done") return true;
      if (
        result.outcome === "blocked" &&
        (result.reason === "covered" || result.reason === "absent")
      )
        return false;
      throw new Error(`press ${JSON.stringify(target)}: ${JSON.stringify(result)}`);
    },
    15_000,
  ).catch((error) => {
    throw new Error(`${String(error)} (${JSON.stringify(last)})`);
  });
};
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
      present: Boolean(shown),
      busy: shown?.getAttribute("aria-busy") === "true",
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
      if (shown.present && !shown.busy && !shown.id && shown.says) {
        throw new Error(`Open plan refused: ${shown.says}`);
      }
      return (
        (!wanted || shown.chosen === wanted) &&
        !!shown.id &&
        shown.id !== before && { id: shown.id, says: shown.says, chosen: shown.chosen }
      );
    },
    60_000,
  );
const openOutcome = () =>
  page.evaluate((readingFailures) => {
    const lines = [...document.querySelectorAll<HTMLElement>("[data-desk-whole] > [data-outcome]")];
    for (const line of lines) {
      const kind = line.getAttribute("data-outcome") ?? "";
      const text = line.innerText.trim();
      if (kind === "busy") continue;
      if (kind === "error" && readingFailures.includes(text)) continue;
      return { kind, text };
    }
    return null;
  }, READING_FAILURES);

try {
  const wantedButton = `Open ${title} in ${revit}`;
  const recentModels = () =>
    until(
      "the recent models on the Desk",
      async () => {
        const found = await page.evaluate((wanted) => {
          const rows = [...document.querySelectorAll<HTMLElement>("[data-desk-recent]")];
          const buttons = rows.flatMap((row) => [...row.querySelectorAll<HTMLElement>("button")]);
          const button = buttons.find(
            (item) =>
              (item.getAttribute("aria-label") ?? "").toLowerCase() === wanted.toLowerCase(),
          );
          return button
            ? {
                button: button.getAttribute("aria-label") ?? wanted,
                recents: rows.map((row) => row.innerText),
              }
            : null;
        }, wantedButton);
        return found ?? false;
      },
      60_000,
    );
  const visit = () => page.send("Page.navigate", { url: `${origin}/settings?desk=whole` });
  await visit();
  const { button, recents } = await recentModels().catch(async () => {
    await shoot(picture.replace(/\.png$/, "-empty.png"));
    process.stdout.write(`EMPTY DESK ${JSON.stringify([...asked.values()])}\n`);
    asked.clear();
    await visit();
    return recentModels();
  });
  let said: object = { recents };
  if (choice === "list") await shoot(picture);
  else {
    await press({ role: "button", name: button });
    const first = await planned();
    const other = choice !== "default" && choice !== first.chosen;
    if (other) await press({ role: "radio", name: choice });
    const shown = other ? await planned(choice, first.id) : first;
    await shoot(picture);
    let ended = "";
    if (open) {
      const commit = shown.chosen === "Discard unsynced work" ? "Discard and open" : "Open";
      await press({ role: "button", name: commit });
      ended = await until(
        "how the open ended",
        async () => {
          const outcome = await openOutcome();
          return outcome ? await body() : false;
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
