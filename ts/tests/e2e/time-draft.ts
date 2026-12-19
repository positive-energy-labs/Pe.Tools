// A day's time drafted, edited and accepted beside the activity band, as the person does it: the
// built Pe plugin and web on a built p3 (`T3CODE_PE_DIR`), real SQLite, headless Chromium with
// trusted CDP input. Invented Tray traces and one invented staged context item in a disposable
// root. No provider, Revit or Tray. Needs T3's `/activity` route beside this branch's draft pane.
//   From ts/apps/host, after `pnpm --filter @pe/host build:plugin` and the checkout web build:
//   T3CODE_PE_DIR=<built p3> node --import tsx ../../tests/e2e/time-draft.ts
// Without TIME_GATEWAY the Aperture gateway is off and proposing refuses before any call. With
// TIME_GATEWAY=<loopback origin> (a disposable The Current behind it, e.g. the T2 desk-proof
// harness) the person also proposes and looks up proposals; TIME_CONTROL names a file the drive
// writes to steer that receiver. TIME_OUT keeps screenshots and the verdict.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { checkoutBrowserOrigin, exited, wait } from "./owned-runtime.ts";

const log = (...parts: unknown[]) => console.log(...parts);
const until = <T>(what: string, check: () => Promise<T | undefined | false>, ms = 60_000) =>
  wait(async () => (await check()) || undefined, what, ms) as Promise<T>;
const p3 = process.env.T3CODE_PE_DIR;
assert(p3, "Set T3CODE_PE_DIR to a built p3 checkout");
const gateway = process.env.TIME_GATEWAY ?? null;
const control = process.env.TIME_CONTROL ?? null;
if (gateway) assert.match(gateway, /^http:\/\/127\.0\.0\.1:\d+$/, "loopback gateways only");
process.chdir(resolve(import.meta.dirname, "../../apps/host"));
for (const key of [
  "PE_HOST_RUNTIME_ROOT",
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_CONTEXT",
  "PE_AGENT_SHELL",
  "PE_TEST_HOME_ROOT",
  "PE_SERVICE_LEASE_PATH",
])
  assert(!process.env[key], key);
for (const key of Object.keys(process.env)) if (key.startsWith("T3CODE_")) delete process.env[key];
const OUT = resolve(process.env.TIME_OUT ?? "../../../.artifacts/time-draft");
mkdirSync(OUT, { recursive: true });
const root = mkdtempSync(resolve("../../../.artifacts/time-draft-"));
log(
  "drive",
  root,
  "revision",
  execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
);
log("gateway", gateway ?? "off");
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
Object.assign(process.env, { PE_LANE: "dev", PE_DEV_NO_REVIT: "1", PE_DEV_NO_TRAY: "1" });

const { resolveDesktopHostConfig, desktopPeDbPath } =
  await import("../../apps/host/src/desktop-config.ts");
const { ActivityHistory } = await import("../../apps/host/src/activity.ts");
const { appendContext, timeNamespaces } = await import("../../apps/host/src/time/store.ts");
const { configuredApertureGateway } = await import("../../apps/host/src/aperture-gateway.ts");
const { readTier } = await import("../../packages/host-internal/src/settings-files.ts");
const { openPeDb } = await import("../../packages/host-internal/src/sqlite/pe-db.ts");
const { discoverHostBaseUrl, adoptTerminalContext } =
  await import("../../packages/product-catalog/src/node/host-config.ts");
const { shellActivity, timeDayStateSchema } = await import("@pe/host-contracts/agent");

const cfg = resolveDesktopHostConfig();
const dbFile = desktopPeDbPath(cfg);
assert(dbFile.startsWith(root + sep));
process.env.PE_TOOLS_HOST_SERVICE_NAME = cfg.serviceName;
// The only gateway this Host may use: none, or the loopback receiver. Never the firm default.
const settings = readTier("user", "aperture", null).path;
assert(settings !== null && settings.startsWith(root + sep));
mkdirSync(dirname(settings), { recursive: true });
writeFileSync(settings, JSON.stringify({ gateway: gateway ?? false }));
assert.equal(configuredApertureGateway(), gateway);
const steer = (mode: string) => control && writeFileSync(control, mode);
steer("");

