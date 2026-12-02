import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { readingKey } from "@pe/agent-contracts";
import { connect, CTRL, type Page } from "./cdp.ts";
import {
  priorPlaceHostStart,
  unknownField,
  withdrawn,
} from "../journey-fixtures/places.fixture.ts";

const chooser = '[role="listbox"][aria-label="Places and tools"]';
async function start(p: Page) {
  await p.open(process.env.E2E_WEB!);
  await p.until(() => p.has(/^Tool: .*; choose a Place$/), "the shell is ready", 45_000);
}
const place = async (p: Page) => new URL(await p.url()).searchParams.get("place");
const at = (p: Page, id: string) =>
  p.until(async () => (await place(p)) === id, `the browser shows Place ${id}`);
async function savedRows() {
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  const custody = JSON.parse(await readFile(join(evidence, "custody.json"), "utf8"));
  return JSON.parse(
    await readFile(join(custody.home, ".local-state", "state", "places.json"), "utf8"),
  ).places as { id: string; route: string; fields: Record<string, unknown> }[];
}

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

async function closeOnDesk(p: Page, id: string) {
  if (await p.has(/^Open the sidebar$/)) await p.click(/^Open the sidebar$/);
  await p.clickAt(
    `[data-desk-layer="sidebar"][data-shown] [data-place="${id}"] [data-place-x] button`,
  );
}

async function address(p: Page, path: string) {
  await find(p, path);
  return p.until(async () => {
    const url = new URL(await p.url());
    return url.pathname === new URL(path, url).pathname ? url.searchParams.get("place") : null;
  }, `${path} opens a Place`);
}

async function history(p: Page, by: -2 | -1 | 1) {
  const snapshot = await p.send("Page.getNavigationHistory");
  const entry = snapshot.entries[snapshot.currentIndex + by];
  expect(new URL(entry.url).origin).toBe(new URL(await p.url()).origin);
  await p.send("Page.navigateToHistoryEntry", { entryId: entry.id });
  await p.until(async () => {
    const current = await p.send("Page.getNavigationHistory");
    return current.entries[current.currentIndex]?.id === entry.id;
  }, "the browser reaches the requested history entry");
  return entry.id;
}

