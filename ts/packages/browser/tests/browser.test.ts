import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, expect, test } from "vite-plus/test";
import {
  attachBrowser,
  connectBrowser,
  dailyUserDataDirs,
  discoverDailyDebugEndpoint,
  gestures,
  isDailyUserDataDir,
  isInternalUiTarget,
  listBrowsers,
  openBrowser,
  type BrowserSession,
  type ObservationRecord,
} from "../src/index.ts";
import { fixtureServer } from "./fixtures/server.ts";

let server: Awaited<ReturnType<typeof fixtureServer>>;
const tempDirs: string[] = [];
const sessionsToClose: BrowserSession[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForPageReady(
  page: Awaited<ReturnType<BrowserSession["page"]>>,
  check: () => boolean = () =>
    location.href !== "about:blank" && document.readyState === "complete",
) {
  for (let end = Date.now() + 10_000; Date.now() < end; ) {
    if (await page.evaluate(check)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for page readiness");
}

beforeAll(async () => {
  server = await fixtureServer();
});

afterEach(async () => {
  for (const s of sessionsToClose.splice(0)) {
    await s.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

afterAll(async () => {
  await server?.close();
});

test("concurrent isolated browsers run independently and clean up temp profiles on close", async () => {
  const home = await makeTempDir("pe-browser-home-");
  const [a, b] = await Promise.all([
    openBrowser({ mode: "headless", home, direct: true }),
    openBrowser({ mode: "headless", home, direct: true }),
  ]);
  sessionsToClose.push(a, b);
  expect(a.info.id).not.toBe(b.info.id);
  expect(a.info.profile).not.toBe(b.info.profile);
  const profileA = a.info.profile!;

  const [pageA, pageB] = await Promise.all([
    a.page({ url: `${server.url}/` }),
    b.page({ url: `${server.url}/gestures` }),
  ]);
  await Promise.all([waitForPageReady(pageA), waitForPageReady(pageB)]);
  expect(await pageA.evaluate(() => location.pathname)).toBe("/");
  expect(await pageB.evaluate(() => location.pathname)).toBe("/gestures");

  await a.close();
  // Closing A leaves B alive and deletes A's ephemeral temp profile.
  expect(await pageB.evaluate(() => location.pathname)).toBe("/gestures");
  await expect(access(profileA)).rejects.toThrow();

  await b.close();
  expect(await listBrowsers({ home, direct: true })).toEqual([]);
});

test("session lifetime survives disconnect and reconnects cleanly", async () => {
  const home = await makeTempDir("pe-browser-session-");
  const launched = await openBrowser({
    id: "work",
    mode: "headless",
    home,
    lifetime: "session",
    direct: true,
  });
  await launched.disconnect();

  const live = await listBrowsers({ home, direct: true });
  expect(live.map((s) => s.id)).toContain("work");

  const reconnected = await connectBrowser("work", { home, direct: true });
  sessionsToClose.push(reconnected);
  const page = await reconnected.page({ url: `${server.url}/popup` });
  await waitForPageReady(page);
  expect(await page.evaluate(() => document.querySelector("h1")?.textContent ?? null)).toBe(
    "Native popup",
  );

  await reconnected.close();
  expect(await listBrowsers({ home, direct: true })).toEqual([]);
});

test("persistent profile retains cookies across browser close and relaunch", async () => {
  const home = await makeTempDir("pe-browser-persist-");
  const first = await openBrowser({ mode: "headless", home, persistent: true, direct: true });
  sessionsToClose.push(first);
  const page1 = await first.page({ url: `${server.url}/` });
  await waitForPageReady(page1);
  // Trigger real POST /sign-in which sets an HttpOnly session cookie and redirects to /account.
  await page1.evaluate((baseUrl) => {
    const form = document.createElement("form");
    form.method = "POST";
    form.action = `${baseUrl}/sign-in`;
    document.body.appendChild(form);
    form.submit();
    return true;
  }, server.url);
  for (let end = Date.now() + 10_000; Date.now() < end; ) {
    if (await page1.evaluate(() => location.pathname === "/account")) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(await page1.evaluate(() => document.body.textContent)).toContain(
    "Signed in as fixture-operator",
  );
  await first.close();

  const second = await openBrowser({ mode: "headless", home, persistent: true, direct: true });
  sessionsToClose.push(second);
  const page2 = await second.page({ url: `${server.url}/account` });
  await waitForPageReady(page2);
  expect(await page2.evaluate(() => document.body.textContent)).toContain(
    "Signed in as fixture-operator",
  );
  await second.close();
});

test("attached session preserves pre-existing user tabs and closes only created tabs", async () => {
  const home = await makeTempDir("pe-browser-attach-");
  const foreign = await openBrowser({
    mode: "headless",
    home: await makeTempDir("pe-foreign-"),
    direct: true,
  });
  sessionsToClose.push(foreign);
  const userTab = await foreign.page({ url: `${server.url}/popup` });
  await waitForPageReady(userTab);
  const userTargetId = userTab.targetId;

  const attached = await attachBrowser({ endpoint: foreign.info.endpoint, home, direct: true });
  sessionsToClose.push(attached);

  // Refuses closing a pre-existing borrowed user tab.
  const borrowed = await attached.page({ targetId: userTargetId });
  await expect(borrowed.close()).rejects.toMatchObject({ code: "BorrowedTarget" });
  await borrowed.release();

  // Creates its own tab, then closes ONLY that created tab on close().
  const created = await attached.page({ url: `${server.url}/gestures` });
  await waitForPageReady(created);
  const createdId = created.targetId;
  await attached.close();

  const remainingIds = (await foreign.targets()).map((t) => t.id);
  expect(remainingIds).toContain(userTargetId);
  expect(remainingIds).not.toContain(createdId);
});

test("snapshot produces compact @e1 refs that drive clicks and typing (including password inputs)", async () => {
  const home = await makeTempDir("pe-browser-snap-");
  const browser = await openBrowser({ mode: "headless", home, direct: true });
  sessionsToClose.push(browser);
  const page = await browser.page({ url: `${server.url}/gestures` });
  await waitForPageReady(
    page,
    () => document.readyState === "complete" && !!document.getElementById("log"),
  );

  // Also inject a password input to prove there is no arbitrary credential guardrail.
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.type = "password";
    input.setAttribute("aria-label", "Portal secret");
    document.body.appendChild(input);
    return true;
  });

  const snap = await page.snapshot();
  expect(snap.tree).toContain("Enabled action");
  const enabledRef = Object.values(snap.refs).find((r) => r.name === "Enabled action")?.ref;
  const secretRef = Object.values(snap.refs).find((r) => r.name === "Portal secret")?.ref;
  expect(enabledRef).toMatch(/^@e\d+$/);
  expect(secretRef).toMatch(/^@e\d+$/);

  const g = gestures(page);
  expect(await g.click(enabledRef!)).toMatchObject({ outcome: "done" });
  expect(await page.evaluate(() => document.getElementById("log")?.textContent ?? "")).toBe(
    "enabled;",
  );

  expect(await g.type(secretRef!, "hunter2")).toMatchObject({ outcome: "done" });
  expect(
    await page.evaluate(
      () => (document.querySelector('input[type="password"]') as HTMLInputElement).value,
    ),
  ).toBe("hunter2");
});

test("first-class download deterministically captures file bytes and filename", async () => {
  const home = await makeTempDir("pe-browser-dl-");
  const dlDir = await makeTempDir("pe-downloads-");
  const browser = await openBrowser({ mode: "headless", home, direct: true });
  sessionsToClose.push(browser);
  const page = await browser.page({ url: `${server.url}/` });
  await waitForPageReady(page);

  const result = await page.download(
    async () => {
      await page.evaluate((dlUrl) => {
        const a = document.createElement("a");
        a.href = dlUrl;
        a.download = "fixture.txt";
        document.body.appendChild(a);
        a.click();
        return true;
      }, `${server.url}/download`);
    },
    { downloadDir: dlDir, timeoutMs: 15_000 },
  );

  expect(result.filename).toBe("fixture.txt");
  expect(result.bytes).toBe(Buffer.byteLength("Pe native download\n"));
  expect(await readFile(result.path, "utf8")).toBe("Pe native download\n");
});

test("activeTab, observe events, and evaluate JSON validation work over real CDP", async () => {
  const home = await makeTempDir("pe-browser-obs-");
  const browser = await openBrowser({ mode: "headless", home, direct: true });
  sessionsToClose.push(browser);
  const page = await browser.page({ url: `${server.url}/popup` });
  await waitForPageReady(page);

  const active = await browser.activeTab();
  expect(active?.targetId).toBe(page.targetId);

  const records: ObservationRecord[] = [];
  const obs = await browser.observe(
    { targetId: page.targetId, methods: ["Runtime.consoleAPICalled"], durationMs: 5_000 },
    (r) => records.push(r),
  );
  await page.evaluate(() => {
    console.log("hello-cdp-observer");
    return true;
  });
  await new Promise((r) => setTimeout(r, 150));
  await obs.close();

  expect(records[0]).toEqual({ kind: "ready", targetId: page.targetId });
  expect(records.some((r) => r.kind === "event" && r.method === "Runtime.consoleAPICalled")).toBe(
    true,
  );
  expect(records.at(-1)).toMatchObject({ kind: "end", targetId: page.targetId, reason: "stopped" });

  // Evaluate rejects non-JSON arguments cleanly with not-sent.
  await expect(
    page.evaluate(((x: unknown) => String(x)) as never, undefined as never),
  ).rejects.toMatchObject({ code: "SerializationError", outcome: "not-sent" });
});

test("CLI round-trip: --help does not launch, launch -> snapshot -> click -> download -> stop", async () => {
  const home = await makeTempDir("pe-browser-cli-");
  const dlDir = await makeTempDir("pe-browser-cli-dl-");
  const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

  const runCli = async (...cliArgs: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--experimental-strip-types", cliPath, ...cliArgs],
      { timeout: 30_000 },
    );
    return stdout;
  };

  // Regression guard: `launch --help` must print help and launch nothing.
  const helpOut = JSON.parse(await runCli("launch", "--help", "--home", home));
  expect(helpOut.commands).toBeDefined();
  expect(await listBrowsers({ home, direct: true })).toEqual([]);

  const launched = JSON.parse(
    await runCli("launch", "--home", home, "--direct", "--id", "cli-test"),
  );
  expect(launched.id).toBe("cli-test");
  try {
    const targets = JSON.parse(await runCli("targets", "cli-test", "--home", home, "--direct"));
    const targetId = targets.find((t: { type: string }) => t.type === "page").id;

    // Navigate via BOM-prefixed params file to confirm UTF-8 BOM tolerance.
    const navFile = join(home, "nav.json");
    await writeFile(navFile, "\uFEFF" + JSON.stringify({ url: `${server.url}/gestures` }), "utf8");
    await runCli(
      "cli-test",
      "Page.navigate",
      "--target",
      targetId,
      "--params-file",
      navFile,
      "--home",
      home,
      "--direct",
    );
    await new Promise((r) => setTimeout(r, 300));

    const snap = JSON.parse(
      await runCli("cli-test", "snapshot", "--target", targetId, "--home", home, "--direct"),
    );
    const ref = Object.values(snap.refs as Record<string, { ref: string; name: string }>).find(
      (r) => r.name === "Enabled action",
    )?.ref;
    expect(ref).toMatch(/^@e\d+$/);

    const clicked = JSON.parse(
      await runCli(
        "cli-test",
        "click",
        "--target",
        targetId,
        "--ref",
        ref!,
        "--home",
        home,
        "--direct",
      ),
    );
    expect(clicked.outcome).toBe("done");

    const downloaded = JSON.parse(
      await runCli(
        "cli-test",
        "download",
        "--target",
        targetId,
        "--url",
        `${server.url}/download`,
        "--dir",
        dlDir,
        "--home",
        home,
        "--direct",
      ),
    );
    expect(downloaded.filename).toBe("fixture.txt");
    expect(await readFile(downloaded.path, "utf8")).toBe("Pe native download\n");
  } finally {
    await runCli("stop", "cli-test", "--home", home, "--direct").catch(() => undefined);
  }
  expect(await listBrowsers({ home, direct: true })).toEqual([]);
});

test("rejects unsafe session IDs, conflicting Chrome flags, and stale snapshot refs after navigation", async () => {
  const home = await makeTempDir("pe-browser-safety-");
  await expect(openBrowser({ home, id: "../escape", direct: true })).rejects.toMatchObject({
    code: "InvalidArgument",
  });
  await expect(openBrowser({ home, id: "profile", direct: true })).rejects.toMatchObject({
    code: "InvalidArgument",
  });
  await expect(
    openBrowser({ home, direct: true, args: ["--user-data-dir=/tmp/nope"] }),
  ).rejects.toMatchObject({ code: "InvalidArgument" });

  const browser = await openBrowser({ home, mode: "headless", direct: true });
  sessionsToClose.push(browser);
  const page = await browser.page({ url: `${server.url}/gestures` });
  await waitForPageReady(page);
  const snap = await page.snapshot();
  const enabledRef = Object.values(snap.refs).find((r) => r.name === "Enabled action")?.ref;
  expect(enabledRef).toMatch(/^@e\d+$/);

  // Navigate to a different document; old @eN ref must reject with StaleRef.
  await page.send("Page.navigate", { url: `${server.url}/cookie` });
  await waitForPageReady(page);
  await expect(gestures(page).click(enabledRef!)).rejects.toMatchObject({ code: "StaleRef" });
});

test("owner-marker safety preserves unrelated files and concurrent downloads never overwrite each other", async () => {
  const home = await makeTempDir("pe-browser-concurrent-");
  const dlDir = await makeTempDir("pe-browser-concurrent-dl-");
  const browser = await openBrowser({ home, mode: "headless", direct: true, id: "safe-id" });
  // Place an unrelated user note inside the session directory; closing must not delete it.
  const foreignFile = join(home, "safe-id", "keep-me.txt");
  await writeFile(foreignFile, "untouched", "utf8");

  const [p1, p2] = await Promise.all([
    browser.page({ url: "about:blank" }),
    browser.page({ url: "about:blank" }),
  ]);
  const [d1, d2] = await Promise.all([
    p1.download(
      async () => {
        await p1.send("Page.navigate", { url: `${server.url}/download` });
      },
      { downloadDir: dlDir, timeoutMs: 15_000 },
    ),
    p2.download(
      async () => {
        await p2.send("Page.navigate", { url: `${server.url}/download` });
      },
      { downloadDir: dlDir, timeoutMs: 15_000 },
    ),
  ]);
  expect(d1.guid).not.toBe(d2.guid);
  expect(d1.path).not.toBe(d2.path);
  expect(await readFile(d1.path, "utf8")).toBe("Pe native download\n");
  expect(await readFile(d2.path, "utf8")).toBe("Pe native download\n");

  await browser.close();
  expect(await readFile(foreignFile, "utf8")).toBe("untouched");
});

test("daily browser discovery covers Chrome, Edge, Helium, and Vivaldi and filters Vivaldi UI targets", async () => {
  const dirs = dailyUserDataDirs();
  const kinds = new Set(dirs.map((d) => d.kind));
  expect(kinds).toEqual(new Set(["chrome", "edge", "helium", "vivaldi"]));
  for (const entry of dirs) {
    expect(isDailyUserDataDir(entry.path)).toBe(true);
    expect(isDailyUserDataDir(join(entry.path, "Default"))).toBe(true);
  }

  // Vivaldi's built-in React chrome and DevTools frontends must not be mistaken for user web tabs.
  expect(
    isInternalUiTarget({
      url: "chrome-extension://mpognobbkildjkofajifpdfhcoklimli/window.html",
    }),
  ).toBe(true);
  expect(isInternalUiTarget({ url: "devtools://devtools/bundled/inspector.html" })).toBe(true);
  expect(isInternalUiTarget({ url: "https://mail.google.com/mail/u/0/#inbox" })).toBe(false);

  // Explicit profile discovery probes live DevToolsActivePort (works even when /json/version is absent, as in Helium & Chromium 144+).
  const home = await makeTempDir("pe-browser-helium-sim-");
  const live = await openBrowser({ home, mode: "headless", direct: true });
  sessionsToClose.push(live);
  const found = await discoverDailyDebugEndpoint(live.info.profile, "helium");
  expect(found.kind).toBe("helium");
  expect(found.endpoint).toBe(live.info.endpoint);
});
