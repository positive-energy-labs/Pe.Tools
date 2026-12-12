import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gestures, openBrowser } from "@pe/browser";
import { exited, stopOwned, wait } from "./owned-runtime.ts";

const started = performance.now();
const root = await mkdtemp(join(tmpdir(), "pe-boot-"));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PE_LANE: "dev",
  PE_TOOLS_PRODUCT_HOME: join(root, "home"),
  PE_TOOLS_SHARED_ROOT: join(root, "firm"),
  LOCALAPPDATA: join(root, "local"),
  APPDATA: join(root, "appdata"),
};
for (const key of [
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_TOOLS_FRONTEND_BASE_URL",
  "PE_SERVICE_LEASE_PATH",
  "PE_TEST_HOME_ROOT",
])
  delete env[key];

try {
  await mkdir(join(root, "home"), { recursive: true });
  await mkdir(join(root, "firm"), { recursive: true });
  const host = spawn(
    process.execPath,
    ["--import", "jiti/register", "src/dev.ts", "--no-revit", "--no-tray"],
    {
      cwd: new URL("../../apps/host/", import.meta.url),
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  let output = "";
  let spawnError: Error | undefined;
  host.once("error", (error) => {
    spawnError = error;
  });
  const capture = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-16000);
  };
  host.stdout?.on("data", capture);
  host.stderr?.on("data", capture);
  try {
    const origin = await wait(
      async () => {
        if (spawnError) throw spawnError;
        if (host.exitCode !== null || host.signalCode !== null)
          throw new Error("Source Host exited during startup");
        return /Browser: (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      },
      "source frontend URL",
      180_000,
    );
    const initialResponse = await fetch(origin, { signal: AbortSignal.timeout(180_000) });
    assert.ok(initialResponse.ok, `Source frontend returned HTTP ${initialResponse.status}`);
    assert.match(await initialResponse.text(), /<html\b/);
    const browser = await openBrowser({ mode: "headless", home: join(root, "browser") });
    try {
      const page = await browser.page();
      try {
        const exceptions: unknown[] = [];
        const networkUrls: string[] = [];
        const pendingRequests = new Map<string, { url: string; postData?: string }>();
        const readResponses: Array<{ url: string; status: number; read?: string }> = [];
        page.subscribe(({ method, params }) => {
          if (method === "Runtime.exceptionThrown") exceptions.push(params);
          if (method === "Network.requestWillBeSent") {
            const p = params as
              | { requestId?: string; request?: { url?: unknown; postData?: unknown } }
              | undefined;
            const url = p?.request?.url;
            if (typeof url === "string") {
              networkUrls.push(url);
              if (typeof p?.requestId === "string") {
                pendingRequests.set(p.requestId, {
                  url,
                  postData:
                    typeof p.request?.postData === "string" ? p.request.postData : undefined,
                });
              }
            }
          }
          if (method === "Network.responseReceived") {
            const p = params as
              | { requestId?: string; response?: { url?: unknown; status?: unknown } }
              | undefined;
            const url = p?.response?.url;
            const status = p?.response?.status;
            if (typeof url === "string" && typeof status === "number") {
              const req = p?.requestId ? pendingRequests.get(p.requestId) : undefined;
              let readName: string | undefined;
              if (req?.postData) {
                try {
                  const parsed = JSON.parse(req.postData) as { read?: unknown };
                  if (typeof parsed.read === "string") readName = parsed.read;
                } catch {
                  // Ignore non-JSON bodies.
                }
              }
              try {
                if (new URL(url).pathname === "/pe/reads/value") {
                  readResponses.push({ url, status, read: readName });
                }
              } catch {
                // Ignore invalid URLs.
              }
            }
          }
        });
        await page.send("Runtime.enable");
        await page.send("Network.enable");
        const navigation = await page.send("Page.navigate", { url: origin });
        assert.equal(navigation.errorText, undefined);
        const browserInput = gestures(page);
        let observed;
        let click;
        try {
          await wait(
            async () => {
              assert.deepEqual(exceptions, [], "browser threw during startup");
              observed = await page.evaluate(() => ({
                ready: document.readyState,
                manual: !!document.querySelector("#pe-manual:popover-open"),
                alert: document.querySelector('[role="alert"]')?.textContent ?? null,
              }));
              if (observed.alert || observed.ready !== "complete") return;
              if (observed.manual) return observed;
              click = await browserInput.click({
                role: "button",
                name: "How this tool works (Alt+/)",
              });
            },
            "interactive product shell",
            60_000,
          );
        } catch (error) {
          console.error("Last browser observation", observed, click);
          throw error;
        }
        // P-038a / D-001 real-Chromium witness: /settings makes zero /pe/reading calls and
        // has bounded /pe/reads/value traffic with no idle re-subscribe storm.
        const settingsNav = await page.send("Page.navigate", { url: `${origin}/settings` });
        assert.equal(settingsNav.errorText, undefined);
        await wait(
          async () => {
            assert.deepEqual(exceptions, [], "browser threw on /settings");
            const state = await page.evaluate(() => ({
              ready: document.readyState,
              pathname: location.pathname,
              hasPlace: new URLSearchParams(location.search).has("place"),
              hasSettingsSelect: !!document.querySelector('select[aria-label="Setting owner"]'),
              alert: document.querySelector('[role="alert"]')?.textContent ?? null,
            }));
            if (state.alert) throw new Error(`/settings showed alert: ${state.alert}`);
            return state.ready === "complete" &&
              state.pathname === "/settings" &&
              state.hasPlace &&
              state.hasSettingsSelect
              ? state
              : undefined;
          },
          "settled /settings route",
          60_000,
        );
        // Let the one-shot post-Place read burst (shell, thread-work, work.timeline) settle
        // after PUT /pe/places updates `?place=` before measuring the 2s steady-state idle window.
        await new Promise((resolve) => setTimeout(resolve, 300));
        const pathOf = (raw: string) => {
          try {
            return new URL(raw).pathname;
          } catch {
            return "";
          }
        };
        const readsValueBeforeIdle = networkUrls.filter(
          (url) => pathOf(url) === "/pe/reads/value",
        ).length;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        assert.deepEqual(exceptions, [], "browser threw during /settings idle window");
        const retiredReadingCalls = networkUrls.filter((url) => pathOf(url) === "/pe/reading");
        const readsValueTotal = networkUrls.filter(
          (url) => pathOf(url) === "/pe/reads/value",
        ).length;
        const readsValueDuringIdle = readsValueTotal - readsValueBeforeIdle;
        assert.equal(
          retiredReadingCalls.length,
          0,
          `Expected zero retired /pe/reading calls, saw ${retiredReadingCalls.length}`,
        );
        assert.ok(
          readsValueDuringIdle <= 2,
          `Expected bounded /pe/reads/value calls during /settings 2s idle window (<=2), saw ${readsValueDuringIdle} (total=${readsValueTotal})`,
        );
        assert.ok(
          readsValueTotal <= 30,
          `Expected bounded total /pe/reads/value calls (<=30), saw ${readsValueTotal}`,
        );

        // D-004 real-Chromium witness: zero 501/404 on /pe/reads/value and work.timeline returns 200.
        const badReadResponses = readResponses.filter((r) => r.status === 501 || r.status === 404);
        assert.deepEqual(
          badReadResponses,
          [],
          `Expected zero 501/404 responses on /pe/reads/value, saw ${JSON.stringify(badReadResponses)}`,
        );
        const workTimelineResponses = readResponses.filter((r) => r.read === "work.timeline");
        assert.ok(
          workTimelineResponses.some((r) => r.status === 200),
          `Expected work.timeline to return HTTP 200 on /settings, saw ${JSON.stringify(workTimelineResponses)}`,
        );

        // D-003 real-Chromium witness: /settings ducts firm tier Stage + Save succeeds with zero [role="alert"].
        await page.evaluate(() => {
          const select = document.querySelector<HTMLSelectElement>(
            'select[aria-label="Setting owner"]',
          );
          if (!select) throw new Error("Missing Setting owner select");
          if (select.value !== "ducts") {
            const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
            set?.call(select, "ducts");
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
              stageBtn: !!document.querySelector('button[aria-label="Stage ducts firm settings"]'),
              saveBtn: !!document.querySelector('button[aria-label="Save ducts settings at firm"]'),
              alert: document.querySelector('[role="alert"]')?.textContent ?? null,
            }));
            if (ready.alert) throw new Error(`/settings ducts firm showed alert: ${ready.alert}`);
            return ready.editor && ready.stageBtn && ready.saveBtn ? ready : undefined;
          },
          "ducts firm settings editor",
          30_000,
        );
        // Focus the CodeMirror JSON editor, replace its content via real CDP keyboard/text input, then Stage.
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
          modifiers: 2, // Control
        });
        await page.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "a",
          code: "KeyA",
          modifiers: 2,
        });
        await page.send("Input.insertText", {
          text: JSON.stringify({ designFriction: 0.09 }, null, 2),
        });
        await wait(
          async () => {
            const state = await page.evaluate(() => {
              const btn = document.querySelector<HTMLButtonElement>(
                'button[aria-label="Stage ducts firm settings"]',
              );
              return {
                disabled: btn?.getAttribute("aria-disabled") ?? null,
                alert: document.querySelector('[role="alert"]')?.textContent ?? null,
              };
            });
            if (state.alert) throw new Error(`/settings typing showed alert: ${state.alert}`);
            return state.disabled !== "true" ? state : undefined;
          },
          "Stage button enabled after typing",
          15_000,
        );
        await browserInput.click({ role: "button", name: "Stage ducts firm settings" });
        await wait(
          async () => {
            assert.deepEqual(exceptions, [], "browser threw during Stage");
            const state = await page.evaluate(() => {
              const saveBtn = document.querySelector<HTMLButtonElement>(
                'button[aria-label="Save ducts settings at firm"]',
              );
              return {
                saveDisabled: saveBtn?.getAttribute("aria-disabled") ?? null,
                alert: document.querySelector('[role="alert"]')?.textContent ?? null,
              };
            });
            if (state.alert) throw new Error(`/settings Stage showed alert: ${state.alert}`);
            return state.saveDisabled !== "true" ? state : undefined;
          },
          "Save button enabled after Stage",
          30_000,
        );
        await browserInput.click({ role: "button", name: "Save ducts settings at firm" });
        await wait(
          async () => {
            assert.deepEqual(exceptions, [], "browser threw during Save");
            const state = await page.evaluate(() => {
              const saveBtn = document.querySelector<HTMLButtonElement>(
                'button[aria-label="Save ducts settings at firm"]',
              );
              return {
                saveDisabled: saveBtn?.getAttribute("aria-disabled") ?? null,
                saveBusy: saveBtn?.getAttribute("aria-busy") ?? null,
                alert: document.querySelector('[role="alert"]')?.textContent ?? null,
              };
            });
            if (state.alert) throw new Error(`/settings Save showed alert: ${state.alert}`);
            return state.saveDisabled === "true" && state.saveBusy !== "true" ? state : undefined;
          },
          "Save completed cleanly",
          30_000,
        );
        const savedDisk = JSON.parse(
          await readFile(join(root, "firm", "Settings", "ducts.json"), "utf8"),
        ) as { designFriction?: number };
        assert.equal(savedDisk.designFriction, 0.09, "Expected saved ducts firm settings on disk");
        const postSaveBadReads = readResponses.filter((r) => r.status === 501 || r.status === 404);
        assert.deepEqual(
          postSaveBadReads,
          [],
          `Expected zero 501/404 responses on /pe/reads/value after Stage+Save, saw ${JSON.stringify(postSaveBadReads)}`,
        );
      } finally {
        await page.release();
      }
    } finally {
      await browser.close();
    }
  } catch (error) {
    console.error(output);
    throw error;
  } finally {
    if (host.connected) host.disconnect();
    await exited(host, 15_000).catch(() => stopOwned(host));
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`Product boot smoke passed in ${Math.round((performance.now() - started) / 1000)}s`);
