// The activity band as a person drives it. A disposable root holds invented history written by the
// real recorder writers (ActivityHistory, RevitObservations, HostFacts, the receipt writer) and the
// real sync spool import, closed before boot; a real terminal action reaches the running Host. The
// checkout Host with its Vite frontend serves /activity to headless Chromium; every press, key and
// pointer move is trusted CDP input. The page must match the terminal's own paged answer
// (`pea host call`), page through more than 100 observations, show gaps, exclusions, the unknown
// end, synchronizes across every lane and the not-recorded-yet future, follow day, zone, week and
// refresh, read the pointer at any zoom and on 23- and 25-hour days, never pair a window with
// another window's evidence, attribute only run-bound receipts to Pea, keep tick labels apart, keep
// the selection out of the address and Referer, drop evidence on a refused refresh, render narrow
// and dark, and never show the private title. No Revit, Tray, provider or designer data.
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
const first = randomUUID();
// The twin differs from session A only in its last four digits: a shortened id would merge them.
const twin = `${first.slice(0, -4)}${first.endsWith("0000") ? "ffff" : "0000"}`;
const sessions = { a: first, twin, b: randomUUID(), today: randomUUID() };
const sequence = { a: 0, twin: 0, b: 0, today: 0 };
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
  // The twin session: Revit 11:00–11:05, then an explicit stop.
  run("twin", B + 60 * MIN, B + 65 * MIN, (at) => front("Revit", revitA, at));
  sample("twin", B + 65 * MIN + 1000, { kind: "stop" });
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
// A Pea document read bound to its run, by the Host's own receipt writer (no PostHog client).
const peaRun = JSON.parse(
  execFileSync(process.execPath, ["--import", "jiti/register", "scripts/activity-pea-seed.ts"], {
    encoding: "utf8",
    timeout: 120_000,
  })
    .trim()
    .split("\n")
    .at(-1)!,
) as { thread: string; turn: string };
log(`seeded sessions=4 dense=${DENSE} syncs=${syncOk},${syncFailed} pea-read=${peaRun.turn}`);

