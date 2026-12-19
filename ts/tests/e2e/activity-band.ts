// The activity band as a person drives it. A disposable root holds invented history written by the
// real recorder writers (ActivityHistory, RevitObservations, HostFacts) and the real sync spool
// import, closed before boot. The checkout Host with its Vite frontend serves /activity to headless
// Chromium; every press is trusted CDP input. The page must match the terminal's own paged answer
// (`pea host call`), page through more than 100 observations, show gaps, exclusions, the unknown
// end, synchronizes across every lane and the unobserved future, follow day, zone and refresh, and
// never show the private title. No Revit, Tray, provider or designer data.
//   From ts: pnpm test:browser:activity-band
//   ACTIVITY_BAND_OUT=<dir> keeps screenshots and the drive log there.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { checkoutBrowserOrigin, checkoutHostArgs, exited, wait } from "./owned-runtime.ts";

const log = (line: string) => process.stdout.write(`${line}\n`);
const until = <T>(what: string, check: () => Promise<T | undefined | false>, ms = 120_000) =>
  wait(async () => (await check()) || undefined, what, ms) as Promise<T>;

// The Host scripts and the Pea CLI resolve from the Host package.
process.chdir(resolve(import.meta.dirname, "../../apps/host"));
for (const key of [
  "PE_HOST_RUNTIME_ROOT",
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_TOOLS_FRONTEND_BASE_URL",
  "PE_CONTEXT",
  "PE_AGENT_SHELL",
  "PE_TEST_HOME_ROOT",
  "PE_SERVICE_LEASE_PATH",
])
  assert(!process.env[key], key);
for (const key of Object.keys(process.env)) if (key.startsWith("T3CODE_")) delete process.env[key];
const OUT = resolve(process.env.ACTIVITY_BAND_OUT ?? "../../../.artifacts/activity-band");
mkdirSync(OUT, { recursive: true });
const root = mkdtempSync(resolve("../../../.artifacts/activity-band-"));
log(
  `drive ${root} revision ${execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()}`,
);
// The test browser lives in the real profile's cache; everything else moves into the root.
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(process.env.HOME ?? "", ".cache/ms-playwright");
for (const [name, folder] of Object.entries({
  PE_TOOLS_PRODUCT_HOME: "home",
  PE_TOOLS_SHARED_ROOT: "firm",
  LOCALAPPDATA: "local",
  APPDATA: "app",
  HOME: "profile",
  XDG_CONFIG_HOME: "config",
  XDG_DATA_HOME: "data",
  XDG_CACHE_HOME: "cache",
})) {
  const dir = join(root, folder);
  mkdirSync(dir);
  process.env[name] = dir;
}
// The browser's own zone differs from both windows the drive names, so defaults are visible.
Object.assign(process.env, {
  PE_LANE: "dev",
  PE_DEV_NO_REVIT: "1",
  PE_DEV_NO_TRAY: "1",
  TZ: "America/New_York",
});
const { resolveDesktopHostConfig, desktopPeDbPath } =
  await import("../../apps/host/src/desktop-config.ts");
const { ActivityHistory } = await import("../../apps/host/src/activity.ts");
const { HostFacts } = await import("../../apps/host/src/host-facts.ts");
const { RevitObservations } = await import("../../apps/host/src/revit-observations.ts");
const { openPeDb } = await import("../../packages/host-internal/src/sqlite/pe-db.ts");
const { spool, basis, local1, local2, lifetime } =
  await import("../../apps/host/tests/sync-spool-fixtures.ts");
const { importSyncSpool } = await import("../../apps/host/src/sync-handoff.ts");
const { shellActivity } = await import("@pe/host-contracts/agent");
const cfg = resolveDesktopHostConfig();
const dbFile = desktopPeDbPath(cfg);
assert(dbFile.startsWith(root + sep));
process.env.PE_TOOLS_HOST_SERVICE_NAME = cfg.serviceName;

