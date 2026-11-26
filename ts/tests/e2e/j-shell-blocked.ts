import assert from "node:assert/strict";
import { threadExportSchema } from "../../packages/agent-contracts/src/thread-export.ts";
import { WEB, journey, sendChat } from "./cdp.ts";

const prompt =
  "Draft a transmittal headed with the approved project number. I haven't given you the number yet. Leave the draft unwritten until you have the number.";

await journey("shell-pea-blocked", async (page, step) => {
  const home = process.env.PE_TOOLS_PRODUCT_HOME;
  if (!home || process.env.PE_LANE === "installed")
    throw new Error("PRECONDITION: run inside the owned dev acceptance lane");

  await page.send("Page.bringToFront");
  await page.open(new URL("/pea", WEB).href);
  await sendChat(page, prompt);
  const thread = await page.until(async () => {
    const id = new URL(await page.url()).searchParams.get("thread");
    return id;
  }, "the address of the new thread");
  const exported = await page.until(
    async () => {
      const response = await fetch(
        new URL(`/pe/threads/${encodeURIComponent(thread)}/export`, WEB),
      );
      if (!response.ok) return null;
      const archive = threadExportSchema.parse(await response.json());
      return archive.session.runs.some(({ endedAt }) => endedAt) ? archive : null;
    },
    "the session export has a terminal run",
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

  assert.equal(exported.session.runs.filter(({ endedAt }) => endedAt).length, 1);
  step("The session export has one terminal run.");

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
