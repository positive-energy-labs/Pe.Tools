import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gestures, type BrowserPage, type BrowserSession } from "@pe/browser";
import { Schema } from "effect";
import { bridgeSessionsListSchema } from "@pe/host-contracts/operation-types";
import { wait } from "./owned-runtime.ts";

export async function verifyProductRoutes(
  page: BrowserPage,
  origin: string,
  exceptions: unknown[],
) {
  const routes = {
    "/duct-systems": 'section[data-teach="e-systems"]',
    "/fans": 'section[data-teach="calc-roster"]',
    "/duct-loss": 'section[data-teach="wheel"]',
    "/rooms": 'section[aria-label="Rooms"]',
    "/takeoffs": 'section[data-teach="takeoffs"]',
    "/families": 'section[data-teach="families"]',
  };
  for (const [path, selector] of Object.entries(routes)) {
    const navigation = await page.send("Page.navigate", { url: `${origin}${path}` });
    assert.equal(navigation.errorText, undefined, path);
    try {
      await wait(
        async () => {
          assert.deepEqual(exceptions, [], `browser threw on ${path}`);
          const rendered = await page.evaluate(
            (pathname, pane, needsProject) => {
              if (location.pathname !== pathname || document.readyState !== "complete")
                return false;
              const region = document.querySelector(pane);
              if (!region) return false;
              if (!needsProject) return Boolean(region.getBoundingClientRect().width);
              // Linux has no Revit document. The route must mount its pane behind the visible gate.
              return Boolean(
                region.closest("[inert]") &&
                document.body.innerText.includes("Open a Revit document to use this tool."),
              );
            },
            path,
            selector,
            path !== "/duct-loss",
          );
          return rendered ? true : undefined;
        },
        `mounted product pane on ${path}`,
        15_000,
      );
    } catch (error) {
      console.error(
        await page.evaluate(() => ({
          path: location.pathname,
          ready: document.readyState,
          panes: Array.from(document.querySelectorAll("section[data-teach]"), (pane) => ({
            teach: pane.getAttribute("data-teach"),
            width: pane.getBoundingClientRect().width,
          })),
          visibleText: document.body.innerText.slice(0, 900),
        })),
      );
      throw error;
    }
    console.log(`  [ok] built route ${path}`);
  }
}

export interface ReadResponseRecord {
  readonly url: string;
  readonly status: number;
  readonly read?: string;
  readonly kind?: string;
}

export interface ActionResponseRecord {
  readonly url: string;
  readonly status: number;
}

