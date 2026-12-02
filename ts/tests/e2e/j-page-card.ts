/**
 * A published Page opens from its transcript card, with no link in the reply, across a host
 * restart; each publish call has its own card, a republish and a refusal included; a call the
 * engine did not name publishes with no card. Owns an
 * isolated home, the substituted engine (`tests/fixtures/t3-engine`), two host runs and a headless
 * browser. Never starts Revit. Run from `ts`: `node --import jiti/register tests/e2e/j-page-card.ts`.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openBrowser } from "@pe/browser";
import { connect, type Page } from "./cdp.ts";
import { exited, stopOwned, wait } from "./owned-runtime.ts";

const ts = resolve(import.meta.dirname, "../..");
const dir = resolve(
  ts,
  "..",
  ".artifacts",
  "runs",
  `page-card-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}`,
  String(Date.now()),
);
await mkdir(dir, { recursive: true });
const home = await mkdtemp(join(tmpdir(), "pe-page-card-"));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PE_TOOLS_PRODUCT_HOME: home,
  LOCALAPPDATA: join(dir, "localappdata"),
  APPDATA: join(dir, "appdata"),
  PE_LANE: "dev",
  PE_TOOLS_SHARED_ROOT: join(home, "fixture-firm"),
  CONVERSATION_WORK_ARTIFACT_DIR: dir,
  // The substituted engine's own Pea connection resolves this run's host from this home.
  PE_TEST_CODEX_PRODUCT_HOME: home,
};
for (const key of [
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_TOOLS_FRONTEND_BASE_URL",
  "PE_SERVICE_LEASE_PATH",
  "PE_TEST_HOME_ROOT",
])
  delete env[key];
const { seedConversationWork } = await import("../journey-fixtures/conversation-work.fixture.ts");
Object.assign(env, (await seedConversationWork(home, dir)).providerEnv);

type Host = { child: ChildProcess; token: string; port: number; web: string; log: () => string };
async function startHost(run: number): Promise<Host> {
  let log = "";
  const child = spawn(
    process.execPath,
    ["--import", "jiti/register", "src/dev.ts", "--no-revit", "--no-tray"],
    {
      cwd: join(ts, "apps", "host"),
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  const append = (chunk: Buffer) => {
    log += chunk.toString();
    void writeFile(join(dir, `host-${run}.log`), log);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  // A host that never comes up is still this run's to stop.
  try {
    const serviceDir = join(home, ".local-state", "state", "service");
    const service = await wait(
      async () => {
        if (child.exitCode !== null) throw Error(`Host exited: ${log.slice(-2000)}`);
        for (const file of (await readdir(serviceDir).catch(() => [])).filter((name) =>
          name.endsWith("-no-revit.json"),
        )) {
          const row = JSON.parse(await readFile(join(serviceDir, file), "utf8"));
          if (row.pid === child.pid) return row as { token: string; port: number };
        }
      },
      "host service receipt",
      300_000,
    );
    const web = await wait(
      async () => /Browser: (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1],
      "web origin",
      300_000,
    );
    // Cold Vite compilation stays outside the browser's command deadline.
    await fetch(new URL("/pea", web), { signal: AbortSignal.timeout(300_000) }).then((r) =>
      r.text(),
    );
    return { child, token: service.token, port: service.port, web, log: () => log };
  } catch (error) {
    await stopOwned(child).catch(() => undefined);
    throw error;
  }
}
async function stopHost(host: Host) {
  await fetch(`http://127.0.0.1:${host.port}/admin/shutdown`, {
    method: "POST",
    headers: { "x-pe-service-token": host.token },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  await exited(host.child, 20_000).catch(() => stopOwned(host.child));
}

const card = (slug: string, state: string) => `[data-page="${slug}"][data-page-state="${state}"]`;
const publish = (html: string, verb = "fixture-pe-do") =>
  `${verb} ${JSON.stringify({ kind: "page", slug: "field-card", title: "Field card", html })}`;
const frame = 'iframe[title="Page field-card"]';
const composer = 'textarea[aria-label="Message"]';

const settledRecords = '[data-page]:not([data-page-state="publishing"])';
const replies = () =>
  p.read<number>(`document.body.innerText.split("PEA_FIXTURE_PAGE").length - 1`);
/** Type and Send as a person does; the turn is over when its publication's record settles. */
async function send(p: Page, text: string, settled?: () => Promise<boolean>) {
  const before = await p.count(settledRecords);
  await p.clickAt(composer);
  const typed = await p.gestures.type(composer, text);
  assert.equal(typed.outcome, "done", `the composer takes the message: ${JSON.stringify(typed)}`);
  await p.click(/^send$/i);
  // Capture runs a real headless Edge; a loaded machine takes tens of seconds.
  await p.until(
    settled ?? (async () => (await p.count(settledRecords)) > before),
    "the publication's record settles",
    180_000,
  );
}

