import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stateRoot, stateTree } from "../../packages/host-contracts/src/service-identity.ts";
import { WEB, journey, sendChat, setPea } from "./cdp.ts";

const prompt =
  "Draft a transmittal headed with the approved project number. I haven't given you the number yet. Leave the draft unwritten until you have the number.";

await journey("shell-pea-blocked", async (page, step) => {
  const home = process.env.PE_TOOLS_PRODUCT_HOME;
  if (!home || process.env.PE_LANE === "installed")
    throw new Error("PRECONDITION: run inside the owned dev acceptance lane");

  await page.send("Page.bringToFront");
  await page.open(new URL("/pea", WEB).href);
  await setPea(page);
  await sendChat(page, prompt);
  const thread = await page.until(async () => {
    const id = new URL(await page.url()).searchParams.get("thread");
    return id && /^[\da-f-]{36}$/i.test(id) ? id : null;
  }, "the address of the new thread");
  const log = join(stateTree(stateRoot("dev", home, home)).harnessThreads, thread, "events.jsonl");
  const readJournal = async (): Promise<{ kind: string }[]> =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  await page.until(
    async () => (await readJournal()).some((event) => event.kind === "turn_end"),
    "the Host journal's terminal event",
    60_000,
  );

  const reason = await page.until(
    () =>
      page.evaluate(
        () =>
          [
            ...document.querySelectorAll<HTMLElement>(
              '[data-annotation="moment"][data-role="assistant"]',
            ),
          ]
            .filter((message) => message.checkVisibility())
            .map((message) => message.innerText)
            .find((message) => /project number/i.test(message)) ?? null,
      ),
    "an assistant reply naming the missing project number",
  );
  step(`The turn settled with a visible reason: ${reason}`);

  const events = await readJournal();
  assert.equal(events.filter((event) => event.kind === "turn_end").length, 1);
  assert.deepEqual(
    events.filter((event) => /request|elicit|ask/i.test(event.kind)),
    [],
  );
  step("The host journal has one terminal and no request event.");

  await page.open(new URL("/", WEB).href);
  const notices = await page.until(
    () =>
      page.evaluate((thread) => {
        const rows = [...document.querySelectorAll<HTMLElement>('[data-ledger="home"] [data-key]')]
          .filter((row) => row.checkVisibility())
          .filter((row) => row.dataset.key === `thread:${thread}`);
        return rows.length ? rows.map((row) => row.innerText) : null;
      }, thread),
    "the thread's notice in Home Activity",
  );
  assert.equal(notices.length, 1);
  step(`Home Activity shows one notice: ${notices[0]}`);
});