export async function verifyFeedReconnect(
  browser: BrowserSession,
  page: BrowserPage,
  feedResponses: readonly ActionResponseRecord[],
) {
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  const responsesBefore = feedResponses.length;
  await withPage(browser, async (other) => {
    await other.send("Page.bringToFront");
    await wait(
      async () => (await page.evaluate(() => document.hidden)) || undefined,
      "settings tab became hidden",
      10_000,
    );
    await page.send("Page.bringToFront");
    await wait(
      async () =>
        feedResponses
          .slice(responsesBefore)
          .find(({ status, url }) => status === 200 && new URL(url).searchParams.has("after")),
      "visible settings tab resumed its live feed from its previous cursor",
      15_000,
    );
  });
  assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pathOf = (raw: string): string => {
  try {
    return new URL(raw).pathname;
  } catch {
    return "";
  }
};

async function withPage<T>(
  browser: BrowserSession,
  fn: (page: BrowserPage, exceptions: unknown[]) => Promise<T>,
): Promise<T> {
  const page = await browser.page();
  try {
    const exceptions: unknown[] = [];
    page.subscribe(({ method, params }) => {
      if (method === "Runtime.exceptionThrown") exceptions.push(params);
    });
    await page.send("Runtime.enable");
    return await fn(page, exceptions);
  } finally {
    await page.close().catch(() => page.release());
  }
}

async function fetchJsonInPage(
  page: BrowserPage,
  url: string,
  runtimeService: string,
  init?: { method?: string; body?: unknown; extraHeaders?: Record<string, string> },
) {
  return page.evaluate(
    async (
      targetUrl: string,
      svc: string,
      method: string,
      serializedBody: string | null,
      extra: Record<string, string>,
    ) => {
      const headers: Record<string, string> = { "x-pe-runtime-service": svc, ...extra };
      if (serializedBody !== null) headers["content-type"] = "application/json";
      const response = await fetch(targetUrl, {
        method,
        headers,
        ...(serializedBody !== null ? { body: serializedBody } : {}),
      });
      return {
        status: response.status,
        refusalHeader: response.headers.get("x-pe-refusal"),
        text: await response.text(),
      };
    },
    url,
    runtimeService,
    init?.method ?? "GET",
    init?.body !== undefined ? JSON.stringify(init.body) : null,
    init?.extraHeaders ?? {},
  );
}

async function openSettingsSection(page: BrowserPage, label: string): Promise<void> {
  await page.evaluate((sectionLabel: string) => {
    const details = document.querySelector<HTMLDetailsElement>(
      `details[aria-label="${sectionLabel}"]`,
    );
    if (!details) throw new Error(`Missing ${sectionLabel} section`);
    if (!details.open) details.querySelector<HTMLElement>("summary")?.click();
    return true;
  }, label);
}

/**
 * D-009 & D-008: Live Chromium `EventSource` `/feed?peRuntimeService=...` receives HTTP 200 (zero
 * 403s), and `POST /pe/reads/value` `{ read: "host.resource", args: { kind: "inventory" } }`
 * returns HTTP 200, decodes through `bridgeSessionsListSchema`, and yields zero decode failures.
 */
export async function verifyFeedAndHostInventory(options: {
  readonly page: BrowserPage;
  readonly runtimeService: string;
  readonly feedResponses: readonly ActionResponseRecord[];
  readonly readResponses: readonly ReadResponseRecord[];
  readonly consoleMessages: readonly string[];
}): Promise<void> {
  const { page, runtimeService, feedResponses, readResponses, consoleMessages } = options;
  const hasOwner = (raw: string) =>
    new URL(raw).searchParams.get("peRuntimeService") === runtimeService;
  const isInventory = (r: ReadResponseRecord) =>
    r.read === "host.resource" && r.kind === "inventory";
  await wait(
    async () =>
      feedResponses.some((r) => r.status === 200 && hasOwner(r.url)) &&
      readResponses.some((r) => isInventory(r) && r.status === 200)
        ? true
        : undefined,
    "live /feed SSE 200 and browser host.resource inventory 200",
    15_000,
  );
  assert.deepEqual(
    feedResponses.filter((r) => r.status === 403),
    [],
    "Expected 0 HTTP 403 responses on /feed",
  );
  const feed200 = feedResponses.filter((r) => r.status === 200 && hasOwner(r.url));
  assert.ok(feed200.length >= 1, `Expected >=1 /feed?peRuntimeService=... 200 response`);
  assert.deepEqual(
    readResponses.filter((r) => isInventory(r) && r.status !== 200),
    [],
    "Expected all browser host.resource inventory reads to return 200",
  );

  const invRes = await fetchJsonInPage(page, "/pe/reads/value", runtimeService, {
    method: "POST",
    body: { read: "host.resource", args: { kind: "inventory" } },
  });
  assert.equal(
    invRes.status,
    200,
    `host.resource inventory failed (${invRes.status}): ${invRes.text}`,
  );
  const decoded = Schema.decodeUnknownSync(bridgeSessionsListSchema)(
    (JSON.parse(invRes.text) as { value: unknown }).value,
  );
  assert.ok(Array.isArray(decoded.sessions), "Expected decoded inventory.sessions to be an array");

  const decodeError = "Host inventory does not decode.";
  const domText = await page.evaluate(() => document.documentElement.textContent ?? "");
  assert.ok(!domText.includes(decodeError), `DOM unexpectedly contained "${decodeError}"`);
  assert.ok(
    !consoleMessages.some((m) => m.includes(decodeError)),
    `Console unexpectedly contained "${decodeError}"`,
  );
  console.log(
    `  [ok] 0. D-009 /feed SSE (${feed200.length}x 200, 0x 403) & D-008 host.resource inventory decode (${decoded.sessions.length} sessions)`,
  );
}

/**
 * Invariant 1: `POST /actions/cancel` reaches the host, directly or through the dev proxy.
 * It fails closed with `401 context.missing` anonymously and reaches `actionCancel` with context.
 */
export async function verifyActionCancel(
  origin: string,
  page: BrowserPage,
  runtimeService: string,
): Promise<void> {
  const probeId = "00000000-0000-0000-0000-000000000000";
  const anon = await fetch(`${origin}/actions/cancel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: probeId }),
    signal: AbortSignal.timeout(15_000),
  });
  const anonText = await anon.text();
  const anonBody = JSON.parse(anonText) as {
    error?: { code?: string };
    refusal?: { code?: string };
  };
  assert.equal(anon.status, 401, `Expected anonymous POST /actions/cancel 401, got ${anon.status}`);
  assert.equal(anon.headers.get("x-pe-refusal"), "context.missing");
  assert.equal(anonBody?.error?.code ?? anonBody?.refusal?.code, "context.missing");

  const auth = await fetchJsonInPage(page, "/actions/cancel", runtimeService, {
    method: "POST",
    body: { id: probeId },
  });
  assert.equal(
    auth.status,
    404,
    `Expected authenticated POST /actions/cancel -> actionCancel 404, got ${auth.status}: ${auth.text}`,
  );
  assert.equal(auth.refusalHeader, "action.unknown");
  const authBody = JSON.parse(auth.text) as {
    error?: { code?: string; details?: { notDispatched?: boolean } };
    refusal?: { code?: string };
    notDispatched?: boolean;
  };
  assert.equal(authBody?.error?.code ?? authBody?.refusal?.code, "action.unknown");
  assert.equal(authBody?.error?.details?.notDispatched ?? authBody?.notDispatched, true);
  console.log("  [ok] 1. POST /actions/cancel: anon 401 context.missing, auth 404 action.unknown");
}

/** Invariant 2: Bare `/find` outside WebView2 fires 0 `/pe/*`, `/feed*`, or `/actions*` requests. */
export async function verifyBareFindSilent(browser: BrowserSession, origin: string): Promise<void> {
  await withPage(browser, async (findPage, exceptions) => {
    const urls: string[] = [];
    findPage.subscribe(({ method, params }) => {
      if (method === "Network.requestWillBeSent") {
        const url = (params as { request?: { url?: unknown } } | undefined)?.request?.url;
        if (typeof url === "string") urls.push(url);
      }
    });
    await findPage.send("Network.enable");
    const nav = await findPage.send("Page.navigate", { url: `${origin}/find` });
    assert.equal(nav.errorText, undefined);
    await wait(
      async () => {
        assert.deepEqual(exceptions, [], "browser threw on /find");
        const state = await findPage.evaluate(() => ({
          ready: document.readyState,
          hasInput: !!document.querySelector('input[aria-label="Find in Revit"]'),
        }));
        return state.ready === "complete" && state.hasInput ? state : undefined;
      },
      "settled /find route",
      30_000,
    );
    await pause(500);
    assert.deepEqual(exceptions, [], "browser threw during /find settle window");
    const forbidden = urls.filter((raw) => {
      const p = pathOf(raw);
      return (
        p === "/pe" || p.startsWith("/pe/") || p.startsWith("/feed") || p.startsWith("/actions")
      );
    });
    assert.deepEqual(
      forbidden,
      [],
      `Expected 0 /pe|/feed|/actions requests on bare /find, saw ${JSON.stringify(forbidden)}`,
    );
    console.log(
      "  [ok] 2. bare /find outside WebView2: 0 /pe|/feed|/actions requests, 0 exceptions",
    );
  });
}

/**
 * Invariant 3: `themeBoot` inline `<head>` parity with `setTheme`/`useTheme`, plus WebView2
 * auto-yield without `?shell` and opt-in honoring with `?shell`.
 */
export async function verifyThemeBootAndWebViewYield(
  browser: BrowserSession,
  origin: string,
): Promise<void> {
  await withPage(browser, async (themePage, exceptions) => {
    let loadResolvers: Array<() => void> = [];
    themePage.subscribe(({ method }) => {
      if (method === "Page.loadEventFired") {
        const pending = loadResolvers;
        loadResolvers = [];
        for (const resolve of pending) resolve();
      }
    });
    await themePage.send("Page.enable");

    const nextLoad = () =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out on Page.loadEventFired")),
          30_000,
        );
        loadResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });

    const waitReady = () =>
      wait(
        async () => {
          assert.deepEqual(exceptions, [], "browser threw during theme check");
          const s = await themePage.evaluate(() => {
            const place = new URLSearchParams(location.search).get("place");
            // A reload can already have a Place in the URL while the Desk is still loading it.
            const bound =
              place &&
              document.querySelector(
                `[data-desk-place="${CSS.escape(place)}"] [data-place-open][aria-current="page"]`,
              );
            return {
              ready:
                document.readyState === "complete" &&
                !!bound &&
                !!document.querySelector('details[aria-label="Appearance"]'),
              colorScheme: document.documentElement.style.colorScheme,
              stored: localStorage.getItem("pe.theme"),
            };
          });
          return s.ready ? s : undefined;
        },
        "settings appearance and its active Place ready for theme check",
        30_000,
      );

    const readSelectedTheme = async () => {
      await openSettingsSection(themePage, "Appearance");
      return wait(
        async () => {
          assert.deepEqual(exceptions, [], "browser threw reading Theme switcher");
          const selected = await themePage.evaluate(() => {
            const checked = document.querySelector<HTMLInputElement>(
              'fieldset[aria-label="Theme"] input[type="radio"]:checked',
            );
            return checked?.closest("label")?.textContent?.trim() ?? null;
          });
          return selected ?? undefined;
        },
        "Theme switcher radio state",
        15_000,
      );
    };

    const go = async (url?: string) => {
      const loaded = nextLoad();
      if (url) {
        const nav = await themePage.send("Page.navigate", { url });
        assert.equal(nav.errorText, undefined);
      } else {
        await themePage.send("Page.reload");
      }
      await loaded;
      return waitReady();
    };

    await go(`${origin}/settings`);
    await themePage.evaluate(() => (localStorage.setItem("pe.theme", "dark"), true));
    assert.equal((await go()).colorScheme, "dark");
    assert.equal(await readSelectedTheme(), "Dark");

    const input = gestures(themePage);
    for (const [label, stored, expectedScheme] of [
      ["Light", "light", "light"],
      ["Auto", "auto", ""],
    ] as const) {
      await readSelectedTheme();
      await input.click({ role: "radio", name: label });
      await wait(
        async () => {
          const s = await themePage.evaluate(() => ({
            scheme: document.documentElement.style.colorScheme,
            stored: localStorage.getItem("pe.theme"),
          }));
          return s.scheme === expectedScheme && s.stored === stored ? s : undefined;
        },
        `setTheme('${stored}')`,
        10_000,
      );
      assert.equal((await go()).colorScheme, expectedScheme);
    }

    await themePage.evaluate(() => (localStorage.setItem("pe.theme", "dark"), true));
    const { identifier } = await themePage.send("Page.addScriptToEvaluateOnNewDocument", {
      source:
        "window.chrome = { webview: { postMessage() {}, addEventListener() {}, removeEventListener() {} } };",
    });
    try {
      const yielded = await go(`${origin}/settings`);
      assert.equal(yielded.stored, "dark");
      assert.equal(yielded.colorScheme, "", "WebView2 without ?shell must auto-yield to ''");
      assert.equal(await readSelectedTheme(), "Auto");

      const honored = await go(`${origin}/settings?shell=tray`);
      assert.equal(honored.colorScheme, "dark", "WebView2 with ?shell=tray must honor dark");
      assert.equal(await readSelectedTheme(), "Dark");
    } finally {
      await themePage.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await themePage.evaluate(() => (localStorage.removeItem("pe.theme"), true));
    }
    assert.deepEqual(exceptions, [], "browser threw during theme checks");
    console.log("  [ok] 3. themeBoot + setTheme parity & WebView2 auto-yield (?shell opt-in)");
  });
}