// ---- Invented history ---------------------------------------------------------------------------
const title = "private-" + randomUUID();
const ZONE = "Asia/Tokyo";
const DAY = "2026-02-01";
const B = Date.UTC(2026, 1, 1, 1); // 10:00 in Tokyo
const MIN = 60_000;
const revitA = { pid: 41, processStartMs: B - 60 * MIN };
const mail = { pid: 52, processStartMs: B - 90 * MIN };
const revitB = { pid: 41, processStartMs: B + 179 * MIN }; // same PID, a new process after a crash
const revitToday = { pid: 63, processStartMs: Date.now() - 60 * MIN };
const DENSE = 250;
const db = openPeDb(dbFile);
const recorder = new ActivityHistory(db);
const facts = new HostFacts(() => db, Date.now);
const revit = new RevitObservations(facts, recorder);
const sessions = { a: randomUUID(), b: randomUUID(), today: randomUUID() };
const sequence = { a: 0, b: 0, today: 0 };
type Who = keyof typeof sessions;
function sample(who: Who, at: number, event: Record<string, unknown>) {
  recorder.line(
    JSON.stringify({
      source: "tray",
      session: sessions[who],
      sequence: ++sequence[who],
      at,
      event,
    }),
  );
}
const front = (app: string, ps: { pid: number; processStartMs: number }, at: number) => ({
  kind: "foreground",
  app,
  ...ps,
  title,
  lastInputMs: at,
});
function run(who: Who, from: number, to: number, event: (at: number) => Record<string, unknown>) {
  for (let at = from; at <= to; at += 5000) sample(who, at, event(at));
}
const target = (key: typeof local1, openId: string) => ({
  key,
  fence: { ...basis(1).fence, openId },
});
try {
  // Session A: Revit 10:00–10:10 with two documents and a dense run of view switches.
  run("a", B, B + 5 * MIN, (at) => front("Revit", revitA, at));
  await revit.native(
    {
      source: "revit",
      at: B + 5 * MIN,
      target: target(local1, "open-a"),
      event: { kind: "active" },
    },
    revitA,
  );
  await revit.native(
    {
      source: "revit",
      at: B + 5 * MIN + 1,
      target: target(local2, "open-b"),
      event: { kind: "view", viewId: "7" },
    },
    revitA,
  );
  for (let i = 0; i < DENSE; i++)
    recorder.observe({
      source: "revit",
      at: B + 5 * MIN + 10 + i,
      target: target(local1, "open-a"),
      event: { kind: "view", viewId: String(100 + i) },
      ...revitA,
    });
  run("a", B + 5 * MIN + 5000, B + 10 * MIN, (at) => front("Revit", revitA, at));
  // 10:10–10:15 idle, 10:15–10:18 locked, 10:18–10:25 Mail, then the session stops answering.
  run("a", B + 10 * MIN + 5000, B + 15 * MIN, () => ({ kind: "idle", lastInputMs: B + 10 * MIN }));
  run("a", B + 15 * MIN + 5000, B + 18 * MIN, () => ({ kind: "locked" }));
  run("a", B + 18 * MIN + 5000, B + 25 * MIN, (at) => front("Mail", mail, at));
  // Session B after a reopen: Revit 13:00–13:30, then an explicit stop.
  run("b", B + 180 * MIN, B + 210 * MIN, (at) => front("Revit", revitB, at));
  sample("b", B + 210 * MIN + 1000, { kind: "stop" });
  // A save and a tracker-confirmed close arrive through the same Revit observer.
  await revit.native(
    {
      source: "revit",
      at: B + 9 * MIN,
      target: target(local1, "open-a"),
      event: { kind: "saved", saveAs: false },
    },
    revitA,
  );
  await revit.native(
    {
      source: "revit",
      at: B + 24 * MIN,
      target: target(local2, "open-b"),
      event: { kind: "closed" },
    },
    revitA,
  );
  // Today: Revit for six minutes ending 90 s before boot, so the horizon is the clock.
  run("today", Date.now() - 6 * MIN, Date.now() - 90_000, (at) => front("Revit", revitToday, at));
} finally {
  await facts.close();
  db.close();
}
const spoolRoot = join(root, "spool");
const syncOk = spool(spoolRoot, {
  at: new Date(B + 195 * MIN).toISOString(),
  after: basis(8, local1),
  status: "succeeded",
});
const syncFailed = spool(spoolRoot, {
  at: new Date(B + 20 * MIN).toISOString(),
  after: basis(3, local2),
  status: "failed",
});
await lifetime(dirname(dbFile), importSyncSpool(spoolRoot));
log(`seeded sessions=3 dense=${DENSE} syncs=${syncOk},${syncFailed}`);

