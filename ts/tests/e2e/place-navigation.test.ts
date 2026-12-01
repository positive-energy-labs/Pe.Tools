import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { readingKey } from "@pe/agent-contracts";
import { connect, CTRL, type Page } from "./cdp.ts";
import { unknownField, withdrawn } from "../journey-fixtures/places.fixture.ts";

const chooser = '[role="listbox"][aria-label="Places and tools"]';
async function start(p: Page) {
  await p.open(process.env.E2E_WEB!);
  await p.until(() => p.has(/^Tool: .*; choose a Place$/), "the shell is ready", 45_000);
}
const place = async (p: Page) => new URL(await p.url()).searchParams.get("place");
const at = (p: Page, id: string) =>
  p.until(async () => (await place(p)) === id, `the browser shows Place ${id}`);

async function find(p: Page, path: string) {
  await p.press("l", CTRL);
  await p.until(
    async () => (await p.count('[aria-label="Find across the app"] input')) > 0,
    "Find opens",
  );
  await p.press("a", CTRL);
  await p.type(path);
  await p.clickAt('[role="option"][data-key="link"]');
}

async function picker(p: Page) {
  if (await p.has(/^Expand tools$/i)) await p.click(/^Expand tools$/i);
  await p.click(/^Tool: .*; choose a Place$/);
  await p.until(async () => (await p.count(chooser)) === 1, "the tool picker opens");
}

async function address(p: Page, path: string) {
  await find(p, path);
  return p.until(async () => {
    const url = new URL(await p.url());
    return url.pathname === new URL(path, url).pathname && url.searchParams.get("place");
  }, `${path} opens a Place`);
}

async function history(p: Page, by: -1 | 1) {
  const snapshot = await p.send("Page.getNavigationHistory");
  const entry = snapshot.entries[snapshot.currentIndex + by];
  expect(new URL(entry.url).origin).toBe(new URL(await p.url()).origin);
  await p.send("Page.navigateToHistoryEntry", { entryId: entry.id });
}

test("closed tabs leave no Back or Forward stops", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  try {
    await start(p);
    const a = await address(p, "/settings?section=pea");
    const b = await address(p, "/pods");
    const c = await address(p, "/ops");
    const select = async (id: string) => {
      await picker(p);
      await p.clickAt(`${chooser} [role="option"][data-key="${id}"]`);
      await at(p, id);
    };
    await select(b);
    await select(a);
    await select(b);
    await p.clickAt(`[data-desk-layer][data-shown] [data-place="${b}"] [data-place-x] button`);
    await at(p, a);
    await history(p, -1);
    await at(p, c);
    await history(p, 1);
    await at(p, a);
    await history(p, -1);
    await at(p, c);
    await history(p, -1);
    await at(p, a);
    expect(await p.text()).not.toContain("This Place was closed");
    await p.dump(evidence, "history");
    await p.open(new URL(`/pods?place=${b}`, process.env.E2E_WEB!).href);
    await p.until(
      async () => new URL(await p.url()).pathname === "/pea",
      "an old address opens the desk without reopening its closed Place",
    );
    expect(await p.text()).not.toContain("This Place was closed");
    await writeFile(
      join(evidence, "journey-result.json"),
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "history-failure");
    throw error;
  } finally {
    await p.close();
  }
});

test("saved tabs with a withdrawn route or field are dropped", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  try {
    await start(p);
    await picker(p);
    expect(await p.count(`${chooser} [data-key="${unknownField}"]`)).toBe(0);
    expect(await p.count(`${chooser} [data-key="${withdrawn}"]`)).toBe(0);
    await p.press("Escape");
    const id = await address(p, "/settings");
    await p.click(/^Pea providers/i, `[data-route-tab="${id}"]`);
    await at(p, id);
    await p.dump(evidence, "saved-tabs");
    await writeFile(
      join(evidence, "journey-result.json"),
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "saved-tabs-failure");
    throw error;
  } finally {
    await p.close();
  }
});

test("five open gestures agree on which Settings Place they mean", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  try {
    await start(p);
    // A typed bookmark opens the same Place while its fields still match.
    const providers = await address(p, "/settings?section=pea");
    await picker(p);
    await p.click(/^Open another Place on this route$/);
    const copy = await p.until(async () => {
      const id = await place(p);
      return id && id !== providers && id;
    }, "Duplicate opens a distinct Place");
    const recent = await address(p, "/settings?section=update");
    expect(new Set([providers, copy, recent]).size).toBe(3);
    await p.open(new URL("/settings?section=pea", process.env.E2E_WEB!).href);
    await at(p, copy);
    await p.open(new URL("/settings", process.env.E2E_WEB!).href);
    await at(p, recent);
    await address(p, "/pods");
    await p.click(/^Add a Place: a tool, then its document$/);
    await p.click(/^Settings$/, '[aria-label="Add a Place"]');
    await at(p, recent);
    await address(p, "/pods");
    await p.press("l", CTRL);
    await p.until(
      async () => (await p.count('[aria-label="Find across the app"] input')) > 0,
      "Find opens",
    );
    await p.press("a", CTRL);
    await p.type("settings");
    await p.clickAt('[role="option"][data-key="tool:settings"]');
    await at(p, recent);
    expect(await address(p, "/settings?section=pea")).toBe(copy);
    await p.dump(evidence, "five-openers");
    await writeFile(
      process.env.E2E_RESULT_PATH!,
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "five-openers-failure");
    throw error;
  } finally {
    await p.close();
  }
});

test("a committed open times out when Places updates stall and retries the same tab", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  const lane = "held-place-stream-fixture";
  const instrument = await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `{
      const message = Object.getOwnPropertyDescriptor(EventSource.prototype, "onmessage");
      window.heldShellFrames = 0;
      Object.defineProperty(EventSource.prototype, "onmessage", {
        ...message,
        set(handler) {
          message.set.call(this, event => {
            if (window.holdShell && JSON.parse(event.data).key === ${JSON.stringify(readingKey({ kind: "shell" }))}) {
              window.heldShellFrames++;
              return;
            }
            handler.call(this, event);
          });
        }
      });
    }`,
  });
  const custody = JSON.parse(await readFile(join(evidence, "custody.json"), "utf8"));
  const rows = async () =>
    JSON.parse(await readFile(join(custody.home, ".local-state", "state", "places.json"), "utf8"))
      .places as { id: string; fields: Record<string, unknown> }[];
  try {
    await start(p);
    await address(p, "/pods");
    await p.send("Runtime.evaluate", { expression: "window.holdShell = true" });
    await find(p, `/settings?section=pea&lane=${lane}`);
    const committed = await p.until(
      async () => (await rows()).find(({ fields }) => fields.lane === lane),
      "the host saved the opened Place",
    );
    await p.until(
      () => p.read<boolean>("window.heldShellFrames > 0"),
      "the stream withheld the host's update",
    );
    await p.until(() => p.has(/^Try again$/), "opening ends with a retry", 45_000);
    expect(await p.text()).toContain("The app took too long to load your tabs.");
    expect(await p.text()).not.toContain("Opening this Place");
    await p.dump(evidence, "stream-timeout");
    await p.send("Runtime.evaluate", { expression: "window.holdShell = false" });
    await p.click(/^Try again$/);
    await at(p, committed.id);
    expect((await rows()).filter(({ fields }) => fields.lane === lane)).toEqual([committed]);
    await p.dump(evidence, "stream-recovered");
    await writeFile(
      process.env.E2E_RESULT_PATH!,
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "stream-failure");
    throw error;
  } finally {
    await p.send("Page.removeScriptToEvaluateOnNewDocument", instrument);
    await p.close();
  }
});