async function editAndStageFirmDucts(
  page: BrowserPage,
  browserInput: ReturnType<typeof gestures>,
  exceptions: unknown[],
  payload: Record<string, unknown>,
): Promise<void> {
  await page.evaluate(() => {
    const cm = document.querySelector<HTMLElement>(".cm-content");
    if (!cm) throw new Error("Missing ducts firm CodeMirror editor");
    cm.focus();
    return true;
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "a",
    code: "KeyA",
    modifiers: 2,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "a",
    code: "KeyA",
    modifiers: 2,
  });
  await page.send("Input.insertText", { text: JSON.stringify(payload, null, 2) });
  await wait(
    async () => {
      assert.deepEqual(exceptions, [], "browser threw typing in FileEditor");
      const s = await page.evaluate(() => ({
        disabled:
          document
            .querySelector<HTMLButtonElement>('button[aria-label="Stage ducts firm settings"]')
            ?.getAttribute("aria-disabled") ?? null,
        alert: document.querySelector('[role="alert"]')?.textContent ?? null,
      }));
      if (s.alert) throw new Error(`/settings typing showed alert: ${s.alert}`);
      return s.disabled !== "true" ? s : undefined;
    },
    "Stage button enabled after typing",
    15_000,
  );
  await browserInput.click({ role: "button", name: "Stage ducts firm settings" });
  await wait(
    async () => {
      assert.deepEqual(exceptions, [], "browser threw during Stage");
      const s = await page.evaluate(() => ({
        disabled:
          document
            .querySelector<HTMLButtonElement>('button[aria-label="Save ducts settings at firm"]')
            ?.getAttribute("aria-disabled") ?? null,
        alert: document.querySelector('[role="alert"]')?.textContent ?? null,
      }));
      if (s.alert) throw new Error(`/settings Stage showed alert: ${s.alert}`);
      return s.disabled !== "true" ? s : undefined;
    },
    "Save button enabled after Stage",
    30_000,
  );
}

/**
 * Invariant 4: `/settings` firm tier first-save (`0.09`), overwrite (`0.1`), and real conflict
 * save (`409`) that surfaces the conflict cleanly while preserving the external disk edit (`0.15`).
 */