test("closed tabs fall back in place on Back, Forward and a direct load", async () => {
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
    await closeOnDesk(p, b);
    await p.until(async () => {
      const ids = (await savedRows()).map(({ id }) => id);
      return !ids.includes(b) && ids.includes(a) && ids.includes(c);
    }, "the host closed Pods and kept Settings and Ops");
    await at(p, c);
    await history(p, -1);
    await at(p, c);
    const rewritten = await history(p, -1);
    await at(p, c);
    await history(p, -1);
    await at(p, a);
    expect(await history(p, 1)).toBe(rewritten);
    await at(p, c);
    expect(await p.text()).not.toContain("This Place was closed");
    await p.dump(evidence, "history");
    await p.open(new URL(`/pods?place=${b}`, process.env.E2E_WEB!).href);
    await at(p, c);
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
    if (await p.has(/^Narrow the desk to its rail$/))
      await p.click(/^Narrow the desk to its rail$/);
    const id = await address(p, "/settings?section=none");
    await p.click(/^Pea providers/i, `[data-route-tab="${id}"]`);
    await at(p, id);
    await p.until(
      async () => (await savedRows()).find((row) => row.id === id)?.fields.section === "pea",
      "Settings still saves its declared field",
    );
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
    const providers = await address(p, "/settings?section=pea");
    await picker(p);
    expect(await p.has(/^Open another Place on this route$/)).toBe(false);
    await p.press("Escape");
    const recent = await address(p, "/settings?section=update");
    expect(recent).toBe(providers);
    expect((await savedRows()).filter(({ route }) => route === "settings")).toMatchObject([
      { id: providers, fields: { section: "update" } },
    ]);
    await p.open(new URL("/settings?section=pea", process.env.E2E_WEB!).href);
    await at(p, providers);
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
    expect(await address(p, "/settings?section=pea")).toBe(providers);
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
      window.openRequests = [];
      const nativeFetch = fetch;
      window.fetch = async (input, init) => {
        const act = init?.method === "PUT" && new URL(input, location.href).pathname === "/pe/places"
          ? JSON.parse(init.body) : null;
        if (act?.kind === "open-place" && act.destination?.fields?.lane === "held-place-stream-fixture")
          window.openRequests.push(act.requestId);
        const response = await nativeFetch(input, init);
        if (act?.kind === "open-place" && act.destination?.fields?.lane === "held-place-stream-fixture"
          && window.openRequests.length === 1) return new Promise(() => {});
        return response;
      };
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
  const rows = savedRows;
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
    const requests = await p.read<string[]>("window.openRequests");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toBe(requests[0]);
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

test("installed window Forward replaces a closed Place entry after reload", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  try {
    await start(p);
    await p.until(
      () => p.read<boolean>('document.documentElement.dataset.shell === "pwa"'),
      "the installed app window",
    );
    const a = await address(p, "/settings");
    const b = await address(p, "/pods");
    const c = await address(p, "/ops");
    await closeOnDesk(p, b);
    await p.until(async () => {
      const ids = (await savedRows()).map(({ id }) => id);
      return !ids.includes(b) && ids.includes(a) && ids.includes(c);
    }, "the host closed only Pods");
    await history(p, -2);
    await at(p, a);
    const previousDocument = await p.read<number>("performance.timeOrigin");
    await p.send("Page.reload", { ignoreCache: true });
    await p.until(
      () =>
        p.evaluate(
          (previous) =>
            performance.timeOrigin !== previous && document.documentElement.dataset.shell === "pwa",
          previousDocument,
        ),
      "the app window reloaded",
    );
    await history(p, 1);
    await at(p, c);
    await history(p, 1);
    await at(p, c);
    await p.dump(evidence, "installed-forward-after-reload");
    await writeFile(
      process.env.E2E_RESULT_PATH!,
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "installed-forward-failure");
    throw error;
  } finally {
    await p.close();
  }
});

test("Forward without the Navigation API replaces a closed Place entry after reload", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  const instrument = await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: 'Object.defineProperty(window, "navigation", { value: undefined });',
  });
  try {
    await start(p);
    expect(await p.read("typeof window.navigation")).toBe("undefined");
    const a = await address(p, "/settings");
    const b = await address(p, "/pods");
    const c = await address(p, "/ops");
    await closeOnDesk(p, b);
    await p.until(async () => {
      const ids = (await savedRows()).map(({ id }) => id);
      return !ids.includes(b) && ids.includes(a) && ids.includes(c);
    }, "only Pods closed");
    await history(p, -2);
    await at(p, a);
    const time = await p.read<number>("performance.timeOrigin");
    await p.send("Page.reload", { ignoreCache: true });
    await p.until(
      () => p.evaluate((before) => before !== performance.timeOrigin, time),
      "the browser reloaded",
    );
    await p.until(
      () => p.has(/^Tool: Settings; choose a Place$/),
      "Settings returned after reload",
    );
    expect(await p.read("typeof window.navigation")).toBe("undefined");
    await history(p, 1);
    await at(p, c);
    await history(p, 1);
    await at(p, c);
    await p.dump(evidence, "forward-without-navigation");
    await writeFile(
      process.env.E2E_RESULT_PATH!,
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "forward-without-navigation-failure");
    throw error;
  } finally {
    await p.send("Page.removeScriptToEvaluateOnNewDocument", instrument);
    await p.close();
  }
});

test("Back and Forward show the retargeted Settings tab", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  try {
    await start(p);
    const settings = await address(p, "/settings?section=pea");
    const ops = await address(p, "/ops");
    expect(await address(p, "/settings?section=update")).toBe(settings);
    const updateIsOpen = () =>
      p.evaluate(() =>
        [...document.querySelectorAll('[aria-label="settings"] [aria-expanded="true"]')].some(
          (button) => button.textContent?.trim().startsWith("Update"),
        ),
      );
    await p.until(updateIsOpen, "Settings shows Update");
    await history(p, -1);
    await at(p, ops);
    await history(p, -1);
    await at(p, settings);
    await p.until(updateIsOpen, "Back to Settings still shows Update");
    await history(p, 1);
    await at(p, ops);
    await history(p, 1);
    await at(p, settings);
    await p.until(updateIsOpen, "Forward to Settings still shows Update");
    expect((await savedRows()).filter(({ route }) => route === "settings")).toMatchObject([
      { id: settings, fields: { section: "update" } },
    ]);
    await p.dump(evidence, "settings-retargeted-history");
    await writeFile(
      process.env.E2E_RESULT_PATH!,
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "settings-retargeted-history-failure");
    throw error;
  } finally {
    await p.close();
  }
});

