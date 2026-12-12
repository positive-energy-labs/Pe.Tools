import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
        page.subscribe(({ method, params }) => {
          if (method === "Runtime.exceptionThrown") exceptions.push(params);
          if (method === "Network.requestWillBeSent") {
            const url = (params as { request?: { url?: unknown } } | undefined)?.request?.url;
            if (typeof url === "string") networkUrls.push(url);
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