// ---- The terminal's own answer, paged -----------------------------------------------------------
const peaArgs = ["--import", "tsx", "../pea/src/main.ts"];
const check = (text: string) => assert(!text.includes(title), "title disclosure");
function terminalAnswer(fromMs: number, toMs: number) {
  const rows: unknown[] = [];
  let after: unknown;
  let head: ReturnType<typeof shellActivity.data.parse> | undefined;
  let pages = 0;
  do {
    const req = join(root, `request-${pages}.json`);
    writeFileSync(
      req,
      JSON.stringify({
        body: { read: shellActivity.key, args: { fromMs, toMs, ...(after ? { after } : {}) } },
      }),
    );
    const text = execFileSync(
      process.execPath,
      [...peaArgs, "host", "call", "--key", "http:reads.value", "--request-file", req],
      {
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 16_000_000,
      },
    );
    check(text);
    const page = shellActivity.data.parse(JSON.parse(text.slice(text.search(/^[{[]/m))).value);
    head ??= page;
    assert.equal(page.version, head.version);
    rows.push(...page.rows);
    after = page.next;
    pages++;
  } while (after);
  assert(head);
  return { ...head, rows, pages };
}

// ---- What the page shows ------------------------------------------------------------------------
type Seen = {
  url: string;
  state: string | null;
  zone: string | null;
  bounds: string | null;
  totals: Record<string, string>;
  tracks: string[];
  emptyLanes: string[];
  marks: number;
  counted: number;
  syncLines: number;
  unobserved: string | null;
  inspector: string | null;
  inspectorText: string;
  coincident: string | null;
  notes: string[];
  pagesText: string;
  html: string;
  alerts: string[];
};
const read = async (page: BrowserPage): Promise<Seen> =>
  JSON.parse(
    await page.evaluate((): string => {
      const q = (s: string) => document.querySelector<HTMLElement>(s);
      const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
      const route = q("[data-activity-route]");
      return JSON.stringify({
        url: location.href,
        state: route?.getAttribute("data-activity-route") ?? null,
        zone: q("[data-activity=zone]")?.dataset.zone ?? null,
        bounds: q("[data-window-bounds]")?.innerText ?? null,
        totals: Object.fromEntries(all("[data-total]").map((e) => [e.dataset.total, e.innerText])),
        tracks: all("[data-track]").map((e) => e.dataset.track),
        emptyLanes: all("[data-empty-lane]").map((e) => e.dataset.emptyLane),
        marks: all("[data-mark-id]").length,
        counted: all("[data-mark-id]").reduce((n, e) => n + Number(e.dataset.markCount ?? 1), 0),
        syncLines: all('[data-band="track-area"] [data-cross="sync"]').length,
        unobserved: q("[data-unobserved-from]")?.dataset.unobservedFrom ?? null,
        inspector: q("[data-inspector]")?.dataset.inspector ?? null,
        inspectorText: q("[data-inspector]")?.innerText ?? "",
        coincident: q("[data-inspector-coincident]")?.dataset.inspectorCoincident ?? null,
        notes: all("[data-coverage-note]").map((e) => e.innerText),
        pagesText: q("[data-activity=coverage]")?.innerText ?? "",
        html: document.documentElement.outerHTML,
        alerts: all('[role="alert"]').map((e) => e.innerText),
      });
    }),
  );
const ready = (page: BrowserPage, what: string, also: (s: Seen) => boolean = () => true) =>
  until(what, async () => {
    const s = await read(page);
    return s.state === "ready" && also(s) ? s : false;
  });
const shot = async (page: BrowserPage, name: string) => {
  const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  writeFileSync(join(OUT, name), Buffer.from(data, "base64"));
  log(`screenshot ${join(OUT, name)}`);
};
const lengthOf = (ms: number) => {
  if (ms < 1000) return `${ms} ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
};

// The checkout Host with its Vite frontend, as a developer runs it.
const host = spawn(process.execPath, checkoutHostArgs(false), {
  env: process.env,
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});
let tail = "";
for (const stream of [host.stdout, host.stderr])
  stream?.on("data", (chunk: Buffer) => (tail = (tail + chunk.toString()).slice(-64_000)));
const output = () => tail;
const origin = await wait(
  async () => {
    if (host.exitCode !== null) throw Error(`Host exited during startup:\n${tail}`);
    return checkoutBrowserOrigin(tail, false);
  },
  "host origin",
  180_000,
);
async function openPage(home: string) {
  const browser = await openBrowser({ mode: "headless", home });
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  const errors: string[] = [];
  page.subscribe(({ method, params }) => {
    if (method === "Runtime.exceptionThrown")
      errors.push(JSON.stringify((params as { exceptionDetails?: unknown }).exceptionDetails));
  });
  return { browser, page, errors };
}
let browser: Awaited<ReturnType<typeof openPage>>["browser"] | undefined;
let failed = true;
try {
  log(`ready ${origin} ${cfg.serviceName}`);
  const opened = await openPage(join(root, "chromium"));
  browser = opened.browser;
  const page = opened.page;
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const g = gestures(page as never);
  const press = async (target: Parameters<typeof g.click>[0]) => {
    const r = await g.click(target);
    assert.equal(r.outcome, "done", `press ${JSON.stringify(target)}: ${JSON.stringify(r)}`);
  };

  // 1. The seeded day in Tokyo: the band equals the terminal's paged answer.
  const fromMs = Date.UTC(2026, 0, 31, 15);
  const toMs = Date.UTC(2026, 1, 1, 15);
  const expected = terminalAnswer(fromMs, toMs);
  log(
    `terminal pages=${expected.pages} rows=${expected.rows.length} totals=${JSON.stringify({ f: expected.coverage.foregroundMs, x: expected.coverage.excludedMs, u: expected.coverage.unknownMs, c: expected.coverage.conflictMs })}`,
  );
  assert(expected.pages >= 3, "more than two pages");
  assert.equal(expected.coverage.truncated, false);
  await page.send("Page.navigate", {
    url: `${origin}/activity?day=${DAY}&zone=${encodeURIComponent(ZONE)}`,
  });
  let seen = await ready(page, "the seeded day");
  check(seen.html);
  log(
    `page totals=${JSON.stringify(seen.totals)} tracks=${JSON.stringify(seen.tracks)} empty=${JSON.stringify(seen.emptyLanes)} marks=${seen.marks} counted=${seen.counted} syncLines=${seen.syncLines}`,
  );
  assert.equal(seen.zone, ZONE);
  assert.match(
    seen.bounds ?? "",
    /2026-02-01 00:00 \(\+09:00\) to 2026-02-02 00:00 \(\+09:00\) · Asia\/Tokyo · 24 h/,
  );
  assert.equal(seen.totals.rows, String(expected.coverage.totalRows));
  assert.equal(seen.totals.foreground, lengthOf(expected.coverage.foregroundMs));
  assert.equal(seen.totals.excluded, lengthOf(expected.coverage.excludedMs));
  assert.equal(seen.totals.unknown, lengthOf(expected.coverage.unknownMs));
  assert.equal(seen.counted, expected.rows.length, "every observation is drawn once");
  assert.match(
    seen.pagesText,
    new RegExp(`in ${expected.pages} pages, version ${expected.version.slice(0, 12)}`),
  );
  assert.equal(seen.syncLines, 2);
  assert.equal(seen.unobserved, null, "a finished past day has no unobserved tail");
  for (const track of [
    "person/Attention",
    "model/Revit focus",
    "model/Documents",
    "model/Saves",
    "model/Synchronizes",
  ])
    assert(seen.tracks.includes(track), track);
  assert.equal(seen.tracks.filter((t) => t.startsWith("person/Tray session")).length, 2);
  assert.deepEqual(seen.emptyLanes, ["work", "pea", "machine", "resources"]);
  await shot(page, "01-day.png");

  // 2. Keyboard travel: focus the band, step through time; the URL keeps the selection.
  await press({ role: "group", name: "Activity band" });
  for (let i = 0; i < 3; i++) assert.equal((await g.press("ArrowRight")).outcome, "done");
  seen = await until("a selected mark", async () => {
    const s = await read(page);
    return s.inspector &&
      s.inspector !== "none" &&
      new URL(s.url).searchParams.get("mark") === s.inspector
      ? s
      : false;
  });
  log(`keyboard selection ${seen.inspector}`);

  // 3. The Mail session's end is unknown, the Tray says so, and nothing is assumed after it.
  await press('[data-mark-id][data-source="tray"][data-end="unknown"]');
  seen = await until("the unknown end", async () => {
    const s = await read(page);
    return s.inspector?.startsWith("tray:") ? s : false;
  });
  assert.match(seen.inspectorText, /Unknown: the source cannot say when it ended/);
  assert.match(seen.inspectorText, /Mail/);
  await shot(page, "02-unknown-end.png");

  // 4. A synchronize crosses every lane; selecting it lists what else was on record then.
  await press('[data-mark-id^="sync:"][data-mark-tone="quiet"]');
  seen = await until("the sync", async () => {
    const s = await read(page);
    return s.inspector === `sync:${syncOk}` ? s : false;
  });
  assert.match(seen.inspectorText, new RegExp(syncOk));
  assert.match(seen.inspectorText, /Also on record at this moment:[\s\S]*Person/);
  log(`sync ${syncOk} coincident=${seen.coincident}`);
  await shot(page, "03-sync.png");

  // 5. The dense run of 250 view switches folds into one mark that lists them; → reaches each.
  await press("[data-mark-id][data-mark-count]");
  seen = await until("the dense group", async () => {
    const s = await read(page);
    return /observations share this spot/.test(s.inspectorText) ? s : false;
  });
  assert.match(seen.inspectorText, /\d+ observations share this spot on the axis/);
  await shot(page, "04-dense.png");

  // 6. Zoom in with trusted Ctrl + wheel over the band, then fit again.
  const box = await g.locate('[data-band="scroll"]');
  assert(box);
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: box.x + box.width / 2,
    y: box.y + 30,
    deltaX: 0,
    deltaY: -900,
    modifiers: 2,
  });
  const zoomed = await until("zoomed", async () =>
    page
      .evaluate(() =>
        Number(document.querySelector<HTMLElement>("[data-band-zoom]")?.dataset.bandZoom ?? 1),
      )
      .then((z) => (z > 1 ? z : false)),
  );
  log(`zoom ${zoomed}`);
  await shot(page, "05-zoomed.png");
  await press({ role: "button", name: "Fit the window" });
  // Fit the evidence: the zoom frames 10:00 to 13:30, leaving the unknown hours outside.
  await press({ role: "button", name: "Fit the evidence" });
  const fitted = await until("fitted to evidence", async () =>
    page
      .evaluate(() =>
        Number(document.querySelector<HTMLElement>("[data-band-zoom]")?.dataset.bandZoom ?? 1),
      )
      .then((z) => (z > 4 ? z : false)),
  );
  log(`fit evidence zoom ${fitted}`);
  await shot(page, "05b-fit-evidence.png");
  await press({ role: "button", name: "Fit the window" });

  // 7. The next and previous day keep the zone; the next day is empty but still all unknown.
  await press({ role: "button", name: "Next day" });
  seen = await ready(
    page,
    "the next day",
    (s) => new URL(s.url).searchParams.get("day") === "2026-02-02",
  );
  assert.equal(seen.totals.foreground, "0 ms");
  assert.equal(seen.totals.unknown, "24 h 00 min");
  await press({ role: "button", name: "Previous day" });
  seen = await ready(
    page,
    "back to the day",
    (s) => new URL(s.url).searchParams.get("day") === DAY,
  );
  assert.equal(seen.totals.rows, String(expected.coverage.totalRows));

  // 8. The same calendar day in UTC is a different window, and the band says which.
  await press({ role: "combobox", name: "Time zone" });
  assert.equal((await g.press("Ctrl+a")).outcome, "done");
  await page.send("Input.insertText", { text: "UTC" });
  await press({ role: "option", name: "UTC" });
  seen = await ready(page, "the UTC day", (s) => s.zone === "UTC");
  assert.match(
    seen.bounds ?? "",
    /2026-02-01 00:00 \(Z\) to 2026-02-02 00:00 \(Z\) · UTC · 24 h|2026-02-01 00:00 \(\+00:00\) to 2026-02-02 00:00 \(\+00:00\) · UTC · 24 h/,
  );
  const utc = terminalAnswer(Date.UTC(2026, 1, 1), Date.UTC(2026, 1, 2));
  assert.equal(seen.totals.rows, String(utc.coverage.totalRows));
  assert.equal(seen.totals.foreground, lengthOf(utc.coverage.foregroundMs));
  log(`utc rows=${utc.coverage.totalRows} foreground=${utc.coverage.foregroundMs}`);

  // 9. A day with a clock change is 23 hours long, in the browser's own zone by default.
  await page.send("Page.navigate", { url: `${origin}/activity?day=2026-03-08` });
  seen = await ready(page, "the spring-forward day");
  assert.equal(seen.zone, "America/New_York");
  assert.match(
    seen.bounds ?? "",
    /\(-05:00\) to 2026-03-09 00:00 \(-04:00\) · America\/New_York · 23 h \(clock change\)/,
  );

  // 10. Today, in UTC: observation stops at the horizon; the rest is not observed yet.
  const today = new Date().toISOString().slice(0, 10);
  await page.send("Page.navigate", { url: `${origin}/activity?day=${today}&zone=UTC` });
  seen = await ready(page, "today");
  assert(seen.unobserved, "an unobserved tail");
  assert(seen.notes.some((n) => /not observed yet and is not counted as unknown/.test(n)));
  assert(seen.tracks.includes("person/Attention"));
  const firstHorizon = Number(seen.unobserved);
  await shot(page, "06-today.png");
  await new Promise((r) => setTimeout(r, 1500));
  await press({ role: "button", name: "Refresh" });
  seen = await ready(page, "refreshed", (s) => Number(s.unobserved) > firstHorizon);
  log(`refresh horizon ${firstHorizon} -> ${seen.unobserved}`);

  check(seen.html);
  assert.deepEqual(opened.errors, [], "no page exceptions");
  failed = false;
} finally {
  await browser?.close?.().catch(() => undefined);
  host.kill("SIGTERM");
  await exited(host, 20_000).catch((e) => log(String(e)));
  check(output());
  writeFileSync(join(OUT, "host-tail.log"), output());
  let scanned = 0;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/(\.jsonl?|\.log|\.txt|\.ndjson)$/.test(entry.name)) continue;
    check(readFileSync(join(entry.parentPath, entry.name), "utf8"));
    scanned++;
  }
  log(`title absent from page, host output and ${scanned} text files; failed=${failed}`);
}
// Keep a failing root for diagnosis; drop the isolated homes after a clean pass.
rmSync(root, { recursive: true });
log("pass");