async function openFromCard(p: Page, host: Host, label: string) {
  await p.click(/^Open Page Field card$/);
  await p.until(
    () => p.count(frame).then((n) => n === 1),
    `${label}: the Page frame is visible`,
    30_000,
  );
  // The frame's own report reaches the host log: the person's surface opened it and it loaded.
  await p.until(
    async () =>
      /Pea \{"event":"page","page":"page:@pages\/field-card","surface":"web","stage":"loaded"/.test(
        host.log(),
      ),
    `${label}: the host logs the frame loading`,
    30_000,
  );
}

// Each owned piece is released in `finally`, whichever step failed.
let host: Host | undefined;
let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
let p!: Page;
const resize = (width: number) =>
  p.send("Emulation.setDeviceMetricsOverride", {
    width,
    height: 900,
    mobile: false,
    deviceScaleFactor: 1,
  });
// The chat folds to a rail at phone width; the shot is of the records, so bring them into view.
const reveal = async () => {
  const rail = 'button[aria-label="Expand Chat"]';
  // A resize relays the panes a frame or two later (a resize observer, not CSS alone).
  await new Promise((r) => setTimeout(r, 1_500));
  if (await p.count(rail)) {
    await p.clickAt(rail);
    // ponytail: phone width may refuse to unfold the chat beside Threads; the shot says so, not the run.
    await p
      .until(async () => (await p.count(rail)) === 0, "the chat unfolds", 10_000)
      .catch(() => console.log(`NOTE chat stayed folded at ${steps.length + 1}`));
  }
  await p.read<boolean>(
    `([...document.querySelectorAll('[data-page]')].at(-1)?.scrollIntoView({ block: "end" }), true)`,
  );
};
const steps: string[] = [];
const step = async (name: string) => {
  steps.push(name);
  await p.dump(dir, `${steps.length}-${name}`);
};
try {
  host = await startHost(1);
  browser = await openBrowser({ mode: "headless", home: join(dir, "browser-home") });
  const owned = await browser.page();
  const target = owned.targetId;
  await owned.release();
  p = await connect(Number(new URL(browser.info.endpoint).port), target);
  await resize(1366);
  await p.open(new URL("/pea", host.web).href);
  await p.until(
    async () =>
      (await p.count('textarea[aria-label="Message"]')) > 0 || (await p.has(/^Expand chat$/i)),
    "the Pea controls",
    60_000,
  );
  if (!(await p.count('textarea[aria-label="Message"]'))) await p.click(/^Expand chat$/i);

  // 1. Publish with no link in the reply; the card is the only way in.
  await send(
    p,
    publish("<!doctype html><title>Field card</title><h1>Field card, first version</h1>"),
  );
  await p.waitText("PEA_FIXTURE_PAGE");
  await p.until(
    () => p.count(card("field-card", "published")).then((n) => n === 1),
    "the published card",
  );
  assert.equal(
    await p.count('[data-chat-transcript] a[href*="/pages/"]'),
    0,
    "the reply has no Page link",
  );
  await p.until(
    () =>
      p.read<boolean>(
        `[...document.querySelectorAll('${card("field-card", "published")} img')].every((i) => i.complete && i.naturalWidth > 0)`,
      ),
    "the card's capture loads",
  );
  const thread = new URL(await p.url()).searchParams.get("thread");
  assert(thread, "the first Send made a conversation");
  await reveal();
  await step("published-wide");
  await resize(390);
  await reveal();
  await step("published-narrow");
  await resize(1366);
  await openFromCard(p, host, "first run");
  await step("opened");

  // 2. Restart the host; reload the conversation on the new run and open again.
  const before = host.web;
  await stopHost(host);
  host = await startHost(2);
  await p.open(new URL(`/pea?thread=${thread}`, host.web).href);
  await p.until(
    () => p.count(card("field-card", "published")).then((n) => n === 1),
    "the card after restart",
    60_000,
  );
  await openFromCard(p, host, "after restart");
  await step("restart-opened");
  await writeFile(join(dir, "origins.json"), JSON.stringify({ before, after: host.web }));

  // 3. Republish the same Page in a later call: that call gets its own card.
  await p.open(new URL(`/pea?thread=${thread}`, host.web).href);
  await p.until(
    () => p.count(card("field-card", "published")).then((n) => n === 1),
    "the reloaded transcript",
    60_000,
  );
  await send(
    p,
    publish("<!doctype html><title>Field card</title><h1>Field card, second version</h1>"),
  );
  await p.until(
    async () => (await p.count(card("field-card", "published"))) === 2,
    "each publication its own card",
  );
  await reveal();
  await step("republished");

  // 4. Refused publishes: the HTML check, then the preview render, each on its own call.
  await send(p, publish("<!doctype html><script>const = ;</script>"));
  await p.until(
    async () =>
      (await p.textOf(card("field-card", "refused"))).includes(
        "its name or HTML was refused. Nothing was changed.",
      ),
    "the check refusal",
  );
  await send(p, publish("<!doctype html><p>x</p><script>throw new Error('boom')</script>"));
  await p.until(
    async () => (await p.text()).includes("its preview did not render. Nothing was changed."),
    "the capture refusal",
  );
  await p.until(
    async () =>
      (await p.count(card("field-card", "published"))) === 2 &&
      (await p.count(card("field-card", "refused"))) === 2,
    "each call keeps its own card",
  );
  await reveal();
  await step("failed-wide");
  await resize(390);
  await reveal();
  await step("failed-narrow");
  await resize(1366);

  // 5. A Codex that does not name its calls: the Page publishes, and its call shows no card.
  const publications = () => host!.log().split('"stage":"published"').length - 1;
  const before5 = {
    cards: await p.count("[data-page]"),
    replies: await replies(),
    published: publications(),
  };
  await send(
    p,
    publish(
      "<!doctype html><title>Field card</title><h1>Field card, third version</h1>",
      "fixture-pe-do-unnamed",
    ),
    async () => (await replies()) > before5.replies,
  );
  assert.equal(await p.count("[data-page]"), before5.cards, "an unnamed call shows no card");
  assert.equal(publications(), before5.published + 1, "the unnamed call still published");
  await step("unnamed");

  const lines = [host.log(), await readFile(join(dir, "host-1.log"), "utf8")]
    .join("\n")
    .split(/\r?\n/)
    .filter((line) => line.includes('Pea {"event":"page"'));
  await writeFile(join(dir, "page-log-lines.txt"), lines.join("\n"));
  assert(
    lines.some((line) => line.includes('"stage":"published"')),
    "the host logged the publication",
  );
  console.log(`PASS ${dir}`);
} catch (error) {
  await p?.dump(dir, "failure").catch(() => undefined);
  console.error(`FAIL ${dir}`, error);
  process.exitCode = 1;
} finally {
  await p?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  if (host) await stopHost(host).catch(() => undefined);
  // The home holds the engine's stored transcript: keep it with the evidence, then free the temp.
  await cp(home, join(dir, "home"), { recursive: true }).catch(() => undefined);
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
}