test("an expired browser open renews once without showing a refusal", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  const instrument = await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `{
      window.openAttempts = [];
      window.expireCount = 1;
      window.openFailuresDrawn = [];
      new MutationObserver(() => {
        const text = document.body?.innerText ?? "";
        if (text.includes("This tool didn’t open") || text.includes("This tool didn't open")
          || text.includes("open-expired") || text.includes("The host restarted before this tool opened"))
          window.openFailuresDrawn.push(text);
      }).observe(document, { childList: true, subtree: true, characterData: true });
      const nativeFetch = fetch;
      window.fetch = async (input, init) => {
        const act = init?.method === "PUT" && new URL(input, location.href).pathname === "/pe/places"
          ? JSON.parse(init.body) : null;
        if (act?.kind !== "open-place") return nativeFetch(input, init);
        if (window.expireCount > 0) {
          window.expireCount--;
          act.hostStart = ${JSON.stringify(priorPlaceHostStart)};
        }
        const response = await nativeFetch(input, { ...init, body: JSON.stringify(act) });
        const answer = await response.clone().json();
        window.openAttempts.push({ requestId: act.requestId, hostStart: act.hostStart, kind: answer.kind, reason: answer.reason });
        return response;
      };
    }`,
  });
  try {
    await start(p);
    const settings = await address(p, "/settings?section=update");
    const attempts = await p.read<
      {
        requestId: string;
        hostStart: string;
        kind: string;
        reason?: string;
      }[]
    >("window.openAttempts");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      hostStart: priorPlaceHostStart,
      kind: "refused",
      reason: "open-expired",
    });
    expect(attempts[1]).toMatchObject({ kind: "place-saved" });
    expect(attempts[1]!.hostStart).not.toBe(priorPlaceHostStart);
    expect(attempts[1]!.requestId).toBe(attempts[0]!.requestId);
    expect(await p.read("window.openFailuresDrawn")).toEqual([]);
    expect((await savedRows()).filter(({ route }) => route === "settings")).toMatchObject([
      { id: settings },
    ]);
    await p.dump(evidence, "expired-open-renewed");

    await p.send("Runtime.evaluate", { expression: "window.expireCount = 2" });
    await find(p, "/ops");
    await p.until(() => p.has(/^Open again$/), "a second refusal ends with Open again");
    expect(await p.text()).toContain("Couldn't confirm this opened.");
    expect(await p.text()).not.toContain("open-expired");
    expect(await p.read("window.openAttempts.length")).toBe(4);
    await p.dump(evidence, "expired-open-twice");
    await p.click(/^Open again$/);
    await p.until(
      async () => new URL(await p.url()).pathname === "/ops" && (await place(p)),
      "Open again opens Ops",
    );
    await writeFile(
      process.env.E2E_RESULT_PATH!,
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "expired-open-failure");
    throw error;
  } finally {
    await p.send("Page.removeScriptToEvaluateOnNewDocument", instrument);
    await p.close();
  }
});

test("an abandoned open is not renewed after Back", async () => {
  const p = await connect();
  const evidence = dirname(process.env.E2E_RESULT_PATH!);
  const instrument = await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `{
      window.opsRequests = 0;
      window.renewalReads = 0;
      const nativeFetch = fetch;
      window.fetch = async (input, init) => {
        const places = new URL(input, location.href).pathname === "/pe/places";
        if (places && (!init?.method || init.method === "GET")) window.renewalReads++;
        const act = init?.method === "PUT" && places
          ? JSON.parse(init.body) : null;
        if (act?.kind !== "open-place" || act.destination?.route !== "ops") return nativeFetch(input, init);
        if (++window.opsRequests !== 1) return nativeFetch(input, init);
        act.hostStart = ${JSON.stringify(priorPlaceHostStart)};
        const response = await nativeFetch(input, { ...init, body: JSON.stringify(act) });
        window.opsRefusal = (await response.clone().json()).reason;
        await new Promise(resolve => { window.releaseOpsReply = resolve; });
        return response;
      };
    }`,
  });
  try {
    await start(p);
    const settings = await address(p, "/settings");
    await find(p, "/ops");
    await p.until(
      () => p.read("typeof window.releaseOpsReply === 'function'"),
      "the host's stale reply is held",
    );
    expect(await p.read("window.opsRefusal")).toBe("open-expired");
    const reads = await p.read("window.renewalReads");
    await history(p, -1);
    await at(p, settings);
    await p.evaluate(() => {
      (window as unknown as { releaseOpsReply(): void }).releaseOpsReply();
      return new Promise((resolve) => setTimeout(() => resolve(true), 300));
    });
    expect(await p.read("window.opsRequests")).toBe(1);
    expect(await p.read("window.renewalReads")).toBe(reads);
    expect((await savedRows()).filter(({ route }) => route === "ops")).toEqual([]);
    await at(p, settings);
    await p.dump(evidence, "abandoned-open");
    await writeFile(
      process.env.E2E_RESULT_PATH!,
      JSON.stringify({ result: "PROVEN_BROWSER_SOURCE" }),
    );
  } catch (error) {
    await p.dump(evidence, "abandoned-open-failure");
    throw error;
  } finally {
    await p.send("Page.removeScriptToEvaluateOnNewDocument", instrument);
    await p.close();
  }
});