export async function verifySettingsFirmAndConflictSave(options: {
  readonly page: BrowserPage;
  readonly browserInput: ReturnType<typeof gestures>;
  readonly exceptions: unknown[];
  readonly root: string;
  readonly networkUrls: readonly string[];
  readonly readResponses: readonly ReadResponseRecord[];
  readonly actionResponses: readonly ActionResponseRecord[];
}): Promise<void> {
  const { page, browserInput, exceptions, root, networkUrls, readResponses, actionResponses } =
    options;
  const ductsPath = join(root, "firm", "Settings", "ducts.json");

  await page.evaluate(() => {
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Setting owner"]');
    if (!select) throw new Error("Missing Setting owner select");
    if (select.value !== "ducts") {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
        select,
        "ducts",
      );
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return true;
  });
  await browserInput.click({ role: "radio", name: "firm" });
  await wait(
    async () => {
      assert.deepEqual(exceptions, [], "browser threw selecting ducts firm tier");
      const ready = await page.evaluate(() => ({
        editor: !!document.querySelector(".cm-content"),
        stage: !!document.querySelector('button[aria-label="Stage ducts firm settings"]'),
        save: !!document.querySelector('button[aria-label="Save ducts settings at firm"]'),
        alert: document.querySelector('[role="alert"]')?.textContent ?? null,
      }));
      if (ready.alert) throw new Error(`/settings ducts firm showed alert: ${ready.alert}`);
      return ready.editor && ready.stage && ready.save ? ready : undefined;
    },
    "ducts firm settings editor",
    30_000,
  );

  for (const friction of [0.09, 0.1]) {
    await editAndStageFirmDucts(page, browserInput, exceptions, { designFriction: friction });
    await browserInput.click({ role: "button", name: "Save ducts settings at firm" });
    await wait(
      async () => {
        assert.deepEqual(exceptions, [], "browser threw during Save");
        const s = await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            'button[aria-label="Save ducts settings at firm"]',
          );
          return {
            disabled: btn?.getAttribute("aria-disabled") ?? null,
            busy: btn?.getAttribute("aria-busy") ?? null,
            alert: document.querySelector('[role="alert"]')?.textContent ?? null,
          };
        });
        if (s.alert) throw new Error(`/settings Save showed alert: ${s.alert}`);
        return s.disabled === "true" && s.busy !== "true" ? s : undefined;
      },
      `Save ${friction} completed cleanly`,
      30_000,
    );
    const disk = JSON.parse(await readFile(ductsPath, "utf8")) as { designFriction?: number };
    assert.equal(disk.designFriction, friction);
  }

  // Real conflict save (409): externally edit disk to 0.15 while editor holds basis 0.1.
  await writeFile(ductsPath, `${JSON.stringify({ designFriction: 0.15 }, null, 2)}\n`, "utf8");
  await editAndStageFirmDucts(page, browserInput, exceptions, { designFriction: 0.12 });
  const actionsBefore = actionResponses.length;
  await browserInput.click({ role: "button", name: "Save ducts settings at firm" });
  const conflict = await wait(
    async () => {
      assert.deepEqual(exceptions, [], "browser threw during conflict Save");
      const http409 = actionResponses.slice(actionsBefore).find((r) => r.status === 409);
      const alertText = await page.evaluate(
        () => document.querySelector('[role="alert"]')?.textContent?.trim() ?? null,
      );
      return http409 && alertText ? { status: http409.status, alertText } : undefined;
    },
    "409 conflict surfaced in UI",
    30_000,
  );
  assert.equal(conflict.status, 409);
  assert.match(conflict.alertText, /changed/i);
  const preserved = JSON.parse(await readFile(ductsPath, "utf8")) as { designFriction?: number };
  assert.equal(preserved.designFriction, 0.15, "Conflict Save must preserve external edit (0.15)");

  await browserInput.click({ role: "button", name: "Discard staged ducts firm settings" });
  await wait(
    async () =>
      (await page.evaluate(
        () =>
          document
            .querySelector<HTMLButtonElement>(
              'button[aria-label="Discard staged ducts firm settings"]',
            )
            ?.getAttribute("aria-disabled") === "true",
      ))
        ? true
        : undefined,
    "Discard staged conflict edit",
    15_000,
  );

  assert.equal(networkUrls.filter((u) => pathOf(u) === "/pe/reading").length, 0);
  assert.deepEqual(
    readResponses.filter((r) => r.status === 501 || r.status === 404),
    [],
  );
  assert.ok(readResponses.some((r) => r.read === "work.timeline" && r.status === 200));
  console.log(
    "  [ok] 4. FileEditor firm first-save (0.09), overwrite (0.1), conflict 409 preserving disk (0.15)",
  );
}

