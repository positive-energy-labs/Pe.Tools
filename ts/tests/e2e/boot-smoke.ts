import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { gestures, openBrowser } from "@pe/browser";
import { feedFactSchema, type FeedFact } from "@pe/host-contracts/agent";
import { startHostInstance } from "../../apps/host/scripts/host-instance.ts";
import { wait } from "./owned-runtime.ts";
import {
  verifyBareFindSilent,
  verifyActionCancel,
  verifyFeedAndHostInventory,
  verifyFeedReconnect,
  verifyLiveHistoryCompareAndRestore,
  verifyProductRoutes,
  verifySettingsFirmAndConflictSave,
  verifyThemeBootAndWebViewYield,
  verifyTwoTabPlacePersistenceAndClose,
  type ActionResponseRecord,
  type ReadResponseRecord,
} from "./product-invariants.ts";
import { takeLane } from "../../scripts/lane.ts";

await takeLane("suite");

const built = process.argv.includes("--built");
if (built) assert.ok(process.env.T3CODE_PE_DIR?.trim(), "Set T3CODE_PE_DIR to a built p3 checkout");
const started = performance.now();
const docAPlaceId = randomUUID();
const hostDir = new URL("../../apps/host/", import.meta.url);
const seedPlace = `import { createJiti } from "jiti";
const jiti = createJiti(process.cwd() + "/package.json");
const { resolveDesktopHostConfig } = await jiti.import("./src/desktop-config.ts");
const { writePeDb } = await jiti.import("./src/pe-db-kv.ts");
const { peDbSchema } = await jiti.import("@pe/host-internal/sqlite");
const cfg = resolveDesktopHostConfig();
const row = {
  id: process.env.PE_E2E_DOC_A_PLACE_ID,
  route: "takeoffs",
  document: "doc:e2e-history-doc-a",
  work: null,
  fields: {},
  at: new Date().toISOString(),
};
writePeDb(cfg.stateTree(), "place.seed", (tx) =>
  tx.insert(peDbSchema.place).values({ id: row.id, ord: 0, documentKey: row.document, payloadJson: JSON.stringify(row) }).run(),
);`;
const host = await startHostInstance({
  web: built || "source",
  seed: ({ root, firm }, env) => {
    mkdirSync(firm, { recursive: true });
    Object.assign(env, {
      PE_DEV_NO_REVIT: built ? undefined : "1",
      LOCALAPPDATA: join(root, "local"),
      APPDATA: join(root, "appdata"),
    });
    execFileSync(process.execPath, ["--input-type=module", "-e", seedPlace], {
      cwd: hostDir,
      env: { ...env, PE_E2E_DOC_A_PLACE_ID: docAPlaceId },
      stdio: "inherit",
    });
  },
});
try {
  const origin = host.webUrl;
  const initialResponse = await fetch(origin, { signal: AbortSignal.timeout(180_000) });
  assert.ok(initialResponse.ok, `Checkout frontend returned HTTP ${initialResponse.status}`);
  assert.match(await initialResponse.text(), /<html\b/);
  const wire = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      'import { peClientScript } from "@pe/product-catalog/catalog"; process.stdout.write(peClientScript());',
    ],
    { cwd: hostDir, encoding: "utf8" },
  );
  const web = { URL, URLSearchParams, Headers, Request, Response, fetch };
  const client = runInNewContext(wire, { ...web, pe: { fetch } });
  assert.equal(client.url("page.events", { params: { slug: "sample" } }), "/pages/sample/events");
  const library = await fetch(new URL("/pages/pe.js", origin));
  assert.equal(library.status, 200);
  const realm = {
    ...web,
    window: new EventTarget(),
    document: new EventTarget(),
    location: new URL("/pages/sample/", origin),
  };
  runInNewContext(await library.text(), realm, { filename: "/pages/pe.js" });
  assert.equal(runInNewContext("window.pe.slug", realm), "sample");
  await runInNewContext("window.pe.uiReady", realm);
  const browser = await openBrowser({ mode: "headless", home: join(host.paths.root, "browser") });
  try {
    const page = await browser.page();
    try {
      const exceptions: unknown[] = [];
      const consoleMessages: string[] = [];
      const networkUrls: string[] = [];
      const pendingRequests = new Map<string, { url: string; postData?: string }>();
      const feedResponses: ActionResponseRecord[] = [];
      const feedFacts: FeedFact[] = [];
      const readResponses: ReadResponseRecord[] = [];
      const actionResponses: ActionResponseRecord[] = [];
      let runtimeService: string | undefined;
      page.subscribe(({ method, params }) => {
        if (method === "Runtime.exceptionThrown") exceptions.push(params);
        if (method === "Runtime.consoleAPICalled") {
          const args =
            (params as { args?: Array<{ value?: unknown; description?: unknown }> })?.args ?? [];
          consoleMessages.push(args.map((a) => String(a.value ?? a.description ?? "")).join(" "));
        }
        if (method === "Log.entryAdded") {
          const text = (params as { entry?: { text?: unknown } })?.entry?.text;
          if (typeof text === "string") consoleMessages.push(text);
        }
        if (method === "Network.requestWillBeSent") {
          const p = params as
            | {
                requestId?: string;
                request?: {
                  url?: unknown;
                  postData?: unknown;
                  headers?: Record<string, unknown>;
                };
              }
            | undefined;
          const url = p?.request?.url;
          if (!runtimeService && p?.request?.headers) {
            for (const [k, v] of Object.entries(p.request.headers)) {
              if (k.toLowerCase() === "x-pe-runtime-service" && typeof v === "string" && v) {
                runtimeService = v;
                break;
              }
            }
          }
          if (typeof url === "string") {
            networkUrls.push(url);
            if (typeof p?.requestId === "string") {
              pendingRequests.set(p.requestId, {
                url,
                postData: typeof p.request?.postData === "string" ? p.request.postData : undefined,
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
            let readKind: string | undefined;
            if (req?.postData) {
              try {
                const parsed = JSON.parse(req.postData) as {
                  read?: unknown;
                  args?: { kind?: unknown };
                };
                if (typeof parsed.read === "string") readName = parsed.read;
                if (typeof parsed.args?.kind === "string") readKind = parsed.args.kind;
              } catch {}
            }
            try {
              const pathname = new URL(url).pathname;
              if (pathname === "/pe/reads/value") {
                readResponses.push({ url, status, read: readName, kind: readKind });
              } else if (pathname === "/actions") {
                actionResponses.push({ url, status });
              } else if (pathname === "/feed") {
                feedResponses.push({ url, status });
              }
            } catch {}
          }
        }
        if (built && method === "Network.eventSourceMessageReceived") {
          const event = params as { eventName?: string; data?: string };
          if (event.eventName === "fact" && event.data)
            feedFacts.push(feedFactSchema.parse(JSON.parse(event.data)));
        }
      });
      await page.send("Runtime.enable");
      await page.send("Log.enable");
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
      const settingsNav = await page.send("Page.navigate", { url: `${origin}/settings` });
      assert.equal(settingsNav.errorText, undefined);
      const settingsState = await wait(
        async () => {
          assert.deepEqual(exceptions, [], "browser threw on /settings");
          const state = await page.evaluate(() => ({
            ready: document.readyState,
            pathname: location.pathname,
            place: new URLSearchParams(location.search).get("place"),
            hasSettingsSelect: !!document.querySelector('select[aria-label="Setting owner"]'),
            alert: document.querySelector('[role="alert"]')?.textContent ?? null,
          }));
          if (state.alert) throw new Error(`/settings showed alert: ${state.alert}`);
          return state.ready === "complete" &&
            state.pathname === "/settings" &&
            state.place &&
            state.hasSettingsSelect
            ? state
            : undefined;
        },
        "settled /settings route",
        60_000,
      );
      const settingsPlaceId = settingsState.place!;
      assert.ok(runtimeService, "Expected browser API requests to carry x-pe-runtime-service");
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
      const readsValueTotal = networkUrls.filter((url) => pathOf(url) === "/pe/reads/value").length;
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

      await verifyFeedAndHostInventory({
        page,
        runtimeService,
        feedResponses,
        readResponses,
        consoleMessages,
      });
      await verifyActionCancel(origin, page, runtimeService);
      await verifyBareFindSilent(browser, origin);
      await verifyThemeBootAndWebViewYield(browser, origin);
      if (built) await verifyFeedReconnect(browser, page, feedResponses);
      const factsBeforeSave = feedFacts.length;
      const readsBeforeSave = readResponses.length;
      await verifySettingsFirmAndConflictSave({
        page,
        browserInput,
        exceptions,
        firm: host.paths.firm,
        networkUrls,
        readResponses,
        actionResponses,
      });
      if (built) {
        await wait(
          async () => {
            const changes = feedFacts.slice(factsBeforeSave).map(({ event }) => event);
            const work = changes.some(
              (event) => event.kind === "work" && event.key.includes("Settings/ducts.json"),
            );
            const command = changes.some(
              (event) =>
                event.kind === "command" &&
                event.key === "settings.apply" &&
                event.state === "succeeded",
            );
            const reads = readResponses.slice(readsBeforeSave);
            return work &&
              command &&
              reads.some((read) => read.read === "work.timeline" && read.status === 200)
              ? true
              : undefined;
          },
          "settings Work and command receipt on the resumed feed, with a successful timeline reread",
          15_000,
        );
        console.log(
          "  [ok] resumed feed carried Settings Work and command changes; timeline read refreshed",
        );
      }
      await verifyTwoTabPlacePersistenceAndClose({
        browser,
        origin,
        tab1: page,
        tab1Exceptions: exceptions,
        settingsPlaceId,
        runtimeService,
      });
      await verifyLiveHistoryCompareAndRestore({
        browser,
        origin,
        page,
        exceptions,
        runtimeService,
        docAPlaceId,
      });
      if (built) await verifyProductRoutes(page, origin, exceptions);
    } finally {
      await page.release();
    }
  } finally {
    await browser.close();
  }
} catch (error) {
  console.error(readFileSync(host.paths.log, "utf8").slice(-16_000));
  throw error;
} finally {
  await host.stop();
}
console.log(`Product boot smoke passed in ${Math.round((performance.now() - started) / 1000)}s`);
