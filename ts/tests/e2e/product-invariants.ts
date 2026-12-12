import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gestures, type BrowserPage, type BrowserSession } from "@pe/browser";
import { wait } from "./owned-runtime.ts";

export interface ReadResponseRecord {
  readonly url: string;
  readonly status: number;
  readonly read?: string;
}

export interface ActionResponseRecord {
  readonly url: string;
  readonly status: number;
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
 * Invariant 1: Dev-proxy forwards `POST /actions/cancel` to the real host (never SPA 404),
 * fails closed `401 context.missing` anonymously, and reaches `actionCancel` when authenticated.
 */
export async function verifyDevProxyActionCancel(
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
  console.log(
    "  [ok] 1. dev-proxy POST /actions/cancel: anon 401 context.missing, auth 404 action.unknown",
  );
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
          const s = await themePage.evaluate(() => ({
            ready: document.readyState,
            colorScheme: document.documentElement.style.colorScheme,
            stored: localStorage.getItem("pe.theme"),
            hasAppearance: !!document.querySelector('details[aria-label="Appearance"]'),
          }));
          return s.ready === "complete" && s.hasAppearance ? s : undefined;
        },
        "settings ready for theme check",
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
 * Invariant 6: Live History `?at=` read-only view (`Recorded ...` banner + `409 history.read-only`
 * write fence), `"Compare to now"` (`?compare=now`), `"Restore"` (`onRestore`), and `"Live"` return.
 */
export async function verifyLiveHistoryCompareAndRestore(options: {
  readonly browser: BrowserSession;
  readonly origin: string;
  readonly page: BrowserPage;
  readonly exceptions: unknown[];
  readonly runtimeService: string;
}): Promise<void> {
  const { browser, origin, page, exceptions, runtimeService } = options;
  const docKey = "doc:e2e-history-checkpoint-test";
  const instance = "takeoffs-main";
  const workReadUrl = `/pe/route-state/takeoffs?target=${encodeURIComponent(docKey)}`;
  const workApplyUrl = `/pe/route-state/takeoffs/apply?target=${encodeURIComponent(docKey)}`;

  const view0 = JSON.parse((await fetchJsonInPage(page, workReadUrl, runtimeService)).text) as {
    revision: number;
  };
  const applyEdit = async (expectedRevision: number, value: string, label: string) => {
    const res = await fetchJsonInPage(page, workApplyUrl, runtimeService, {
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

  const rev1 = await applyEdit(view0.revision, "checkpoint-v1", "Seed checkpoint work");
  const poseRes = await fetchJsonInPage(page, "/pe/history", runtimeService, {
    method: "POST",
    body: {
      kind: "page",
      document: docKey,
      pose: { instance, route: "takeoffs", page: {}, href: "/takeoffs" },
    },
  });
  assert.equal(poseRes.status, 200, `POST /pe/history pose failed: ${poseRes.text}`);

  const capRes = await fetchJsonInPage(page, "/pe/history", runtimeService, {
    method: "POST",
    body: { kind: "captured", document: docKey },
  });
  assert.equal(capRes.status, 200, `POST /pe/history captured failed: ${capRes.text}`);
  const pointId = (JSON.parse(capRes.text) as { id: string }).id;
  const rev2 = await applyEdit(rev1, "live-v2", "Advance live work past checkpoint");

  await withPage(browser, async (historyPage, historyExceptions) => {
    const url =
      `${origin}/takeoffs?at=${encodeURIComponent(pointId)}` +
      `&target=${encodeURIComponent(docKey)}&atInstance=${encodeURIComponent(instance)}`;
    const nav = await historyPage.send("Page.navigate", { url });
    assert.equal(nav.errorText, undefined);

    const input = gestures(historyPage);
    await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw opening ?at= checkpoint");
        const s = await historyPage.evaluate(() => ({
          ready: document.readyState,
          hasHistory: !!document.querySelector('button[aria-label="History"]'),
          alert: document.querySelector('[role="alert"]')?.textContent ?? null,
        }));
        if (s.alert) throw new Error(`?at= checkpoint rendered alert: ${s.alert}`);
        return s.ready === "complete" && s.hasHistory ? s : undefined;
      },
      "History button rendered on ?at= checkpoint",
      30_000,
    );

    await input.click({ role: "button", name: "History" });
    const recordedBanner = await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw opening History popover");
        const found = await historyPage.evaluate(() => {
          const text = [
            ...document.querySelectorAll('[aria-label="Timeline controls"] [data-tone="caution"]'),
          ]
            .map((el) => el.textContent?.trim() ?? "")
            .find((t) => t.startsWith("Recorded "));
          const hasControls =
            !!document.querySelector('button[aria-label="Compare to now"]') &&
            !!document.querySelector('button[aria-label="Restore recorded Work"]') &&
            !!document.querySelector('button[aria-label="Return to live"]');
          return text && hasControls ? text : null;
        });
        return found ?? undefined;
      },
      "Recorded banner & Compare/Restore/Live controls",
      15_000,
    );
    assert.match(recordedBanner, /^Recorded /);

    // Every write carrying x-pe-history-point must fail closed with 409 history.read-only.
    for (const [targetUrl, body] of [
      ["/pe/history", { kind: "captured", document: docKey }],
      [
        workApplyUrl,
        {
          patches: [{ path: ["edits", "room-1:name", "edit"], value: { value: "blocked" } }],
          expectedRevision: 0,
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
        extraHeaders: { "x-pe-history-point": pointId },
      });
      assert.equal(fenced.status, 409, `Expected 409 on ${targetUrl}, got ${fenced.status}`);
      assert.match(fenced.text, /history\.read-only/);
    }

    await input.click({ role: "button", name: "Compare to now" });
    const compareBanner = await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw toggling Compare to now");
        const found = await historyPage.evaluate(() => {
          const compare = new URLSearchParams(location.search).get("compare");
          const text = [
            ...document.querySelectorAll('[aria-label="Timeline controls"] [data-tone="caution"]'),
          ]
            .map((el) => el.textContent?.trim() ?? "")
            .find((t) => t.startsWith("Now · comparing to "));
          return compare === "now" && text ? text : null;
        });
        return found ?? undefined;
      },
      "Compare to now activated",
      15_000,
    );
    assert.match(compareBanner, /^Now · comparing to /);

    await input.click({ role: "button", name: "Restore recorded Work" });
    const restored = await wait(
      async () => {
        assert.deepEqual(historyExceptions, [], "browser threw during Restore");
        const res = await fetchJsonInPage(page, workReadUrl, runtimeService);
        if (res.status !== 200) return undefined;
        const view = JSON.parse(res.text) as {
          revision: number;
          doc?: { edits?: Record<string, { edit?: { value?: unknown } }> };
        };
        const value = view.doc?.edits?.["room-1:name"]?.edit?.value;
        return view.revision > rev2 && value === "checkpoint-v1"
          ? { revision: view.revision, value }
          : undefined;
      },
      "Restore persisted recorded Work back onto live Work",
      15_000,
    );
    assert.equal(restored.value, "checkpoint-v1");
    assert.ok(restored.revision > rev2);

    await input.click({ role: "button", name: "Return to live" });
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
      `  [ok] 6. live History ?at= read-only (3x 409 fence), compare-now, Restore (r${rev2}->r${restored.revision}), Live return`,
    );
  });
}