// ---- The terminal's own answer, paged -----------------------------------------------------------
const peaArgs = ["--import", "tsx", "../pea/src/main.ts"];
const check = (text: string) => assert(!text.includes(title), "title disclosure");
function hostCall(key: string, request: unknown, name: string) {
  const file = join(root, `${name}.json`);
  writeFileSync(file, JSON.stringify(request));
  const text = execFileSync(
    process.execPath,
    [...peaArgs, "host", "call", "--key", key, "--request-file", file],
    { encoding: "utf8", timeout: 60_000, maxBuffer: 16_000_000 },
  );
  check(text);
  return JSON.parse(text.slice(text.search(/^[{[]/m))) as { value?: unknown };
}
function terminalAnswer(fromMs: number, toMs: number) {
  const rows: unknown[] = [];
  let after: unknown;
  let head: ReturnType<typeof shellActivity.data.parse> | undefined;
  let pages = 0;
  do {
    const answer = hostCall(
      "http:reads.value",
      { body: { read: shellActivity.key, args: { fromMs, toMs, ...(after ? { after } : {}) } } },
      `request-${fromMs}-${pages}`,
    );
    const page = shellActivity.data.parse(answer.value);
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
type Box = { x: number; y: number; w: number; h: number };
type Seen = {
  url: string;
  state: string | null;
  zone: string | null;
  bounds: string | null;
  boundsKey: string | null;
  answerWindow: string | null;
  readPages: string | null;
  readVersion: string | null;
  totals: Record<string, string>;
  tracks: string[];
  emptyLanes: string[];
  laneNotes: string[];
  marks: number;
  counted: number;
  syncLines: number;
  unobserved: string | null;
  inspector: string | null;
  inspectorText: string;
  coincident: string | null;
  notes: string[];
  coverageText: string;
  axisZone: string | null;
  ticks: { text: string; box: Box }[];
  view: Box | null;
  axis: Box | null;
  foot: Box | null;
  readout: { text: string; at: string | null; box: Box } | null;
  faults: string[];
  band: boolean;
  overflowX: number;
  html: string;
  alerts: string[];
};
/** What the page shows now. A pane fault (React caught a throw; the route still says ready) fails
 *  the drive wherever it appears. */
const read = async (page: BrowserPage): Promise<Seen> => {
  const seen = await look(page);
  assert.deepEqual(seen.faults, [], "the band pane faulted");
  return seen;
};
const look = async (page: BrowserPage): Promise<Seen> =>
  JSON.parse(
    await page.evaluate((): string => {
      const q = (s: string) => document.querySelector<HTMLElement>(s);
      const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
      const box = (e: Element | null) => {
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      };
      const route = q("[data-activity-route]");
      const coverage = q("[data-activity=coverage]");
      const readout = q('[data-band="readout"]');
      return JSON.stringify({
        url: location.href,
        state: route?.getAttribute("data-activity-route") ?? null,
        zone: q("[data-activity=zone]")?.dataset.zone ?? null,
        bounds: q("[data-window-bounds]")?.innerText ?? null,
        boundsKey: q("[data-window-bounds]")?.dataset.windowBounds ?? null,
        answerWindow: coverage?.dataset.answerWindow ?? null,
        readPages: coverage?.dataset.readPages ?? null,
        readVersion: coverage?.dataset.readVersion ?? null,
        totals: Object.fromEntries(all("[data-total]").map((e) => [e.dataset.total, e.innerText])),
        tracks: all("[data-track]").map((e) => e.dataset.track),
        emptyLanes: all("[data-empty-lane]").map((e) => e.dataset.emptyLane),
        laneNotes: all("[data-lane-note]").map((e) => e.dataset.laneNote),
        marks: all("[data-mark-id]").length,
        counted: all("[data-mark-id]").reduce((n, e) => n + Number(e.dataset.markCount ?? 1), 0),
        syncLines: all('[data-band="track-area"] [data-cross="sync"]').length,
        unobserved: q("[data-unobserved-from]")?.dataset.unobservedFrom ?? null,
        inspector: q("[data-inspector]")?.dataset.inspector ?? null,
        inspectorText: q("[data-inspector]")?.innerText ?? "",
        coincident: q("[data-inspector-coincident]")?.dataset.inspectorCoincident ?? null,
        notes: all("[data-coverage-note]").map((e) => e.innerText),
        coverageText: coverage?.innerText ?? "",
        axisZone: q("[data-axis-zone]")?.innerText ?? null,
        ticks: all('[data-band="tick-label"]').map((e) => ({ text: e.innerText, box: box(e) })),
        view: box(q('[data-band="scroll"]')),
        axis: box(q('[data-band="axis"]')),
        foot: box(q('[data-band="foot"]')),
        readout: readout
          ? { text: readout.innerText, at: readout.dataset.readoutAt ?? null, box: box(readout) }
          : null,
        faults: all('[data-teach="band"] [role="alert"]').map((e) => e.innerText),
        band: !!q('[data-band="frame"]'),
        overflowX: document.scrollingElement!.scrollWidth - innerWidth,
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
/** Visible tick labels inside the band's viewport never touch one another. */
function labelsApart(s: Seen, what: string) {
  const view = s.view!;
  const seen = s.ticks
    .filter((t) => t.box.x + t.box.w > view.x && t.box.x < view.x + view.w)
    .sort((a, b) => a.box.x - b.box.x);
  for (let i = 1; i < seen.length; i++)
    assert(
      seen[i - 1]!.box.x + seen[i - 1]!.box.w <= seen[i]!.box.x,
      `${what}: "${seen[i - 1]!.text}" overlaps "${seen[i]!.text}"`,
    );
  return seen.map((t) => t.text);
}
/** The readout sits in its own row inside the visible viewport, clear of the axis labels. */
function readoutFits(s: Seen, what: string) {
  assert(s.readout && s.foot && s.view && s.axis, `${what}: a readout`);
  const r = s.readout.box;
  assert(r.x >= s.view.x - 0.5 && r.x + r.w <= s.view.x + s.view.w + 0.5, `${what}: inside`);
  assert(r.y >= s.foot.y - 0.5 && r.y + r.h <= s.foot.y + s.foot.h + 0.5, `${what}: own row`);
  assert(r.y >= s.axis.y + s.axis.h, `${what}: below the axis`);
  return s.readout.text;
}

// The checkout Host with its Vite frontend, as a developer runs it; with ACTIVITY_BAND_BUILT=1,
// the same Host serving the built web app from its static SPA root, as the installed lane does
// (needs `build:plugin` and `PE_WEB_CHECKOUT_HOST=1` web builds; no p3 checkout on Linux).
const built = process.env.ACTIVITY_BAND_BUILT === "1";
const hostArgs = built
  ? ["scripts/run-t3-pe.ts", "--no-revit", "--no-tray"]
  : checkoutHostArgs(false);
const host = spawn(process.execPath, hostArgs, {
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
    return checkoutBrowserOrigin(tail, built);
  },
  "host origin",
  180_000,
);
async function openPage(home: string) {
  const browser = await openBrowser({ mode: "headless", home });
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Network.enable");
  const errors: string[] = [];
  const referers: string[] = [];
  // Every request in order, with or without a Referer, and each document's response policy.
  const requests: {
    id: string;
    url: string;
    type?: string;
    referer?: string;
    /** Set when this hop was answered by a redirect: its status and Referrer-Policy. */
    redirect?: { status: number; policy?: string };
  }[] = [];
  const policyOf = (headers: Record<string, string>) =>
    Object.entries(headers).find(([k]) => k.toLowerCase() === "referrer-policy")?.[1];
  const policies = new Map<string, string | undefined>();
  page.subscribe(({ method, params }) => {
    if (method === "Runtime.exceptionThrown")
      errors.push(JSON.stringify((params as { exceptionDetails?: unknown }).exceptionDetails));
    if (method === "Network.requestWillBeSent") {
      const { request, requestId, type, redirectResponse } = params as {
        request: { url: string; headers: Record<string, string>; postData?: string };
        requestId: string;
        type?: string;
        redirectResponse?: { status: number; headers: Record<string, string> };
      };
      const referer = request.headers.Referer ?? request.headers.referer;
      const hop = redirectResponse && requests.findLast((r) => r.id === requestId);
      if (hop)
        hop.redirect = {
          status: redirectResponse.status,
          policy: policyOf(redirectResponse.headers),
        };
      requests.push({ id: requestId, url: request.url, type, referer });
      // Tag the band's own activity reads so the drive can tell them from the shell's.
      const band = request.postData?.includes("shell.activity") ? " [band read]" : "";
      if (referer) referers.push(`${request.url} <- ${referer}${band}`);
    }
    if (method === "Network.responseReceived") {
      const { requestId, type, response } = params as {
        requestId: string;
        type: string;
        response: { headers: Record<string, string> };
      };
      if (type === "Document") policies.set(requestId, policyOf(response.headers));
    }
  });
  return { browser, page, errors, referers, requests, policies };
}
let browser: Awaited<ReturnType<typeof openPage>>["browser"] | undefined;
let failed = true;
try {
  log(`ready ${built ? "built" : "dev"} ${origin} ${cfg.serviceName}`);
  const opened = await openPage(join(root, "chromium"));
  browser = opened.browser;
  const page = opened.page;
  const viewport = (width: number) =>
    page.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
  await viewport(1600);
  const g = gestures(page as never);
  const press = async (target: Parameters<typeof g.click>[0]) => {
    const r = await g.click(target);
    assert.equal(r.outcome, "done", `press ${JSON.stringify(target)}: ${JSON.stringify(r)}`);
  };
  const key = async (spec: string) => assert.equal((await g.press(spec)).outcome, "done", spec);
  const move = (x: number, y: number) =>
    page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const open = async (query: string, what: string, also?: (s: Seen) => boolean) => {
    await page.send("Page.navigate", { url: `${origin}/activity?${query}` });
    return ready(page, what, also);
  };
  /** Scroll the band's own viewport (setup only; every assertion reads what renders after). */
  const scrollBand = (to: "end" | number) =>
    page.evaluate((where: "end" | number): number => {
      const el = document.querySelector<HTMLElement>('[data-band="scroll"]')!;
      el.scrollLeft = where === "end" ? el.scrollWidth : where;
      return el.scrollLeft;
    }, to);
  /** Point at `x` px into the band viewport over the first track; return the readout. */
  const pointAt = async (dx: number, what: string) => {
    const view = (await g.locate('[data-band="scroll"]'))!;
    await move(view.x + dx, view.y + 30);
    const s = await until(what, async () => {
      const r = await read(page);
      return r.readout && r.band ? r : false;
    });
    return { seen: s, text: readoutFits(s, what) };
  };
  /** Point at the first or last pixel of a mark's hit box: the readout gives the mark's recorded
   *  instant, never the pixel's. */
  const pointReadout = async (selector: string, edge: "start" | "end", what: string) => {
    const box = (await g.locate(selector))!;
    await move(edge === "start" ? box.x + 0.5 : box.x + box.width - 0.5, box.y + box.height / 2);
    const s = await until(what, async () => {
      const r = await read(page);
      return r.readout?.at && r.readout.text.includes(" · ") ? r : false;
    });
    const at = await page.evaluate(
      (sel: string) => document.querySelector<HTMLElement>(sel)!.dataset.markAt!,
      selector,
    );
    assert.equal(s.readout!.at, at, `${what}: readout instant is the mark's`);
    return readoutFits(s, what);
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
  let seen = await open(`day=${DAY}&zone=${encodeURIComponent(ZONE)}`, "the seeded day");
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
  assert.equal(seen.readPages, String(expected.pages));
  assert.equal(seen.readVersion, expected.version);
  assert.doesNotMatch(seen.coverageText, /Host|partition|version|pages?\b/, "plain coverage copy");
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
  assert.equal(seen.tracks.filter((t) => t.startsWith("person/Tray session")).length, 3);
  assert(seen.tracks.includes(`person/Tray session ${first}`), "session A keeps its own track");
  assert(seen.tracks.includes(`person/Tray session ${twin}`), "its twin keeps another");
  for (const begun of ["10:00", "11:00", "13:00"])
    assert.match(seen.html, new RegExp(`Tray from ${begun}`), "named by when it began");
  assert.deepEqual(seen.emptyLanes, ["work", "pea", "machine", "resources"]);
  log(`day ticks ${JSON.stringify(labelsApart(seen, "day"))}`);
  await shot(page, "01-day.png");

  // 2. Keyboard travel: focus the band and step through time. The selection is route state only.
  await press({ role: "group", name: "Activity band" });
  for (let i = 0; i < 3; i++) await key("ArrowRight");
  seen = await until("a selected mark", async () => {
    const s = await read(page);
    return s.inspector && s.inspector !== "none" ? s : false;
  });
  assert(!new URL(seen.url).searchParams.has("mark"), "the selection stays out of the address");
  log(`keyboard selection ${seen.inspector} url=${seen.url}`);

  // 3. The Mail session's end is unknown, the Tray says so, and nothing is assumed after it.
  await press('[data-mark-id][data-source="tray"][data-end="unknown"]');
  seen = await until("the unknown end", async () => {
    const s = await read(page);
    return s.inspector?.startsWith("tray:") ? s : false;
  });
  assert.match(seen.inspectorText, /Unknown: the Tray cannot say when it ended/);
  assert.match(seen.inspectorText, /Mail/);
  await shot(page, "02-unknown-end.png");

  // 4. A synchronize crosses every lane; selecting it lists what else was on record then. Its
  //    UUID is a record detail; the pointer's readout over it stays in its own row.
  await press('[data-mark-id^="sync:"][data-mark-tone="quiet"]');
  seen = await until("the sync", async () => {
    const s = await read(page);
    return s.inspector === `sync:${syncOk}` ? s : false;
  });
  assert.doesNotMatch(seen.inspectorText, new RegExp(syncOk), "the UUID waits in Record details");
  assert.match(seen.inspectorText, /Also on record at this moment:[\s\S]*Person/);
  await press("[data-inspector-record] summary");
  seen = await until("record details", async () => {
    const s = await read(page);
    return new RegExp(syncOk).test(s.inspectorText) ? s : false;
  });
  for (const edge of ["start", "end"] as const) {
    const text = await pointReadout(`[data-mark-id="sync:${syncOk}"]`, edge, `sync ${edge}`);
    assert.match(text, /^13:15:00 · Synchronize succeeded/, "a point reads its own time");
  }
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

  // 6. Zoom in with trusted Ctrl + wheel over the band, then move the pointer 13 px into the track:
  //    a fractional instant once replaced the band with a fault. The readout, band and a later
  //    selection all keep working.
  const box = (await g.locate('[data-band="scroll"]'))!;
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
  for (const dx of [13, 14, 15]) {
    const { text } = await pointAt(dx, `pointer ${dx} px after zoom`);
    assert.match(text, /^\d\d:\d\d:\d\d/);
  }
  log(`zoom ${zoomed} readout ok`);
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
  await press('[data-mark-id][data-source="tray"][data-end="unknown"]');
  await until("selection after zoom", async () => {
    const s = await read(page);
    return s.inspector?.startsWith("tray:") && s.band ? s : false;
  });

  // 6b. The window's last minutes at the deepest zoom still have ticks (they are drawn for the
  //     visible stretch, not cut off after 2,000 from the start).
  await press({ role: "group", name: "Activity band" });
  for (let i = 0; i < 14; i++) await key("+");
  await scrollBand("end");
  seen = await until("ticks at the end", async () => {
    const s = await read(page);
    return s.ticks.some((t) => t.text.startsWith("23:59")) ? s : false;
  });
  log(`deep zoom end ticks ${JSON.stringify(labelsApart(seen, "deep zoom end"))}`);
  await shot(page, "05c-deep-zoom-end.png");
  await key("0");

  // 7. The next and previous day keep the zone; the next day is empty but still all unknown. A
  //    page-side observer records every committed state: no frame pairs one window's bounds with
  //    another window's evidence.
  await page.evaluate((): number => {
    const w = window as unknown as { pairs: string[][] };
    w.pairs = [];
    const note = () => {
      const c = document.querySelector<HTMLElement>("[data-activity=coverage]");
      const b = document.querySelector<HTMLElement>("[data-window-bounds]");
      if (c) w.pairs.push([b?.dataset.windowBounds ?? "", c.dataset.answerWindow ?? ""]);
    };
    new MutationObserver(note).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    return 0;
  });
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
  const pairs = await page.evaluate(() => (window as unknown as { pairs: string[][] }).pairs);
  const mismatched = pairs.filter(([w, a]) => w !== a);
  log(`window/evidence frames=${pairs.length} mismatched=${mismatched.length}`);
  assert(pairs.length > 0, "the observer saw frames");
  assert.deepEqual(mismatched, [], "no window shows another window's evidence");

  // 8. The same calendar day in UTC is a different window, and the band says which.
  await press({ role: "combobox", name: "Time zone" });
  await key("Ctrl+a");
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

  // 9. A day with a clock change is 23 hours long, in the browser's own zone by default; the
  //    pointer reads it.
  seen = await open("day=2026-03-08", "the spring-forward day");
  assert.equal(seen.zone, "America/New_York");
  assert.match(
    seen.bounds ?? "",
    /\(-05:00\) to 2026-03-09 00:00 \(-04:00\) · America\/New_York · 23 h \(clock change\)/,
  );
  assert.match(seen.axisZone ?? "", /^-05:00 → -04:00 · America\/New_York/);
  await pointAt(200, "pointer on the 23-hour day");

  // 10. The 25-hour day: a click on the band, the pointer and a selection all work; zoomed in,
  //     the repeated hour shows twice, each 01:00 with its own offset.
  seen = await open("day=2026-11-01", "the fall-back day");
  assert.match(seen.bounds ?? "", /· America\/New_York · 25 h \(clock change\)/);
  assert.match(seen.axisZone ?? "", /^-04:00 → -05:00 · America\/New_York/);
  await press({ role: "group", name: "Activity band" });
  await pointAt(321, "pointer on the 25-hour day");
  await press('[data-mark-id^="attention:"]');
  await until("selection on the 25-hour day", async () => {
    const s = await read(page);
    return s.inspector?.startsWith("attention:") && s.band ? s : false;
  });
  for (let i = 0; i < 3; i++) await key("+");
  const view = (await g.locate('[data-band="scroll"]'))!;
  // 00:30 local, so the view spans the repeated hour.
  await scrollBand(Math.round((30 / (25 * 60)) * view.width * 8));
  seen = await until("the repeated hour", async () => {
    const s = await read(page);
    const texts = s.ticks.map((t) => t.text);
    return texts.some((t) => t.startsWith("01:00 -04:00")) &&
      texts.some((t) => t.startsWith("01:00 -05:00"))
      ? s
      : false;
  });
  log(`repeated hour ticks ${JSON.stringify(labelsApart(seen, "repeated hour"))}`);
  const twice = seen.ticks.find((t) => t.text.startsWith("01:00 -05:00"))!;
  await move(twice.box.x + 10, seen.view!.y + 30);
  seen = await until("a repeated-hour readout", async () => {
    const s = await read(page);
    return s.readout && /^01:\d\d:\d\d -05:00/.test(s.readout.text) ? s : false;
  });
  log(`repeated readout "${readoutFits(seen, "repeated hour")}"`);
  await shot(page, "08-repeated-hour.png");

  // 11. A week across the clock change: 169 hours, every label clear of the next.
  seen = await open("day=2026-10-29&days=7", "the week");
  assert.match(seen.bounds ?? "", /2026-10-29 00:00 \(-04:00\) to 2026-11-05 00:00 \(-05:00\)/);
  assert.match(seen.bounds ?? "", /169 h \(clock change\)/);
  log(`week ticks ${JSON.stringify(labelsApart(seen, "week"))}`);
  await pointAt(40, "pointer on the week");
  await shot(page, "07-week.png");

  // 12. Today, in UTC: a real action from this terminal (a person, no Pea run) and the seeded Pea
  //     read. Only the run-bound read sits under Pea; the action takes a neutral track that says
  //     who is unknown; the Pea lane still says run lengths are not recorded. Recording stops at
  //     the horizon and lane notes stay readable over the not-recorded-yet ground.
  const actionId = randomUUID();
  hostCall(
    "http:actions.admit",
    {
      body: {
        id: actionId,
        key: "settings.tiers.write",
        target: { kind: "host" },
        input: {
          owner: "toolbar",
          tier: "user",
          path: ["ribbon"],
          value: "page:@pages/activity-drive",
          expectedSha256: null,
        },
      },
    },
    "action",
  );
  const today = new Date().toISOString().slice(0, 10);
  seen = await open(`day=${today}&zone=UTC`, "today", (s) =>
    s.tracks.includes("work/Actions, who is not recorded"),
  );
  assert(seen.unobserved, "an unobserved tail");
  assert(seen.notes.some((n) => /is not counted as unknown/.test(n)));
  assert(seen.tracks.includes("person/Attention"));
  assert(seen.tracks.includes("pea/Document reads"), "the run-bound read is Pea's");
  assert(!seen.tracks.some((t) => t === "pea/Pea actions"), "no action is Pea's without a run");
  assert.deepEqual(seen.laneNotes, ["pea"], "run lengths stay unavailable beside receipts");
  const covered = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-band="note"]')]
      .filter((n) => n.closest('[data-band="track"]'))
      .map((n) => {
        // Notes ignore the pointer; hit-test them as painted, then restore.
        n.style.pointerEvents = "auto";
        const r = n.getBoundingClientRect();
        const hit = document.elementFromPoint(r.right - 4, r.top + r.height / 2);
        n.style.pointerEvents = "";
        return hit === n || n.contains(hit) ? null : n.innerText;
      })
      .filter(Boolean),
  );
  assert.deepEqual(covered, [], "lane notes are not covered");
  await press('[data-track="work/Actions, who is not recorded"] [data-mark-id]');
  seen = await until("the unattributed action", async () => {
    const s = await read(page);
    return s.inspector?.startsWith("action:") ? s : false;
  });
  assert.match(seen.inspectorText, /By\s+Not recorded/);
  assert.match(seen.inspectorText, /Who did this is not recorded/);
  await press('[data-track="pea/Document reads"] [data-mark-id]');
  seen = await until("the Pea read", async () => {
    const s = await read(page);
    return s.inspector?.startsWith("document-read:") ? s : false;
  });
  assert.match(seen.inspectorText, /By\s+Pea/);
  const peaRead = '[data-track="pea/Document reads"] [data-mark-id]';
  for (const edge of ["start", "end"] as const) {
    const text = await pointReadout(peaRead, edge, `Pea read ${edge}`);
    const at = Number((await read(page)).readout!.at);
    assert(at <= Number(seen.unobserved), `${text}: not past what was recorded`);
  }
  const firstHorizon = Number(seen.unobserved);
  await shot(page, "06-today.png");
  await new Promise((r) => setTimeout(r, 1500));
  await press({ role: "button", name: "Refresh" });
  seen = await ready(page, "refreshed", (s) => Number(s.unobserved) > firstHorizon);
  log(`refresh horizon ${firstHorizon} -> ${seen.unobserved}`);

  // 13. The selection never reached an address: not the location, not a Referer header.
  assert(!new URL(seen.url).searchParams.has("mark"));
  const leaked = opened.referers.filter((r) => /[?&]mark=/.test(r));
  log(`referers=${opened.referers.length} with mark=${leaked.length}`);
  assert(opened.referers.length > 0, "the drive saw Referer headers");
  assert.deepEqual(leaked, [], "no Referer carries a selection");

  // 13b. A link that arrives with a selection parameter, as the first address of a fresh page: it
  //      is replaced without it (other keys kept) before the band reads, and neither a day change,
  //      a zone change, a copied link nor a later request carries it.
  await page.send("Browser.grantPermissions", {
    origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
  const before = opened.referers.length;
  const sent = opened.requests.length;
  seen = await open(
    "day=2026-11-01&mark=sync%3Aprivate-probe&free=other",
    "the incoming link",
    (s) => !new URL(s.url).searchParams.has("mark"),
  );
  const clean = opened.referers.length;
  const entered = new URL(seen.url).searchParams;
  assert.equal(entered.get("day"), "2026-11-01");
  assert.equal(entered.get("free"), "other", "other keys survive");
  assert.equal(seen.inspector, "none", "the parameter selects nothing");
  await press({ role: "button", name: "Next day" });
  seen = await ready(page, "next day after the link", (s) => s.url.includes("day=2026-11-02"));
  await press({ role: "combobox", name: "Time zone" });
  await key("Ctrl+a");
  await page.send("Input.insertText", { text: "UTC" });
  await press({ role: "option", name: "UTC" });
  seen = await ready(page, "zone after the link", (s) => s.zone === "UTC");
  assert(!new URL(seen.url).searchParams.has("mark"), `address ${seen.url}`);
  await press('[data-mark-id^="attention:"]');
  await until("selected after the link", async () => ((await read(page)).inspector ? true : false));
  await press({ role: "button", name: "Refresh" });
  seen = await ready(page, "refreshed after the link");
  await key("Ctrl+l");
  const copied = await until("the copied link", async () =>
    page.evaluate(async (): Promise<string | false> => {
      const text = await navigator.clipboard.readText().catch(() => "");
      return text.includes("/activity?") ? text : false;
    }),
  );
  assert(!/[?&]mark=/.test(copied), `copied ${copied}`);
  assert(/zone=UTC/.test(copied) && /day=2026-11-02/.test(copied), `copied ${copied}`);
  // The opening navigation is the one request whose own URL holds the parameter: it is the
  // address. Its document is served with `strict-origin`, so every request the page makes from its
  // first module on (the app's boot, the shell's first Host reads, before the route replaces the
  // address) names only the origin, and nothing after the replacement carries it either.
  const carries = (r: string) => /[?&]mark=/.test(r);
  const visit = opened.requests.slice(sent);
  const navigation = visit.find((r) => r.type === "Document" && carries(r.url));
  assert(navigation, "the drive saw the opening navigation");
  assert(!navigation.referer || !carries(navigation.referer), `navigation ${navigation.referer}`);
  const policy = opened.policies.get(navigation.id);
  assert.equal(policy, "strict-origin", "the Activity document carries its Referrer-Policy");
  const subrequests = visit.slice(visit.indexOf(navigation) + 1);
  const early = opened.referers.slice(before, clean);
  // Host doors, by request path (a dev module path under /home/pe/ is not one).
  const toHost = (r: string) => new URL(r.split(" <- ")[0]!).pathname.startsWith("/pe/");
  const later = opened.referers.slice(clean);
  const bandReads = opened.referers.slice(before).filter((r) => r.endsWith("[band read]"));
  // A stylesheet's own subrequests (its fonts) name the stylesheet, never the address.
  const pathful = subrequests.filter(
    (r) => r.referer && new URL(r.referer).pathname.startsWith("/activity"),
  );
  log(
    `incoming link: copied ${copied}; navigation ${navigation.url.replace(origin, "")} (Referer ${navigation.referer ?? "none"}, policy ${policy}); then ${subrequests.length} requests, ${subrequests.filter((r) => r.referer).length} with a Referer, ${subrequests.filter((r) => carries(r.url) || (r.referer && carries(r.referer))).length} with mark, ${pathful.length} naming the address; before clean ${early.length} with a Referer (${early.filter(toHost).length} to the Host), ${early.filter(carries).length} with mark; after clean ${later.length}, ${later.filter(carries).length} with mark; band reads ${bandReads.length}, ${bandReads.filter(carries).length} with mark`,
  );
  assert(early.length > 0, "the drive saw early requests before the address was clean");
  assert.deepEqual(
    subrequests
      .filter((r) => carries(r.url) || (r.referer && carries(r.referer)))
      .map((r) => r.url),
    [],
    "no request after the opening navigation carries the parameter",
  );
  assert.deepEqual(
    pathful.map((r) => `${r.url} <- ${r.referer}`),
    [],
    "no Referer names the address",
  );
  assert(bandReads.length > 0, "the drive saw band reads after the link");
  assert.deepEqual(bandReads.filter(carries), [], "no band read carries the parameter");
  assert(later.length > 0, "the drive saw requests after the address was clean");
  assert.deepEqual(later.filter(carries), [], "nothing after the replacement carries it");
  await shot(page, "14-incoming-link.png");

  // 13d. Every spelling the servers route to Activity (canonical, trailing slash, encoded) arrives
  //      under the same document policy, so no request after its navigation names that visit's
  //      parameter; a redirect hop is reported apart from the document it lands on. Settings, an
  //      unrelated route, keeps the browser default and its full-address Referers (the control).
  for (const [n, path] of ["/activity", "/activity/", "/%61ctivity"].entries()) {
    const probe = `spelling-${n}-${randomUUID().slice(0, 8)}`;
    const from = opened.requests.length;
    await page.send("Page.navigate", {
      url: `${origin}${path}?day=2026-11-01&mark=${probe}&free=other`,
    });
    const s = await ready(page, `spelling ${path}`, (x) => {
      const at = new URL(x.url);
      return at.pathname === "/activity" && !at.searchParams.has("mark");
    });
    assert.equal(new URL(s.url).searchParams.get("free"), "other", `${path}: other keys survive`);
    const visit = opened.requests.slice(from);
    // The page's own navigation, hop by hop; the Pea panel's frame loads later as its own document
    // and counts among the requests after it.
    const first = visit.find((r) => r.type === "Document");
    const hops = visit.filter((r) => r.type === "Document" && r.id === first?.id);
    const landed = hops.at(-1);
    assert(landed, `${path}: the navigation`);
    const after = visit.slice(visit.indexOf(landed) + 1);
    const named = after.filter((r) => r.url.includes(probe) || r.referer?.includes(probe));
    const policy = opened.policies.get(landed.id);
    log(
      `spelling ${path}: ${hops.map((h) => `${new URL(h.url).pathname} ${h.redirect ? `${h.redirect.status} policy ${h.redirect.policy ?? "default"}` : `document policy ${policy ?? "default"}`}`).join(" -> ")}; then ${after.length} requests, ${named.length} naming the parameter`,
    );
    assert.equal(policy, "strict-origin", `${path}: the document carries the policy`);
    assert(after.length > 0, `${path}: the drive saw requests after the navigation`);
    assert.deepEqual(
      named.map((r) => `${r.url} <- ${r.referer}`),
      [],
      `${path}: none names it`,
    );
  }
  {
    const probe = `control-${randomUUID().slice(0, 8)}`;
    const from = opened.requests.length;
    await page.send("Page.navigate", { url: `${origin}/settings?probe=${probe}` });
    const named = await until("the Settings control", async () => {
      const hits = opened.requests.slice(from).filter((r) => r.referer?.includes(probe));
      return hits.length >= 3 ? hits : false;
    });
    const doc = opened.requests.slice(from).find((r) => r.type === "Document");
    assert(doc, "the Settings navigation");
    const policy = opened.policies.get(doc.id);
    log(
      `control /settings: document policy ${policy ?? "default"}; ${named.length}+ requests name its address`,
    );
    assert.equal(policy, undefined, "an unrelated route keeps the browser default");
  }

  // 13c. A calendar day the zone skipped is said, not silently shown as the next day.
  seen = await open("day=2011-12-30&zone=Pacific%2FApia", "the skipped day");
  assert.match(seen.bounds ?? "", /^2011-12-31 00:00 \(\+14:00\) to 2012-01-01 00:00 \(\+14:00\)/);
  assert.match(
    seen.html,
    /data-skipped-day="2011-12-30"[^>]*>2011-12-30 did not happen in Pacific\/Apia/,
  );
  await shot(page, "15-skipped-day.png");

  // 14. Dark: the sync selected and pointed at; the week.
  await page.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  });
  await open(`day=${DAY}&zone=${encodeURIComponent(ZONE)}`, "dark day");
  assert.equal(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches), true);
  await press(`[data-mark-id="sync:${syncOk}"]`);
  const darkSync = (await g.locate(`[data-mark-id="sync:${syncOk}"]`))!;
  await move(darkSync.x + darkSync.width / 2, darkSync.y + darkSync.height / 2);
  await until("dark readout", async () => ((await read(page)).readout ? true : false));
  await shot(page, "10-dark-sync.png");
  seen = await open("day=2026-10-29&days=7", "dark week");
  labelsApart(seen, "dark week");
  await shot(page, "11-dark-week.png");
  await page.send("Emulation.setEmulatedMedia", { features: [] });

  // 15. Narrow: the page never scrolls sideways, labels stay apart, the readout fits.
  await viewport(820);
  seen = await open(`day=${DAY}&zone=${encodeURIComponent(ZONE)}`, "narrow day");
  assert(seen.overflowX <= 0, `narrow page overflow ${seen.overflowX}`);
  labelsApart(seen, "narrow day");
  await press(`[data-mark-id="sync:${syncOk}"]`);
  const narrowText = await pointReadout(`[data-mark-id="sync:${syncOk}"]`, "end", "narrow sync");
  assert.match(narrowText, /^13:15:00 /, "the narrow readout keeps the sync's own time");
  log(`narrow readout "${narrowText}"`);
  await shot(page, "12-narrow-sync.png");
  seen = await open("day=2026-10-29&days=7", "narrow week");
  assert(seen.overflowX <= 0, `narrow week overflow ${seen.overflowX}`);
  log(`narrow week ticks ${JSON.stringify(labelsApart(seen, "narrow week"))}`);
  await shot(page, "13-narrow-week.png");
  await viewport(1600);

  check(seen.html);
  assert.deepEqual(opened.errors, [], "no page exceptions");

  // 16. A refresh the Host cannot answer drops the evidence: no totals, band or inspector sit
  //     beside the refusal.
  seen = await open(`day=${DAY}&zone=${encodeURIComponent(ZONE)}`, "before the refusal");
  await press(`[data-mark-id="sync:${syncOk}"]`);
  await until("selected before the refusal", async () =>
    (await read(page)).inspector ? true : false,
  );
  host.kill("SIGTERM");
  await exited(host, 20_000);
  await press({ role: "button", name: "Refresh" });
  seen = await until("the refused refresh", async () => {
    const s = await read(page);
    return s.state === "refused" ? s : false;
  });
  assert.equal(seen.answerWindow, null, "no coverage beside a refusal");
  assert.equal(seen.band, false, "no band beside a refusal");
  assert.equal(seen.inspector, null, "no inspector beside a refusal");
  assert.match(seen.html, /Nothing is shown because activity could not be read/);
  log(`refused: ${JSON.stringify(seen.alerts)}`);
  await shot(page, "09-refused.png");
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
