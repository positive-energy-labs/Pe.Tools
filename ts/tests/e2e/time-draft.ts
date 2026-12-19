// A day's time drafted, edited and accepted beside the activity band, as the person does it: the
// built Pe plugin and web on a built p3 (`T3CODE_PE_DIR`), real SQLite, headless Chromium with
// trusted CDP input. Invented Tray traces and one invented staged context item in a disposable
// root. No provider, Revit or Tray. Needs T3's `/activity` route with this branch's draft pane
// mounted in it.
//   From ts, after `pnpm --filter @pe/host build:plugin` and the checkout web build:
//   T3CODE_PE_DIR=<built p3> node --import jiti/register tests/e2e/time-draft.ts
// Without TIME_GATEWAY the Aperture gateway is off and proposing refuses before any call. With
// TIME_GATEWAY=<loopback origin> (a disposable The Current behind it, e.g. the T2 desk-proof
// harness) the person proposes two entries, loses one reply, accepts again without changing them,
// adds an equal row, edits in two tabs, restarts the Host and recovers the lost receipt; it never
// sends either entry twice. TIME_CONTROL names a file the drive writes to steer that receiver.
// TIME_OUT keeps screenshots and the verdict.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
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

/** Every Host output line of every run, scanned for markers at the end. */
let output = "";
let launch: ReturnType<typeof spawn> | undefined;
/** Starts the built Host on the same disposable root; a restart reuses its database. */
const start = async () => {
  let mine = "";
  const child = spawn(
    process.execPath,
    [
      "scripts/run-t3-pe.ts",
      "--t3-dir",
      p3!,
      "--base-dir",
      join(root, "p3"),
      "--no-revit",
      "--no-tray",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  launch = child;
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (c) => {
      output += c;
      mine += c;
    });
  const found = await wait(
    async () => {
      if (child.exitCode !== null) throw Error(`Host exited during startup:\n${mine}`);
      return checkoutBrowserOrigin(mine, true);
    },
    "host origin",
    180_000,
  );
  await wait(async () => discoverHostBaseUrl() ?? undefined, "Host claim", 60_000);
  // The terminal adopts this Host's token; a restart replaces the previous one.
  delete process.env.PE_CONTEXT;
  await adoptTerminalContext();
  log("ready", found);
  return found;
};
const stop = async () => {
  if (!launch) return;
  launch.kill("SIGTERM");
  await exited(launch, 20_000);
  log("host stopped", launch.exitCode, launch.signalCode);
};
const markers = [title, contextMarker, acceptedMarker];
let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
const verdict: Record<string, unknown> = { day, zone, gateway: gateway ? "loopback" : "off" };
try {
  let origin = await start();
  // Read at each call: a restarted Host issues the terminal a new token (`start`).
  const host = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = { "x-pe-context": process.env.PE_CONTEXT! },
  ) => {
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
  const pages: BrowserPage[] = [];
  const read = <T, A extends unknown[] = []>(
    page: BrowserPage,
    fn: (...args: A) => T,
    ...args: A
  ) =>
    (page.evaluate as (f: unknown, ...a: unknown[]) => Promise<unknown>)(fn, ...args) as Promise<
      Awaited<T>
    >;
  const open = async () => {
    const page = await browser!.page();
    pages.push(page);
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
  // review-2 S1: typed hours are the person's, not the Host's floor. 0.25 h on Mail claims more
  // than was measured, and the view says by how much instead of claiming none does.
  const excess = 25 * 36_000 - second.measured!.ms;
  assert.equal(
    await read(page, () =>
      Number(document.querySelector("[data-time-excess]")?.getAttribute("data-time-excess")),
    ),
    excess,
  );
  assert.match(await text(page), /more than was measured, on 1 entry/);
  // review-2 L2: a category is never billed. Its unbilled reason cannot be chosen, and nothing
  // calls the absence of one "billed".
  assert.equal(
    await read(
      page,
      (s: string) => (document.querySelector(s) as HTMLSelectElement).disabled,
      field(first.key, "Unbilled"),
    ),
    true,
  );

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
  const byTerminal = await host("/pe/time/accept", { day, zone, digest: current.digest });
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
  assert.doesNotMatch(await text(page), /\(billed\)/);
  assert.deepEqual(
    acceptance.entries.map((e) => e.args),
    [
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
    ],
  );
  assert.deepEqual(
    acceptance.entries.map((e) => e.measured),
    [first.measured, second.measured],
  );
  assert.deepEqual(acceptance.corrections, { added: 0, removed: 0, changed: 2 });
  verdict.acceptance = {
    acceptanceId: acceptance.acceptanceId,
    revision: acceptance.revision,
    entries: acceptance.entries,
    payloadDigest: acceptance.payloadDigest,
    corrections: acceptance.corrections,
  };
  log("accepted revision", acceptance.revision, "entries", acceptance.entries.length);
  await shot(page, "6-accepted.png", "[data-time-acceptance]");

  await one.press({ role: "button", name: "Check where proposals would go" });
  if (!gateway) {
    // Gateway off: proposing refuses before anything leaves.
    assert.equal(await until("propose refused", () => refusal(page)), "time.gateway-unset");
    verdict.propose = "time.gateway-unset";
    await shot(page, "7-gateway-off.png", "[data-time-refusal]");
  } else {
    const destination = async (tab: BrowserPage) =>
      String(
        await until("destination", () =>
          read(
            tab,
            () =>
              (document.querySelector("[data-time-destination]") as HTMLElement | null)
                ?.innerText ?? null,
          ),
        ),
      );
    const shown = await destination(page);
    assert.match(shown, /Jessica Rivera/);
    assert.match(shown, /2026-W28/);
    /** Every send on screen: key, state, receipt. */
    const sends = (tab: BrowserPage) =>
      read(tab, () =>
        [...document.querySelectorAll("[data-time-delivery]")].map((row) => [
          row.getAttribute("data-time-delivery"),
          row.querySelector("[data-time-outbox]")?.getAttribute("data-time-outbox") ?? null,
          row.querySelector("[data-time-outbox]")?.getAttribute("data-time-receipt") ?? null,
        ]),
      );
    const offered = (tab: BrowserPage, name: string) =>
      read(tab, () => document.body.innerHTML).then((html) => html.includes(`aria-label="${name}`));
    const [k1, k2] = acceptance.entries.map((e) => e.key);
    // review-2 L3: a row with unsaved changes is never proposed as stored. Discarding the edit
    // offers it again.
    await one.fill(field(k1, "Detail"), "typed before proposing");
    const proposable = (tab: BrowserPage, n: number) =>
      read(
        tab,
        (label: string) =>
          document.querySelector(`[aria-label^="${label}"]`)?.getAttribute("aria-disabled") !==
          "true",
        `Propose entry ${n} to`,
      );
    assert.equal(await proposable(page, 1), false);
    assert.equal(await proposable(page, 2), true);
    await shot(page, "6b-dirty-propose.png", "[data-time-acceptance]");
    await one.press({ role: "button", name: "Discard edits" });
    assert.equal(await proposable(page, 1), true);
    await one.press({ role: "button", name: /^Propose entry 1 to / });
    await until("entry 1 received", async () => (await sends(page)).length === 1);
    assert.deepEqual(
      (await sends(page)).map((r) => r.slice(1)),
      [["proposed", "received"]],
    );
    // The receiver drops the reply to the second proposal after committing it.
    steer("drop");
    await one.press({ role: "button", name: /^Propose entry 2 to / });
    await until("entry 2 uncertain", async () => (await sends(page)).length === 2);
    const keys = (await sends(page)).map((r) => r[0]!);
    assert.deepEqual(
      (await sends(page)).map((r) => r.slice(1)),
      [
        ["proposed", "received"],
        ["ambiguous", "unchecked"],
      ],
    );
    assert(keys[0]!.startsWith(`pe:time:${day}:${k1}#1@`), keys[0]);
    assert(keys[1]!.startsWith(`pe:time:${day}:${k2}#1@`), keys[1]);
    assert.equal(await offered(page, "Propose entry"), false);
    await shot(page, "7-uncertain.png", "[data-time-deliveries]");
    // A lookup under another application finds nothing: unknown, never resent.
    steer("newapp");
    await one.press({ role: "button", name: /^Check status of / });
    await until("entry 2 unknown", async () => (await sends(page))[1]?.[2] === "unknown");
    assert.match(await text(page), /look for it in The Current, or enter it there yourself/);
    await shot(page, "8-unknown.png", "[data-time-deliveries]");

    // review-1 S1: untick the only context item, save and accept again. No sent argument
    // changes. Both sends stay listed and checkable, and neither entry is offered again.
    await one.press("[data-time-context-item] input[type=checkbox]");
    await one.press({ role: "button", name: "Save edits" });
    await until("fourth revision", async () => (await revision(page)) === 4);
    await one.press({ role: "button", name: /^Accept 2 entries/ });
    const second = await until("accepted again", async () => {
      const state = await dayState();
      return state.acceptance?.revision === 4 ? state : undefined;
    });
    assert.equal(second.acceptance!.payloadDigest, acceptance.payloadDigest);
    assert.deepEqual(second.acceptance!.entries, acceptance.entries);
    await until("second acceptance on screen", () =>
      read(
        page,
        () =>
          document.querySelector("[data-time-acceptance]")?.getAttribute("data-time-acceptance") ??
          null,
      ).then((id) => id === second.acceptance!.acceptanceId),
    );
    assert.deepEqual(
      (await sends(page)).map((r) => r[0]),
      keys,
    );
    assert.equal(await read(page, () => document.querySelectorAll("[data-time-sent]").length), 2);
    assert.equal(await offered(page, "Propose entry"), false);
    assert.equal(await offered(page, "Check where proposals would go"), false);
    assert.equal(await offered(page, "Check status of"), true);
    assert.equal(
      await read(
        page,
        () => document.querySelectorAll("[data-time-entry][data-time-locked]").length,
      ),
      2,
    );
    await shot(page, "9-accepted-again.png", "[data-time-deliveries]");

    // An equal row is its own entry: add it, move it first, save and accept. Only it is offered.
    await one.press({ role: "button", name: "Add an entry" });
    const twin = await read(page, () =>
      [...document.querySelectorAll("[data-time-entry]")].at(-1)!.getAttribute("data-time-entry"),
    );
    assert(twin && twin !== k1 && twin !== k2);
    await one.fill(field(twin, "Hours"), "0.25");
    await one.choose(field(twin, "Activity"), "g");
    await one.choose(field(twin, "Category"), "i");
    await one.fill(field(twin, "Detail"), "Coordination with structure");
    await one.press({ role: "button", name: "Move entry 3 up" });
    await one.press({ role: "button", name: "Move entry 2 up" });
    await one.press({ role: "button", name: "Save edits" });
    await until("fifth revision", async () => (await revision(page)) === 5);
    await one.press({ role: "button", name: /^Accept 3 entries/ });
    const third = await until("third acceptance", async () => {
      const state = await dayState();
      return state.acceptance?.revision === 5 ? state.acceptance : undefined;
    });
    assert.deepEqual(
      third.entries.map((e) => e.key),
      [twin, k1, k2],
    );
    assert.deepEqual(third.entries[0].args, third.entries[2].args);
    await until("third acceptance on screen", () =>
      read(
        page,
        () =>
          document.querySelector("[data-time-acceptance]")?.getAttribute("data-time-acceptance") ??
          null,
      ).then((id) => id === third.acceptanceId),
    );
    await one.press({ role: "button", name: "Check where proposals would go" });
    await destination(page);
    assert.equal(await offered(page, "Propose entry 1 to"), true);
    assert.equal(await offered(page, "Propose entry 2 to"), false);
    assert.equal(await offered(page, "Propose entry 3 to"), false);
    await shot(page, "10-equal-row.png", "[data-time-acceptance]");

    // review-1 L2: a lookup keeps a detail typed but not saved.
    await one.fill(field(twin, "Detail"), "typed, not saved");
    await one.press({ role: "button", name: /^Check status of / });
    await until("lookup answered", () =>
      read(page, () => (document.querySelector('[aria-busy="true"]') ? null : true)),
    );
    assert.equal((await sends(page))[1]?.[2], "unknown");
    const typed = (tab: BrowserPage) =>
      read(
        tab,
        (s: string) => (document.querySelector(s) as HTMLInputElement).value,
        field(twin, "Detail"),
      );
    assert.equal(await typed(page), "typed, not saved");
    assert.equal(await read(page, () => !!document.querySelector("[data-time-outdated]")), false);
    // review-2 L3: that row now has an unsaved change, so it is not offered as stored.
    assert.equal(await proposable(page, 1), false);
    await one.press({ role: "button", name: "Discard edits" });
    assert.equal(await proposable(page, 1), true);

    // Another tab reloads the day, sees every send, and changes the unsent sibling.
    const other2 = await open();
    const three = act(other2);
    await three.front();
    assert.equal(await revision(other2), 5);
    assert.deepEqual(
      (await sends(other2)).map((r) => r[0]),
      keys,
    );
    await three.fill(field(twin, "Detail"), "Typed elsewhere");
    await three.press({ role: "button", name: "Save edits" });
    await until("sixth revision", async () => (await revision(other2)) === 6);
    await shot(other2, "11-other-tab.png", "[data-time-entries]");

    // review-1 L1: the first tab still shows revision 5's acceptance. Its proposal refuses
    // before anything leaves.
    await one.front();
    await one.press({ role: "button", name: /^Propose entry 1 to / });
    assert.equal(await until("stale proposal refused", () => refusal(page)), "time.draft-changed");
    assert.equal((await sends(page)).length, 2);
    await shot(page, "12-stale-propose.png", "[data-time-refusal]");

    // Two saves from one revision at the same instant, as the person's browser: one wins.
    const base = (await dayState()).draft!;
    const raced = await read(
      page,
      async ({ body, header, service }: { body: string; header: string; service: string }) => {
        const save = () =>
          fetch("/pe/time/draft", {
            method: "PUT",
            headers: { "content-type": "application/json", [header]: service },
            body,
          }).then((r) => r.headers.get("x-pe-refusal") ?? String(r.status));
        return (await Promise.all([save(), save()])).sort();
      },
      {
        header: HOST_RUNTIME_SERVICE_HEADER,
        service: cfg.serviceName,
        body: JSON.stringify({
          day,
          zone,
          baseDigest: base.digest,
          contextIds: base.contextIds,
          entries: base.entries.map(({ measured: _m, ...e }) => ({
            ...e,
            detail: e.key === twin ? "Concurrent" : e.detail,
          })),
        }),
      },
    );
    assert.deepEqual(raced, ["200", "time.draft-changed"]);
    verdict.concurrentSave = raced;

    // The Host restarts. The day reopens with both sends, and the lost receipt is recovered by
    // its original key. Nothing is offered or sent again.
    for (const tab of pages.splice(0)) await tab.close().catch(() => {});
    await stop();
    origin = await start();
    const after = await open();
    const four = act(after);
    await four.front();
    assert.equal(await revision(after), 7);
    assert.deepEqual(
      (await sends(after)).map((r) => r.slice(0, 2)),
      [
        [keys[0], "proposed"],
        [keys[1], "ambiguous"],
      ],
    );
    steer("");
    await four.press({ role: "button", name: /^Check status of / });
    await until("entry 2 received", async () => (await sends(after))[1]?.[2] === "received");
    assert.match(await text(after), /nothing here says whether the hours are posted/);
    assert.equal(await offered(after, "Check status of"), false);
    assert.equal(await offered(after, "Propose entry"), false);
    const final = await read(after, () =>
      [...document.querySelectorAll("[data-time-delivery]")].map(
        (row) => (row as HTMLElement).innerText,
      ),
    );
    assert(
      final.every(
        (t) => /Jessica Rivera/.test(t) && /2026-W28/.test(t) && /unbilled reason/.test(t),
      ),
    );
    await shot(after, "13-restarted-recovered.png", "[data-time-deliveries]");
    const ledger = await dayState();
    verdict.deliveries = ledger.deliveries;
    verdict.recovered = {
      key: keys[1],
      proposalId: ledger.deliveries.find((row) => row.key === keys[1])?.proposalId,
    };
    log("deliveries", verdict.deliveries);
  }
  assert.deepEqual(errors, [], "page exceptions");
  writeFileSync(join(OUT, "verdict.json"), JSON.stringify(verdict, null, 2));
} finally {
  await browser?.close().catch(() => {});
  await stop();
  for (const marker of markers) assert(!output.includes(marker), "marker in Host output");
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
  `2@${timeNamespaces.delivery}`,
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