const title = "private-title-" + randomUUID();
const contextMarker = "private-context-" + randomUUID();
const acceptedMarker = "accepted-detail-" + randomUUID();
const zone = "UTC";
// The receiver's open week (2026-W28); a past day either way.
const day = "2026-07-06";
const at = (minutes: number) => Date.parse(day + "T09:00:00Z") + minutes * 60_000;
{
  const db = openPeDb(dbFile);
  try {
    const history = new ActivityHistory(db);
    const session = randomUUID();
    let sequence = 0;
    const tray = (ms: number, event: object) =>
      history.line(
        JSON.stringify({ source: "tray", session, sequence: ++sequence, at: ms, event }),
      );
    const work = (from: number, to: number, app: string) => {
      for (let ms = at(from); ms < at(to); ms += 5000)
        tray(ms, {
          kind: "foreground",
          app,
          pid: app === "Revit" ? 41 : 42,
          processStartMs: at(-60),
          title,
          lastInputMs: ms,
        });
    };
    work(0, 40, "Revit");
    work(40, 52, "Mail");
    for (let ms = at(52); ms < at(60); ms += 5000) tray(ms, { kind: "idle", lastInputMs: at(52) });
    work(60, 75, "Revit");
    for (let ms = at(75); ms <= at(80); ms += 5000) tray(ms, { kind: "idle", lastInputMs: at(75) });
    // Staging itself is proven in the Host harness with an owner-initiated Pea identity. Here the
    // store's own writer lays one item down for the person to review in the browser.
    db.transaction("drive.context", (tx) =>
      appendContext(tx, [
        {
          id: randomUUID(),
          day,
          source: "calendar",
          label: "Coordination call",
          excerpt: contextMarker,
          stagedAt: Date.now(),
          from: { thread: "drive-thread", turn: "drive-turn" },
        },
      ]),
    );
  } finally {
    db.close();
  }
}

