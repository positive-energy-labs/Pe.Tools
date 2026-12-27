import { gestures, openBrowser } from "@pe/browser";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, DOC_KEY, jsonReply } from "./action-host.ts";

async function boot() {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  const host = await bootHost({
    webRoot: webClient,
    exchange: () => jsonReply({ verdict: "failed", code: "Unavailable" }, 409),
  });
  onTestFinished(() => host.close());
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  const input = gestures(page);
  const held: string[] = [];
  let holding = false;
  page.subscribe(({ method, params }) => {
    if (method !== "Fetch.requestPaused") return;
    const { requestId, request } = params as { requestId: string; request: { method: string } };
    if (holding && request.method === "PUT") held.push(requestId);
    else void page.send("Fetch.continueRequest", { requestId });
  });
  await page.send("Page.enable");
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/pe/places*" }] });
  const shown = () =>
    page.evaluate(() => ({
      path: location.pathname,
      placed: new URL(location.href).searchParams.has("place"),
      find: document.querySelector<HTMLInputElement>("#pe-find input[type=search]")?.value ?? null,
      picker: document.querySelector("[data-line-shell] [aria-expanded=true]") !== null,
    }));
  const reaches = (want: Partial<Awaited<ReturnType<typeof shown>>>) =>
    expect.poll(shown).toMatchObject(want);
  const drawn = () =>
    page.evaluate(
      () =>
        new Promise<boolean>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => done(true)))),
        ),
    );
  const go = (path: string) => page.send("Page.navigate", { url: `${host.baseUrl}${path}` });
  const openPicker = async () => {
    await expect
      .poll(() => input.click({ role: "button", name: /^Tool: / }))
      .toMatchObject({ outcome: "done" });
    await reaches({ picker: true });
  };
  const choose = async (words: string) => {
    const first = () =>
      page.evaluate(
        () =>
          [...document.querySelectorAll('[role="option"]:not([aria-expanded])')].find((row) =>
            row.checkVisibility(),
          )?.textContent ?? "",
      );
    await expect.poll(first).toContain(words);
    await input.press("Enter");
  };
  return {
    input,
    shown,
    reaches,
    drawn,
    go,
    visit: async (path: string) => {
      await go(path);
      await reaches({ path: path.split("?")[0], placed: true });
      await drawn();
    },
    find: async (text: string) => {
      await input.press("Control+Shift+K");
      await reaches({ find: "" });
      await page.send("Input.insertText", { text });
      await reaches({ find: text });
    },
    choose,
    openPicker,
    pick: async (name: string) => {
      await openPicker();
      await expect
        .poll(() => input.type("[data-line-shell] :popover-open input[type=search]", name))
        .toMatchObject({ outcome: "done" });
      await choose(name);
    },
    begins: async (start: () => Promise<unknown>) => {
      holding = true;
      await start();
      await expect.poll(() => held.length, { message: "the navigation is in flight" }).toBe(1);
    },
    finishes: async (path: string) => {
      holding = false;
      await page.send("Fetch.continueRequest", { requestId: held.pop()! });
      await reaches({ path, placed: true });
      await drawn();
    },
    back: () => page.evaluate(() => (history.back(), true)),
  };
}

const START = `/takeoffs?target=${DOC_KEY}`;

test("Find opened while a page is still loading keeps its words when the page arrives", async () => {
  const at = await boot();
  await at.begins(() => at.go(START));
  await at.find("duct");
  await at.finishes("/takeoffs");
  expect(await at.shown()).toMatchObject({ find: "duct" });
}, 60_000);

test("Find opened after following a link keeps its words when the page arrives", async () => {
  const at = await boot();
  await at.visit(START);
  await at.find("/settings");
  await at.begins(() => at.choose("Settings"));
  await at.reaches({ path: "/settings", placed: false, find: null });
  await at.find("duct");
  await at.finishes("/settings");
  expect(await at.shown()).toMatchObject({ find: "duct" });
}, 60_000);

test("Find opened after picking a tool keeps its words when the tool arrives", async () => {
  const at = await boot();
  await at.visit(START);
  await at.openPicker();
  await expect
    .poll(() => at.input.click({ role: "option", name: /Open a tool/ }))
    .toMatchObject({ outcome: "done" });
  await at.begins(() => at.input.click({ role: "option", name: /^Settings/ }));
  await at.reaches({ picker: false });
  await at.find("duct");
  await at.finishes("/settings");
  expect(await at.shown()).toMatchObject({ find: "duct" });
}, 60_000);

test("a line already open when a navigation begins closes when it lands", async () => {
  const at = await boot();
  await at.visit(START);
  await at.find("Settings");
  await at.begins(() => at.choose("Settings"));
  await at.finishes("/settings");
  await at.reaches({ path: "/settings", find: null });

  await at.pick("View adoption");
  await at.reaches({ path: "/takeoffs", placed: true, picker: false });

  await at.find("duct");
  await at.back();
  await at.reaches({ path: "/settings", find: null });

  await at.openPicker();
  await at.back();
  await at.reaches({ path: "/takeoffs", picker: false });

  await at.openPicker();
  await expect
    .poll(() => at.input.click({ role: "button", name: /^Close / }))
    .toMatchObject({ outcome: "done" });
  await at.reaches({ picker: false });
}, 60_000);