/** Invariant 5: Two-tab Place cross-window persistence (`pe.db`) & close without resurrection. */
export async function verifyTwoTabPlacePersistenceAndClose(options: {
  readonly browser: BrowserSession;
  readonly origin: string;
  readonly tab1: BrowserPage;
  readonly tab1Exceptions: unknown[];
  readonly settingsPlaceId: string;
  readonly runtimeService: string;
}): Promise<void> {
  const { browser, origin, tab1, tab1Exceptions, settingsPlaceId, runtimeService } = options;
  await withPage(browser, async (tab2, tab2Exceptions) => {
    const nav = await tab2.send("Page.navigate", {
      url: `${origin}/settings?place=${encodeURIComponent(settingsPlaceId)}`,
    });
    assert.equal(nav.errorText, undefined);
    await wait(
      async () => {
        assert.deepEqual(tab2Exceptions, [], "Tab 2 threw joining settings Place");
        const s = await tab2.evaluate(() => ({
          ready: document.readyState,
          pathname: location.pathname,
          place: new URLSearchParams(location.search).get("place"),
          hasHost: !!document.querySelector('details[aria-label="Host"]'),
        }));
        return s.ready === "complete" &&
          s.pathname === "/settings" &&
          s.place === settingsPlaceId &&
          s.hasHost
          ? s
          : undefined;
      },
      "Tab 2 joined settings Place",
      30_000,
    );

    await tab2.send("Page.bringToFront");
    await openSettingsSection(tab2, "Host");
    const placesAfterPatch = await wait(
      async () => {
        const res = await fetchJsonInPage(tab2, "/pe/places", runtimeService);
        if (res.status !== 200) return undefined;
        const body = JSON.parse(res.text) as {
          places: Array<{ id: string; route: string; fields?: Record<string, unknown> }>;
          hostStart: string;
          ticket: number;
        };
        return body.places.find((p) => p.id === settingsPlaceId)?.fields?.section === "host"
          ? body
          : undefined;
      },
      "Tab 2 Place patch persisted in pe.db",
      15_000,
    );

    await tab1.send("Page.bringToFront");
    await wait(
      async () => {
        assert.deepEqual(tab1Exceptions, [], "Tab 1 threw during cross-tab Place patch");
        return (await tab1.evaluate(
          () =>
            document.querySelector<HTMLDetailsElement>('details[aria-label="Host"]')?.open ?? false,
        ))
          ? true
          : undefined;
      },
      "Tab 1 observed Tab 2 Place patch (section=host)",
      20_000,
    );

    // Open a neighbour Place (/ops) so both tabs move onto it when settingsPlaceId closes.
    const openedOps = await fetchJsonInPage(tab1, "/pe/places", runtimeService, {
      method: "PUT",
      body: {
        kind: "open-place",
        reads: {},
        requestId: crypto.randomUUID(),
        hostStart: placesAfterPatch.hostStart,
        ticket: placesAfterPatch.ticket,
        destination: { route: "ops", document: null, work: null },
      },
    });
    const opsBody = JSON.parse(openedOps.text) as { kind: string; place?: { id: string } };
    assert.equal(openedOps.status, 200);
    assert.equal(opsBody.kind, "place-saved");
    const opsPlaceId = opsBody.place!.id;

    for (const [label, targetPage] of [
      ["Tab 1", tab1],
      ["Tab 2", tab2],
    ] as const) {
      await targetPage.send("Page.bringToFront");
      await wait(
        async () =>
          (await targetPage.evaluate(
            (id: string) => !!document.querySelector(`[data-desk-place="${id}"]`),
            opsPlaceId,
          ))
            ? true
            : undefined,
        `${label} observed neighbour ops Place`,
        15_000,
      );
    }

    await tab2.evaluate((id: string) => {
      const btn = document.querySelector<HTMLButtonElement>(
        `[data-desk-place="${id}"] [data-place-x] button`,
      );
      if (!btn) throw new Error(`Missing close button for Place ${id}`);
      btn.click();
      return true;
    }, settingsPlaceId);

    for (const [label, targetPage, ex] of [
      ["Tab 2", tab2, tab2Exceptions],
      ["Tab 1", tab1, tab1Exceptions],
    ] as const) {
      await targetPage.send("Page.bringToFront");
      await wait(
        async () => {
          assert.deepEqual(ex, [], `${label} threw during cross-tab Place close`);
          const place = await targetPage.evaluate(() =>
            new URLSearchParams(location.search).get("place"),
          );
          return place === opsPlaceId ? place : undefined;
        },
        `${label} moved to neighbour ops Place after close`,
        20_000,
      );
    }
    await pause(300);
    const afterClose = JSON.parse(
      (await fetchJsonInPage(tab1, "/pe/places", runtimeService)).text,
    ) as { places: Array<{ id: string; route: string }> };
    assert.ok(!afterClose.places.some((p) => p.id === settingsPlaceId));
    assert.ok(!afterClose.places.some((p) => p.route === "settings"));
    assert.ok(afterClose.places.some((p) => p.id === opsPlaceId));
    console.log(
      "  [ok] 5. two-tab Place persistence (section=host) & cross-tab close without resurrection",
    );
  });
}

/**
 * Invariant 6: Live History `?at=` read-only view (recorded Work never leaks live Work, `Recorded ...`
 * banner + `409 history.read-only` write fence), non-redundant H1/H2/H3 guards (cross-document 409,
 * cross-route 409, anonymous/non-local 403 `history.local-only`), in-page SPA retained-Place
 * isolation (N1), `"Compare to now"` (the `/compare` route, recorded point vs live), `"Restore"`,
 * and `"Live"` return.
 */