const launch = spawn(
  process.execPath,
  [
    "scripts/run-t3-pe.ts",
    "--t3-dir",
    p3,
    "--base-dir",
    join(root, "p3"),
    "--no-revit",
    "--no-tray",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
for (const stream of [launch.stdout, launch.stderr]) stream.on("data", (c) => (output += c));
const markers = [title, contextMarker, acceptedMarker];
let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
const verdict: Record<string, unknown> = { day, zone, gateway: gateway ? "loopback" : "off" };
try {
  const origin = await wait(
    async () => {
      if (launch.exitCode !== null) throw Error(`Host exited during startup:\n${output}`);
      return checkoutBrowserOrigin(output, true);
    },
    "host origin",
    180_000,
  );
  await wait(async () => discoverHostBaseUrl() ?? undefined, "Host claim", 60_000);
  log("ready", origin);
  await adoptTerminalContext();
  const terminal = { "x-pe-context": process.env.PE_CONTEXT! };
  const host = async (path: string, body: unknown, headers: Record<string, string> = terminal) => {
    const res = await fetch(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert(!text.includes(title), "title disclosure on " + path);
    return { status: res.status, code: res.headers.get("x-pe-refusal"), json: JSON.parse(text) };
  };
  const dayState = async () =>
    timeDayStateSchema.parse((await host("/pe/time/day", { day, zone })).json);

  // Independent oracle: the T1 read from the local terminal, every page, foreground per app.
  const { window } = await dayState();
  const measured = new Map<string, number>();
  let after: unknown;
  do {
    const answer = await host("/pe/reads/value", {
      read: shellActivity.key,
      args: { ...window, ...(after ? { after } : {}) },
    });
    const page = shellActivity.data.parse(answer.json.value);
    for (const row of page.rows)
      if (row.source === "attention" && row.event.kind === "foreground")
        measured.set(row.event.app, (measured.get(row.event.app) ?? 0) + row.through - row.at);
    after = page.next;
  } while (after);
  verdict.oracle = Object.fromEntries(measured);
  log("terminal read: foreground ms per app", verdict.oracle);
  assert.deepEqual([...measured.keys()].sort(), ["Mail", "Revit"]);

  browser = await openBrowser({ mode: "headless", home: join(root, "chromium") });
  const errors: string[] = [];
  const read = <T>(page: BrowserPage, fn: () => T) =>
    page.evaluate(fn as () => never) as Promise<T>;
  const open = async () => {
    const page = await browser!.page();
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    page.subscribe(({ method, params }) => {
      if (method === "Runtime.exceptionThrown") errors.push(JSON.stringify(params));
    });
    await page.send("Page.navigate", { url: `${origin}/activity?day=${day}&zone=${zone}` });
    await until("band ready and draft pane open", () =>
      read(page, () =>
        document.querySelector('[data-activity-route="ready"]') &&
        document.querySelector("[data-draft-revision]")
          ? true
          : null,
      ),
    );
    return page;
  };
  const revision = (page: BrowserPage) =>
    read(page, () =>
      Number(document.querySelector("[data-draft-revision]")?.getAttribute("data-draft-revision")),
    );
  const refusal = (page: BrowserPage) =>
    read(
      page,
      () =>
        document.querySelector("[data-time-refusal]")?.getAttribute("data-time-refusal") ?? null,
    );
  const text = (page: BrowserPage) => read(page, () => document.body.innerText);
  const shot = async (page: BrowserPage, name: string, show?: string) => {
    if (show)
      await page.evaluate((s: string) => {
        document.querySelector(s)?.scrollIntoView({ block: "center" });
        return null;
      }, show);
    await new Promise((r) => setTimeout(r, 600));
    const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
      data: string;
    };
    writeFileSync(join(OUT, name), Buffer.from(data, "base64"));
    log("screenshot", join(OUT, name));
  };
  // A background tab can be frozen; the person acts in the tab in front.
  const front = (page: BrowserPage) => page.send("Page.bringToFront");
  const act = (page: BrowserPage) => {
    const g = gestures(page as never);
    return {
      front: () => front(page),
      press: async (target: Parameters<typeof g.click>[0]) => {
        const result = await g.click(target);
        assert.equal(
          result.outcome,
          "done",
          `press ${JSON.stringify(target)}: ${JSON.stringify(result)}`,
        );
      },
      /** Replace a field's text the way a person does: select all, then type. */
      fill: async (selector: string, value: string) => {
        assert.equal((await g.press("Ctrl+a", { target: selector })).outcome, "done");
        assert.equal((await g.press("Backspace")).outcome, "done");
        if (value) assert.equal((await g.type(selector, value)).outcome, "done");
      },
      /** A closed select takes a typed letter, as from the keyboard. */
      choose: async (selector: string, letter: string) => {
        await page.evaluate((s: string) => {
          (document.querySelector(s) as HTMLElement).focus();
          return null;
        }, selector);
        assert.equal((await g.press(letter)).outcome, "done");
      },
    };
  };
  const field = (key: string, name: string) => `[data-time-entry="${key}"] [aria-label^="${name}"]`;

  const page = await open();
  const one = act(page);
  assert.equal(await revision(page), 0);
  await shot(page, "1-no-draft.png");
  await one.press({ role: "button", name: "Draft from recorded activity" });
  await until("first revision", async () => (await revision(page)) === 1);

  // The stored draft is the terminal's read, application by application, never rounded up.
  const built = await dayState();
  const draft = built.draft!;
  const expected = [...measured.entries()].sort((a, b) => b[1] - a[1]);
  assert.deepEqual(
    draft.entries.map((e) => [
      e.measured?.app,
      e.measured?.ms,
      e.hours,
      e.activity,
      e.line,
      e.category,
    ]),
    expected.map(([app, ms]) => [app, ms, Math.floor(ms / 36_000) / 100, null, null, null]),
  );
  const shown = await read(page, () =>
    [...document.querySelectorAll("[data-time-entry]")].map((row) => [
      row.getAttribute("data-time-entry"),
      (row.querySelector('[aria-label^="Hours"]') as HTMLInputElement).value,
      (row as HTMLElement).innerText.includes("Measured"),
    ]),
  );
  assert.deepEqual(
    shown,
    draft.entries.map((e) => [e.key, String(e.hours), true]),
  );
  assert.equal(await read(page, () => !!document.querySelector("[data-time-stale]")), false);
  verdict.draft = { revision: draft.revision, entries: shown, evidence: draft.evidence };
  log("draft rows on screen = Host draft = terminal read", shown);
  await shot(page, "2-draft.png");

  // "Show in band" points at the entry's first attention interval.
  await one.press({ role: "button", name: /^Show in band/ });
  await until("band selection", () =>
    read(page, () =>
      /\(1 of \d+\)/.test(document.querySelector("[data-time-entry]")!.textContent!),
    ),
  );

  // A second tab on the same day, opened before the person edits in the first.
  const other = await open();
  const two = act(other);
  const [first, second] = draft.entries;
  await one.front();
  await one.choose(field(first.key, "Activity"), "m");
  await one.choose(field(first.key, "Category"), "t");
  await one.fill(field(first.key, "Detail"), "Ductwork layout " + acceptedMarker);
  await one.choose(field(second.key, "Activity"), "g");
  await one.choose(field(second.key, "Category"), "i");
  await one.fill(field(second.key, "Hours"), "0.25");
  await one.press("[data-time-context-item] input[type=checkbox]");
  const staged = await read(
    page,
    () => document.querySelectorAll("[data-time-entry] [data-staged]").length,
  );
  assert(staged >= 5, `unsaved fields read bold (${staged})`);
  await shot(page, "3-edited.png");
  await one.press({ role: "button", name: "Save edits" });
  await until("second revision", async () => (await revision(page)) === 2);
  const saved = (await dayState()).draft!;
  assert.deepEqual(
    saved.entries.map((e) => [e.activity, e.category, e.line, e.hours, e.measured]),
    [
      ["m-design", "training", null, first.hours, first.measured],
      ["general", "internal-meetings", null, 0.25, second.measured],
    ],
  );
  assert.deepEqual(saved.contextIds, [built.context[0].id]);

  // The second tab still shows revision 1: its save refuses and it stops offering save and accept.
  await two.front();
  await two.fill(field(first.key, "Detail"), "stale tab edit");
  await two.press({ role: "button", name: "Save edits" });
  assert.equal(await until("stale save refused", () => refusal(other)), "time.draft-changed");
  assert(await read(other, () => !!document.querySelector("[data-time-outdated]")));
  assert.equal(
    await read(other, () =>
      document.querySelector('[aria-label^="Accept "]')?.getAttribute("aria-disabled"),
    ),
    "true",
  );
  await shot(other, "4-stale-save.png", "[data-time-outdated]");
  await two.press({ role: "button", name: "Load the current draft" });
  await until("tab 2 at revision 2", async () => (await revision(other)) === 2);
  assert.equal(await read(other, () => !!document.querySelector("[data-time-outdated]")), false);

  // The first tab saves again; tab 2 accepts what it shows, no longer the stored revision.
  await one.front();
  await one.fill(field(second.key, "Detail"), "Coordination with structure");
  await one.press({ role: "button", name: "Save edits" });
  await until("third revision", async () => (await revision(page)) === 3);
  await two.front();
  await two.press({ role: "button", name: /^Accept / });
  assert.equal(await until("stale accept refused", () => refusal(other)), "time.draft-changed");
  assert.equal((await dayState()).acceptance, null);
  await shot(other, "5-stale-accept.png", "[data-time-outdated]");
  await other.close();
  await one.front();

  // Nobody but the person's browser accepts or drafts. Staging is Pea's alone.
  const current = (await dayState()).draft!;
  const byTerminal = await host("/pe/time/accept", { day, digest: current.digest });
  assert.deepEqual([byTerminal.status, byTerminal.code], [403, "time.browser-only"]);
  const draftByTerminal = await host("/pe/time/draft", { day, zone, replace: current.digest });
  assert.deepEqual([draftByTerminal.status, draftByTerminal.code], [403, "time.browser-only"]);
  const anonymous = await host("/pe/time/day", { day, zone }, {});
  assert(anonymous.status === 401 || anonymous.status === 403, String(anonymous.status));
  const stage = await host("/pe/time/context", {
    day,
    items: [{ source: "note", label: "x", excerpt: "" }],
  });
  assert.deepEqual([stage.status, stage.code], [403, "time.owner-turn-only"]);
  verdict.refusals = {
    acceptByTerminal: byTerminal.code,
    draftByTerminal: draftByTerminal.code,
    anonymous: anonymous.status,
    stageByTerminal: stage.code,
  };
  log("refusals", verdict.refusals);

  // The person accepts revision 3 exactly.
  await one.press({ role: "button", name: /^Accept 2 entries/ });
  await until("accepted", () =>
    read(
      page,
      () =>
        document.querySelector("[data-time-acceptance]")?.getAttribute("data-time-acceptance") ??
        null,
    ),
  );
  const acceptance = (await dayState()).acceptance!;
  assert.equal(acceptance.revision, 3);
  assert.equal(acceptance.draftDigest, current.digest);
  assert.deepEqual(acceptance.payload, [
    {
      day,
      hours: first.hours,
      activity: "m-design",
      category: "training",
      detail: "Ductwork layout " + acceptedMarker,
    },
    {
      day,
      hours: 0.25,
      activity: "general",
      category: "internal-meetings",
      detail: "Coordination with structure",
    },
  ]);
  assert.deepEqual(acceptance.corrections, { added: 0, removed: 0, changed: 2 });
  verdict.acceptance = {
    acceptanceId: acceptance.acceptanceId,
    revision: acceptance.revision,
    payload: acceptance.payload,
    payloadDigest: acceptance.payloadDigest,
    corrections: acceptance.corrections,
  };
  log("accepted revision", acceptance.revision, "entries", acceptance.payload.length);
  await shot(page, "6-accepted.png", "[data-time-acceptance]");

  await one.press({ role: "button", name: "Check where proposals would go" });
  if (!gateway) {
    // Gateway off: proposing refuses before anything leaves.
    assert.equal(await until("propose refused", () => refusal(page)), "time.gateway-unset");
    verdict.propose = "time.gateway-unset";
    await shot(page, "7-gateway-off.png", "[data-time-refusal]");
  } else {
    const destination = String(
      await until("destination", () =>
        read(
          page,
          () =>
            (document.querySelector("[data-time-destination]") as HTMLElement | null)?.innerText ??
            null,
        ),
      ),
    );
    assert.match(destination, /Jessica Rivera/);
    assert.match(destination, /2026-W28/);
    const outbox = () =>
      read(page, () =>
        [...document.querySelectorAll("[data-time-outbox]")].map((e) => [
          e.getAttribute("data-time-outbox"),
          e.getAttribute("data-time-receipt"),
        ]),
      );
    const offered = (name: string) =>
      read(page, () => document.body.innerHTML).then((html) =>
        html.includes(`aria-label="${name}`),
      );
    await one.press({ role: "button", name: /^Propose entry 1 to / });
    await until("entry 1 received", async () => (await outbox()).length === 1);
    assert.deepEqual(await outbox(), [["proposed", "received"]]);
    // The receiver drops the reply to the second proposal after committing it.
    steer("drop");
    await one.press({ role: "button", name: /^Propose entry 2 to / });
    await until("entry 2 uncertain", async () => (await outbox()).length === 2);
    assert.deepEqual(await outbox(), [
      ["proposed", "received"],
      ["ambiguous", "unchecked"],
    ]);
    assert.equal(await offered("Propose entry 2"), false);
    await shot(page, "7-uncertain.png", '[data-time-accepted="1"]');
    // A lookup under another application finds nothing: unknown, never resent.
    steer("newapp");
    await one.press({ role: "button", name: "Check status of entry 2" });
    await until("entry 2 unknown", async () => (await outbox())[1]?.[1] === "unknown");
    assert.match(await text(page), /look for it in The Current, or enter it there yourself/);
    assert.equal(await offered("Propose entry 2"), false);
    await shot(page, "8-unknown.png", '[data-time-accepted="1"]');
    steer("");
    await one.press({ role: "button", name: "Check status of entry 2" });
    await until("entry 2 received", async () => (await outbox())[1]?.[1] === "received");
    assert.deepEqual(await outbox(), [
      ["proposed", "received"],
      ["proposed", "received"],
    ]);
    assert.match(await text(page), /nothing here says whether the hours are posted/);
    assert.equal(await offered("Check status"), false);
    verdict.outbox = (await dayState()).outbox.map((r) => ({
      key: r.key,
      index: r.index,
      state: r.state,
      proposalId: r.proposalId,
    }));
    log("outbox", verdict.outbox);
    await shot(page, "9-received.png", '[data-time-accepted="1"]');
  }
  assert.deepEqual(errors, [], "page exceptions");
  writeFileSync(join(OUT, "verdict.json"), JSON.stringify(verdict, null, 2));
} finally {
  await browser?.close().catch(() => {});
  launch.kill("SIGTERM");
  await exited(launch, 20_000);
  for (const marker of markers) assert(!output.includes(marker), "marker in Host output");
  log("host stopped", launch.exitCode, launch.signalCode);
}

// Every table and every text file under the disposable root: each marker only where it belongs.
const sql = new DatabaseSync(dbFile, { readOnly: true });
const hits = new Set<string>();
try {
  const q = (x: string) => '"' + x.replaceAll('"', '""') + '"';
  const tables = sql
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  for (const { name } of tables) {
    const columns = sql.prepare("SELECT name FROM pragma_table_info(?)").all(name) as {
      name: string;
    }[];
    const where = columns.map((c) => `instr(CAST(${q(c.name)} AS TEXT), $m) > 0`).join(" OR ");
    const scope = name === "kv" ? "ns" : `'${name}'`;
    for (const [index, marker] of markers.entries())
      for (const row of sql
        .prepare(`SELECT ${scope} AS at FROM ${q(name)} WHERE ${where}`)
        .all({ m: marker }) as { at: string }[])
        hits.add(`${index}@${row.at}`);
  }
} finally {
  sql.close();
}
const allowed = [
  "0@private_activity",
  `1@${timeNamespaces.context}`,
  `2@${timeNamespaces.draft}`,
  `2@${timeNamespaces.accept}`,
];
assert.deepEqual(
  [...hits].filter((h) => !allowed.includes(h)),
  [],
  "markers outside private storage",
);
let scanned = 0;
for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/(\.jsonl?|\.log|\.txt|\.ndjson)$/.test(entry.name)) continue;
  const contents = readFileSync(join(entry.parentPath, entry.name), "utf8");
  for (const marker of markers) assert(!contents.includes(marker), `marker in ${entry.name}`);
  scanned++;
}
log("pe.db marker homes", [...hits].sort(), "text files clean", scanned);
writeFileSync(join(OUT, "scan.json"), JSON.stringify({ hits: [...hits].sort(), scanned }, null, 2));
rmSync(root, { recursive: true });