export async function verifyLiveHistoryCompareAndRestore(options: {
  readonly browser: BrowserSession;
  readonly origin: string;
  readonly page: BrowserPage;
  readonly exceptions: unknown[];
  readonly runtimeService: string;
  readonly docAPlaceId: string;
}): Promise<void> {
  const { browser, origin, page, exceptions, runtimeService, docAPlaceId } = options;
  const docA = "doc:e2e-history-doc-a";
  const docB = "doc:e2e-history-doc-b";
  const instance = "takeoffs-main";
  const readUrlOf = (doc: string, route = "takeoffs") =>
    `/pe/route-state/${route}?target=${encodeURIComponent(doc)}`;
  const applyUrlOf = (doc: string, route = "takeoffs") =>
    `/pe/route-state/${route}/apply?target=${encodeURIComponent(doc)}`;

  const readWork = async (doc: string) => {
    const res = await fetchJsonInPage(page, readUrlOf(doc), runtimeService);
    assert.equal(res.status, 200, `work.get(${doc}) failed: ${res.text}`);
    const view = JSON.parse(res.text) as {
      revision: number;
      doc?: { edits?: Record<string, { edit?: { value?: unknown } }> };
    };
    return {
      revision: view.revision,
      value: view.doc?.edits?.["room-1:name"]?.edit?.value,
    };
  };

  const applyEdit = async (doc: string, expectedRevision: number, value: string, label: string) => {
    const res = await fetchJsonInPage(page, applyUrlOf(doc), runtimeService, {
      method: "POST",
      body: {
        patches: [{ path: ["edits", "room-1:name", "edit"], value: { value } }],
        expectedRevision,
        label,
        press: crypto.randomUUID(),
      },
    });
    const body = JSON.parse(res.text) as { ok?: boolean; revision?: number };
    assert.equal(res.status, 200, `work.apply (${label}) failed: ${res.text}`);
    assert.equal(body.ok, true);
    return body.revision!;
  };

  // Seed two distinct documents: Doc A (rev 1) and Doc B (rev 1 -> checkpoint pointB -> rev 2).
  const revA1 = await applyEdit(docA, (await readWork(docA)).revision, "docA-v1", "Seed Doc A");
  const revB1 = await applyEdit(
    docB,
    (await readWork(docB)).revision,
    "docB-checkpoint-v1",
    "Seed Doc B checkpoint",
  );
  const poseRes = await fetchJsonInPage(page, "/pe/history", runtimeService, {
    method: "POST",
    body: {
      kind: "page",
      document: docB,
      pose: { instance, route: "takeoffs", page: {}, href: "/takeoffs" },
    },
  });
  assert.equal(poseRes.status, 200, `POST /pe/history pose failed: ${poseRes.text}`);
  const capRes = await fetchJsonInPage(page, "/pe/history", runtimeService, {
    method: "POST",
    body: { kind: "captured", document: docB },
  });
  assert.equal(capRes.status, 200, `POST /pe/history captured failed: ${capRes.text}`);
  const pointB = (JSON.parse(capRes.text) as { id: string }).id;
  const revB2 = await applyEdit(docB, revB1, "docB-live-v2", "Advance Doc B past checkpoint");

  await withPage(browser, async (historyPage, historyExceptions) => {
    const input = gestures(historyPage);
    const click = async (name: string) => {
      const res = await input.click({ role: "button", name });
      assert.equal(res.outcome, "done", `click(${name}) failed: ${JSON.stringify(res)}`);
    };
    let loadResolvers: Array<() => void> = [];
    const seenWorkGetUrls: Array<{ url: string; status: number; historyPoint: string | null }> = [];
    const workReqHeaders = new Map<string, string | null>();
    historyPage.subscribe(({ method, params }) => {
      if (method === "Page.loadEventFired") {
        const pending = loadResolvers;
        loadResolvers = [];
        for (const resolve of pending) resolve();
      }
      if (method === "Network.requestWillBeSent") {
        const p = params as
          | {
              requestId?: string;
              request?: { url?: unknown; headers?: Record<string, unknown> };
            }
          | undefined;
        if (typeof p?.requestId === "string" && typeof p.request?.url === "string") {
          let pointHeader: string | null = null;
          for (const [k, v] of Object.entries(p.request.headers ?? {})) {
            if (k.toLowerCase() === "x-pe-history-point" && typeof v === "string") {
              pointHeader = v;
              break;
            }
          }
          workReqHeaders.set(p.requestId, pointHeader);
        }
      }
      if (method === "Network.responseReceived") {
        const p = params as
          | { requestId?: string; response?: { url?: unknown; status?: unknown } }
          | undefined;
        if (typeof p?.response?.url === "string" && typeof p.response.status === "number") {
          try {
            const parsed = new URL(p.response.url);
            if (parsed.pathname === "/pe/route-state/takeoffs") {
              seenWorkGetUrls.push({
                url: `${parsed.pathname}${parsed.search}`,
                status: p.response.status,
                historyPoint:
                  typeof p.requestId === "string"
                    ? (workReqHeaders.get(p.requestId) ?? null)
                    : null,
              });
            }
          } catch {
            // Ignore invalid URLs.
          }
        }
      }
    });
    await historyPage.send("Page.enable");
    await historyPage.send("Network.enable");

    const navigateFullAndWaitHistoryBtn = async (url: string, label: string) => {
      loadResolvers = [];
      const loaded = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out loading ${label}`)), 30_000);
        loadResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const nav = await historyPage.send("Page.navigate", { url });
      assert.equal(nav.errorText, undefined);
      await loaded;
      await wait(
        async () => {
          assert.deepEqual(historyExceptions, [], `browser threw opening ${label}`);
          const s = await historyPage.evaluate(() => ({
            ready: document.readyState,
            hasHistory: !!document.querySelector('button[aria-label="History"]'),
          }));
          return s.ready === "complete" && s.hasHistory ? s : undefined;
        },
        `History button rendered on ${label}`,
        30_000,
      );
    };

    // Witness A (I-005 cross-document + cross-route + non-local H1/H2/H3 refusals):
    // Open Doc B's checkpoint against Doc A's target and verify Restore is withheld in UI.
    const mismatchUrl =
      `${origin}/takeoffs?at=${encodeURIComponent(pointB)}` +
      `&target=${encodeURIComponent(docA)}&atInstance=${encodeURIComponent(instance)}`;
    await navigateFullAndWaitHistoryBtn(mismatchUrl, "mismatched ?at=pointB&target=docA");
    await click("History");
    await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw opening mismatched History popover");
        const found = await historyPage.evaluate(() => {
          const shown = (el: Element | null) =>
            !!el && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
          const text = [
            ...document.querySelectorAll('[aria-label="Timeline controls"] [data-tone="caution"]'),
          ]
            .filter(shown)
            .map((el) => el.textContent?.trim() ?? "")
            .find((t) => t.startsWith("Recorded "));
          const hasLive = shown(document.querySelector('button[aria-label="Return to live"]'));
          const hasRestore = !!document.querySelector('button[aria-label="Restore recorded Work"]');
          return text && hasLive ? { text, hasRestore } : null;
        });
        if (!found) return undefined;
        assert.equal(
          found.hasRestore,
          false,
          "Cross-document checkpoint must NOT offer Restore recorded Work button",
        );
        return found;
      },
      "mismatched Recorded banner with Restore withheld",
      15_000,
    );

    // H1 witness (cross-document mismatch): forged Restore write against Doc A carrying pointB -> 409.
    const forgedCrossDoc = await fetchJsonInPage(historyPage, applyUrlOf(docA), runtimeService, {
      method: "POST",
      body: {
        patches: [
          { path: ["edits", "room-1:name", "edit"], value: { value: "docB-checkpoint-v1" } },
        ],
        expectedRevision: revA1,
        press: crypto.randomUUID(),
      },
      extraHeaders: {
        "x-pe-history-point": pointB,
        "x-pe-history-restore": pointB,
      },
    });
    assert.equal(
      forgedCrossDoc.status,
      409,
      `Expected 409 selection.document-mismatch on cross-doc Restore, got ${forgedCrossDoc.status}: ${forgedCrossDoc.text}`,
    );
    assert.match(forgedCrossDoc.text, /selection\.document-mismatch/);

    // H2 witness (same document, wrong route): forged Restore write against `fans` (no Work in pointB) -> 409.
    const forgedWrongRoute = await fetchJsonInPage(
      historyPage,
      applyUrlOf(docB, "fans"),
      runtimeService,
      {
        method: "POST",
        body: {
          patches: [{ path: ["edits", "fan-1:name", "edit"], value: { value: "wrong-route" } }],
          expectedRevision: 0,
          press: crypto.randomUUID(),
        },
        extraHeaders: {
          "x-pe-history-point": pointB,
          "x-pe-history-restore": pointB,
        },
      },
    );
    assert.equal(
      forgedWrongRoute.status,
      409,
      `Expected 409 history.unavailable on wrong-route Restore, got ${forgedWrongRoute.status}: ${forgedWrongRoute.text}`,
    );
    assert.match(forgedWrongRoute.text, /history\.unavailable/);

    // H3 witness (localHistory enforcement): anonymous loopback GET on matching pointB/docB/takeoffs
    // passes door-permission `read` and MUST fail closed at `localHistory` with 403 history.local-only.
    const anonHistoryCases: ReadonlyArray<Readonly<Record<string, string>>> = [
      { "x-pe-history-point": pointB },
      { "x-pe-history-point": pointB, "x-pe-history-restore": pointB },
    ];
    for (const extra of anonHistoryCases) {
      const anonHistoryWork = await fetch(`${origin}${readUrlOf(docB)}`, {
        headers: {
          "x-pe-runtime-service": runtimeService,
          ...extra,
        },
      });
      const anonHistoryText = await anonHistoryWork.text();
      assert.equal(
        anonHistoryWork.status,
        403,
        `Expected 403 history.local-only on anonymous historical work.get, got ${anonHistoryWork.status}: ${anonHistoryText}`,
      );
      assert.match(anonHistoryText, /history\.local-only/);
    }

    // Every ordinary write carrying x-pe-history-point must fail closed with 409 history.read-only.
    for (const [targetUrl, body] of [
      ["/pe/history", { kind: "captured", document: docB }],
      [
        applyUrlOf(docB),
        {
          patches: [{ path: ["edits", "room-1:name", "edit"], value: { value: "blocked" } }],
          expectedRevision: revB2,
          press: crypto.randomUUID(),
        },
      ],
      [
        "/actions",
        { id: crypto.randomUUID(), key: "settings.apply", target: { kind: "host" }, input: {} },
      ],
    ] as const) {
      const fenced = await fetchJsonInPage(historyPage, targetUrl, runtimeService, {
        method: "POST",
        body,
        extraHeaders: { "x-pe-history-point": pointB },
      });
      assert.equal(fenced.status, 409, `Expected 409 on ${targetUrl}, got ${fenced.status}`);
      assert.match(fenced.text, /history\.read-only/);
    }

    // Independent readback: neither Doc A nor Doc B changed after mismatch & fenced probes.
    assert.deepEqual(await readWork(docA), { revision: revA1, value: "docA-v1" });
    assert.deepEqual(await readWork(docB), { revision: revB2, value: "docB-live-v2" });

    // Witness B (N1 SPA retained-Place isolation + Recorded-vs-Live Work + Compare-now + Restore):
    // 1. Open the persisted `/takeoffs` Place bound to Doc A so `usePlace("takeoffs")` populates
    //    `held.current = { id: docAPlaceId, route: "takeoffs", document: docA }`.
    seenWorkGetUrls.length = 0;
    const docAPlaceUrl = `${origin}/takeoffs?place=${encodeURIComponent(docAPlaceId)}`;
    await navigateFullAndWaitHistoryBtn(docAPlaceUrl, "live /takeoffs Place bound to Doc A");
    await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw settling Doc A Place");
        const place = await historyPage.evaluate(() =>
          new URLSearchParams(location.search).get("place"),
        );
        const fetchedDocA = seenWorkGetUrls.some(
          (entry) =>
            entry.status === 200 && entry.historyPoint === null && entry.url === readUrlOf(docA),
        );
        return place === docAPlaceId && fetchedDocA ? true : undefined;
      },
      "live /takeoffs Place settled on Doc A (held.current populated)",
      20_000,
    );

    // 2. Stamp window marker and perform an IN-PAGE SPA navigation (ZERO page reload!) to
    //    `/takeoffs?at=<pointB>&target=<docB>&atInstance=takeoffs-main`. Under mutant N1
    //    (`const row = held.current`), retained `held.current` would force `document = docA`!
    seenWorkGetUrls.length = 0;
    const matchPath =
      `/takeoffs?at=${encodeURIComponent(pointB)}` +
      `&target=${encodeURIComponent(docB)}&atInstance=${encodeURIComponent(instance)}`;
    const spaStamped = await historyPage.evaluate((nextPath: string) => {
      const markerHost = window as unknown as Record<string, unknown>;
      markerHost.__peSameDocument = "n1-spa-no-reload";
      history.pushState({}, "", nextPath);
      window.dispatchEvent(new PopStateEvent("popstate"));
      return location.pathname + location.search;
    }, matchPath);
    assert.equal(spaStamped, matchPath);

    // Wait for SPA transition to fetch Doc B's checkpoint Work with `x-pe-history-point: pointB`.
    await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw during SPA ?at= navigation");
        const fetchedCheckpointB = seenWorkGetUrls.some(
          (entry) =>
            entry.status === 200 && entry.historyPoint === pointB && entry.url === readUrlOf(docB),
        );
        const hasHistory = await historyPage.evaluate(
          () => !!document.querySelector('button[aria-label="History"]'),
        );
        return fetchedCheckpointB && hasHistory ? true : undefined;
      },
      "SPA navigation to ?at=pointB&target=docB fetched checkpoint Work for Doc B",
      20_000,
    );
    // Prove ZERO page reload occurred during the Doc A -> ?at=pointB&target=docB transition!
    const stillSameDoc = await historyPage.evaluate(
      () => (window as unknown as Record<string, unknown>).__peSameDocument === "n1-spa-no-reload",
    );
    assert.equal(stillSameDoc, true, "Expected in-page SPA navigation without full reload");

    // 3. Recorded-vs-Live Work proof: while live Doc B is rev 2 ("docB-live-v2"), `work.get` under
    //    `x-pe-history-point: pointB` MUST return checkpoint rev 1 ("docB-checkpoint-v1"), NEVER live!
    const recordedWorkRes = await fetchJsonInPage(historyPage, readUrlOf(docB), runtimeService, {
      extraHeaders: { "x-pe-history-point": pointB },
    });
    assert.equal(recordedWorkRes.status, 200, `recorded work.get failed: ${recordedWorkRes.text}`);
    const recordedView = JSON.parse(recordedWorkRes.text) as {
      revision: number;
      doc?: { edits?: Record<string, { edit?: { value?: unknown } }> };
    };
    assert.equal(recordedView.revision, revB1, "Recorded ?at= work.get must return checkpoint rev");
    assert.equal(
      recordedView.doc?.edits?.["room-1:name"]?.edit?.value,
      "docB-checkpoint-v1",
      "Recorded ?at= work.get must NEVER leak live Work",
    );
    // Confirm explicit Restore opt-in (`x-pe-history-restore: pointB`) returns live revision for CAS.
    const liveOptInRes = await fetchJsonInPage(historyPage, readUrlOf(docB), runtimeService, {
      extraHeaders: {
        "x-pe-history-point": pointB,
        "x-pe-history-restore": pointB,
      },
    });
    assert.equal(liveOptInRes.status, 200);
    const liveOptInView = JSON.parse(liveOptInRes.text) as { revision: number };
    assert.equal(liveOptInView.revision, revB2);

    // 4. Open History popover: kills N1 if retained `held.current` (Doc A) overrode `document`!
    await click("History");
    const recordedBanner = await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw opening matching History popover");
        const found = await historyPage.evaluate(() => {
          const shown = (el: Element | null) =>
            !!el && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
          const text = [
            ...document.querySelectorAll('[aria-label="Timeline controls"] [data-tone="caution"]'),
          ]
            .filter(shown)
            .map((el) => el.textContent?.trim() ?? "")
            .find((t) => t.startsWith("Recorded "));
          const hasControls =
            shown(document.querySelector('button[aria-label="Compare to now"]')) &&
            shown(document.querySelector('button[aria-label="Restore recorded Work"]')) &&
            shown(document.querySelector('button[aria-label="Return to live"]'));
          return text && hasControls ? text : null;
        });
        return found ?? undefined;
      },
      "Recorded banner & Compare/Restore/Live controls",
      15_000,
    );
    assert.match(recordedBanner, /^Recorded /);

    // 5. Compare to now opens the dedicated Compare route for Doc B: the recorded point on the left,
    //    live on the right, both resolved by ONE host `decision.compare` and drawn side by side.
    const atPointHref = await historyPage.evaluate(() => location.pathname + location.search);
    await click("Compare to now");
    const compared = await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw opening Compare to now");
        const found = await historyPage.evaluate(() => {
          const sp = new URLSearchParams(location.search);
          const error = document.querySelector("[data-compare-error]")?.textContent?.trim();
          const request =
            document
              .querySelector("[data-compare-request]")
              ?.getAttribute("data-compare-request") ?? null;
          const rows = [
            ...document.querySelectorAll('[data-compare-work="takeoffs"] tr[data-path]'),
          ].map((tr) => ({
            path: tr.getAttribute("data-path"),
            change: tr.getAttribute("data-change"),
            left: (tr.querySelector('[data-side="left"]') as HTMLElement | null)?.innerText ?? null,
            right:
              (tr.querySelector('[data-side="right"]') as HTMLElement | null)?.innerText ?? null,
          }));
          return {
            pathname: location.pathname,
            target: sp.get("target"),
            left: sp.get("left"),
            right: sp.get("right"),
            from: sp.get("from"),
            error: error ?? null,
            request,
            rows,
          };
        });
        if (found.error) throw new Error(`Compare refused in the page: ${found.error}`);
        const row = found.rows.find(
          (r) => r.left === "docB-checkpoint-v1" && r.right === "docB-live-v2",
        );
        return found.pathname === "/compare" && found.request && row
          ? { ...found, request: found.request, row }
          : undefined;
      },
      "Compare to now drew Doc B's recorded point beside live",
      20_000,
    );
    assert.equal(compared.target, docB, "Compare to now must compare the viewed document (Doc B)");
    assert.equal(compared.left, `point:${pointB}`);
    assert.equal(compared.right, "live");
    assert.match(compared.from ?? "", /^\/takeoffs(\?|$)/, "Return to live lands on Takeoffs");
    assert.deepEqual(JSON.parse(compared.request), {
      document: docB,
      left: { kind: "point", pointId: pointB },
      right: { kind: "live" },
    });
    assert.equal(compared.row.change, "changed", "checkpoint vs live value must read as changed");
    assert.ok(
      !compared.rows.some((r) => r.left === "docA-v1" || r.right === "docA-v1"),
      "Doc A's Work must never appear in Doc B's comparison",
    );

    // The person's own browser Back returns to the recorded point; its History popover holds
    // Restore and Return to live.
    const visited = await historyPage.send("Page.getNavigationHistory");
    const previous = visited.entries[visited.currentIndex - 1];
    assert.ok(previous, "Compare must have been reached by a navigation from the History point");
    await historyPage.send("Page.navigateToHistoryEntry", { entryId: previous.id });
    await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw returning to the History point");
        const here = await historyPage.evaluate(() => ({
          href: location.pathname + location.search,
          hasHistory: !!document.querySelector('button[aria-label="History"]'),
        }));
        return here.href === atPointHref && here.hasHistory ? true : undefined;
      },
      "Back from Compare restored ?at=pointB&target=docB",
      15_000,
    );
    await click("History");
    await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw reopening History popover");
        const ready = await historyPage.evaluate(() => {
          const shown = (el: Element | null) =>
            !!el && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
          return (
            shown(document.querySelector('button[aria-label="Restore recorded Work"]')) &&
            shown(document.querySelector('button[aria-label="Return to live"]'))
          );
        });
        return ready ? true : undefined;
      },
      "Restore/Live controls after returning from Compare",
      15_000,
    );

    await click("Restore recorded Work");
    const restored = await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw during Restore");
        const currentB = await readWork(docB);
        return currentB.revision > revB2 && currentB.value === "docB-checkpoint-v1"
          ? currentB
          : undefined;
      },
      "Restore persisted Doc B recorded Work back onto live Doc B",
      15_000,
    );
    assert.equal(restored.value, "docB-checkpoint-v1");
    assert.ok(restored.revision > revB2);
    // Independent readback: Doc A must remain completely untouched after Doc B's Restore!
    assert.deepEqual(
      await readWork(docA),
      { revision: revA1, value: "docA-v1" },
      "Doc B Restore must never mutate Doc A's live Work",
    );

    await click("Return to live");
    await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw returning to Live");
        const p = await historyPage.evaluate(() => {
          const sp = new URLSearchParams(location.search);
          return { at: sp.get("at"), atInstance: sp.get("atInstance"), compare: sp.get("compare") };
        });
        return p.at === null && p.atInstance === null && p.compare === null ? p : undefined;
      },
      "Return to live cleared ?at/?atInstance/?compare",
      15_000,
    );
    assert.deepEqual(exceptions, [], "main page threw during History check");
    assert.deepEqual(historyExceptions, [], "history page threw during History check");
    console.log(
      `  [ok] 6. live History ?at= recorded-work (r${revB1}!=live r${revB2}), H1/H2 409 + H3 403 + 3x 409 fence, SPA N1 isolation, /compare point-vs-live, Restore Doc B (r${revB2}->r${restored.revision}, Doc A r${revA1} untouched), Live return`,
    );
  });
}
