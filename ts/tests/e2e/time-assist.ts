// A provider-assisted time draft as the person makes it: the built Pe plugin and web on a built p3
// (`T3CODE_PE_DIR`), real SQLite, headless Chromium with trusted CDP input, and a disposable HTTPS
// Messages receiver standing in for the separate gateway. Linux only. The verified destination
// lives at p3's fixed machine-policy folder, so the launcher runs in an unprivileged user and mount
// namespace whose /etc is a disposable copy: the machine's real policy is never read or written.
// Invented Tray traces, context and answers only; no provider, gateway, Revit or Tray.
//   From ts, after `pnpm --filter @pe/host build:plugin` and a web build naming the `-no-revit` host:
//   T3CODE_PE_DIR=<built p3 with the private seam> node --import jiti/register tests/e2e/time-assist.ts
// ASSIST_EXPECT=absent runs against a p3 without the seam (the tracked pin): valid policy files are
// present, yet no option appears and the local draft still drafts and accepts. TIME_OUT keeps
// screenshots, the receiver's requests and the verdict.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { hash, randomUUID, X509Certificate } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import { once } from "node:events";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { checkoutBrowserOrigin, exited, wait } from "./owned-runtime.ts";

const log = (...parts: unknown[]) => console.log(...parts);
const until = <T>(what: string, check: () => Promise<T | undefined | false>, ms = 60_000) =>
  wait(async () => (await check()) || undefined, what, ms) as Promise<T>;
assert.equal(process.platform, "linux", "the namespace drive is Linux only");
const p3 = process.env.T3CODE_PE_DIR;
assert(p3, "Set T3CODE_PE_DIR to a built p3 checkout");
const absent = process.env.ASSIST_EXPECT === "absent";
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
const OUT = resolve(process.env.TIME_OUT ?? "../../../.artifacts/time-assist");
mkdirSync(OUT, { recursive: true });
const root = mkdtempSync(resolve("../../../.artifacts/time-assist-"));
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
log("drive", root, "revision", revision, "p3", p3, absent ? "(no private seam expected)" : "");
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
const { timeDayStateSchema } = await import("@pe/host-contracts/agent");

const cfg = resolveDesktopHostConfig();
const dbFile = desktopPeDbPath(cfg);
assert(dbFile.startsWith(root + sep));
process.env.PE_TOOLS_HOST_SERVICE_NAME = cfg.serviceName;
// No Aperture gateway: no ordinary provider route exists, and nothing can be proposed.
const settings = readTier("user", "aperture", null).path;
assert(settings !== null && settings.startsWith(root + sep));
mkdirSync(dirname(settings), { recursive: true });
writeFileSync(settings, JSON.stringify({ gateway: false }));

const title = "private-title-" + randomUUID();
const tickedMarker = "ticked-context-" + randomUUID();
const untickedMarker = "unticked-context-" + randomUUID();
const answerMarker = "processor-answer-" + randomUUID();
const thoughtMarker = "processor-thought-" + randomUUID();
const zone = "UTC";
const day = "2026-07-06";
const at = (minutes: number) => Date.parse(day + "T09:00:00Z") + minutes * 60_000;
let tickedId = "";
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
    // Staging is proven in the Host harness; the store's own writer lays two items down here.
    tickedId = randomUUID();
    db.transaction("drive.context", (tx) =>
      appendContext(tx, [
        {
          id: tickedId,
          day,
          source: "calendar",
          label: "Coordination call",
          excerpt: tickedMarker,
          stagedAt: Date.now(),
          from: { thread: "drive-thread", turn: "drive-turn" },
        },
        {
          id: randomUUID(),
          day,
          source: "mail",
          label: "Unrelated thread",
          excerpt: untickedMarker,
          stagedAt: Date.now(),
          from: { thread: "drive-thread", turn: "drive-turn" },
        },
      ]),
    );
  } finally {
    db.close();
  }
}

// The disposable gateway: a loopback HTTPS receiver with a fresh self-signed certificate.
const tls = mkdtempSync("/tmp/time-assist-tls-");
const certFile = join(tls, "cert.pem");
const keyFile = join(tls, "key.pem");
writeFileSync(join(tls, "openssl.cnf"), "[req]\ndistinguished_name=dn\n[dn]\n");
execFileSync(
  "openssl",
  [
    ...["req", "-config", join(tls, "openssl.cnf"), "-new", "-x509", "-newkey", "rsa:2048"],
    ...["-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"],
    ...["-keyout", keyFile, "-out", certFile],
  ],
  { stdio: "ignore" },
);
const model = "claude-s4-proof";
type Mode = "answer" | "unsent-note" | "billing" | "hold";
let mode: Mode = "answer";
type Seen = { body: string; closed: boolean };
const seen: Seen[] = [];
let release: (() => void) | undefined;
const held = () => new Promise<void>((r) => (release = r));
const inputOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf("INPUT:\n") + 7));
/** The stand-in processor fills fields by entry ref; it never names time. */
function answerFor(prompt: string, kind: Mode) {
  const input = inputOf(prompt);
  const ref = (app: string) =>
    (input.entries as { entry: string; app: string }[]).find((e) => e.app === app)!.entry;
  const entries = [
    {
      entry: ref("Revit"),
      activity: "m-design",
      line: "4410",
      category: null,
      detail: "Duct layout " + answerMarker,
      unbilledReason: null,
      notes: input.notes.map((n: { id: string }) => n.id),
    },
    {
      entry: ref("Mail"),
      activity: "coordination",
      line: null,
      category: "internal-meetings",
      detail: "Coordination mail",
      unbilledReason: kind === "billing" ? "contract" : null,
      notes: kind === "unsent-note" ? [randomUUID()] : [],
    },
  ];
  return {
    type: "message",
    role: "assistant",
    model,
    stop_reason: "end_turn",
    content: [
      { type: "thinking", thinking: thoughtMarker, signature: "s" },
      { type: "text", text: JSON.stringify({ entries }) },
    ],
  };
}
const receiver = createServer(
  { key: readFileSync(keyFile), cert: readFileSync(certFile) },
  async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const record: Seen = { body: Buffer.concat(chunks).toString("utf8"), closed: false };
    seen.push(record);
    res.on("close", () => (record.closed = !res.writableFinished));
    if (req.method !== "POST" || req.url !== "/v1/messages") return res.writeHead(404).end();
    const payload = JSON.parse(record.body);
    const kind = mode;
    if (kind === "hold") await held();
    if (res.destroyed) return;
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify(answerFor(payload.messages[0].content, kind === "hold" ? "answer" : kind)),
      );
  },
).listen(0, "127.0.0.1");
await once(receiver, "listening");
const endpointOrigin = `https://127.0.0.1:${(receiver.address() as { port: number }).port}`;

// A disposable /etc for the launcher's namespace: every real entry by symlink through a private
// bind of the original, plus a real `t3code` folder this drive controls.
const etc = mkdtempSync("/tmp/time-assist-etc-");
const original = mkdtempSync("/tmp/time-assist-etc-original-");
chmodSync(etc, 0o755);
for (const name of readdirSync("/etc")) symlinkSync(join(original, name), join(etc, name));
const policy = join(etc, "t3code");
mkdirSync(policy);
chmodSync(policy, 0o755);
const bindingFile = join(policy, "private-generation.json");
const receiptFile = join(policy, "private-generation.verification.json");
const binding = JSON.stringify({
  endpointOrigin,
  ordinaryOrigins: ["https://127.0.0.1:1"],
  model,
  certificateSha256: hash("sha256", new X509Certificate(readFileSync(certFile)).raw),
  deploymentSha256: hash("sha256", randomUUID()),
});
function provision() {
  writeFileSync(bindingFile, binding, { mode: 0o644 });
  writeFileSync(
    receiptFile,
    JSON.stringify({
      scope: "aperture-zero-retention-no-content-forwarding-v1",
      bindingSha256: hash("sha256", binding),
      evidenceSha256: hash("sha256", randomUUID()),
      verifiedAtMs: Date.now() - 1000,
      expiresAtMs: Date.now() + 600_000,
    }),
    { mode: 0o644 },
  );
}
const withdraw = () => [bindingFile, receiptFile].forEach((f) => unlinkSync(f));
if (absent) provision();

const launch = spawn(
  "unshare",
  [
    ...["--user", "--map-root-user", "--mount", "sh", "-ec"],
    'mount --make-rprivate / && mount --bind /etc "$S4_ORIGINAL" && mount --bind "$S4_ETC" /etc && exec "$0" "$@"',
    process.execPath,
    ...["scripts/run-t3-pe.ts", "--t3-dir", p3, "--base-dir", join(root, "p3")],
    ...["--no-revit", "--no-tray"],
  ],
  {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, S4_ETC: etc, S4_ORIGINAL: original, NODE_EXTRA_CA_CERTS: certFile },
  },
);
let output = "";
for (const stream of [launch.stdout, launch.stderr]) stream.on("data", (c) => (output += c));
const markers = [title, tickedMarker, untickedMarker, answerMarker, thoughtMarker];
let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
const verdict: Record<string, unknown> = { revision, p3, day, zone, absent, endpointOrigin };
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
  log("ready", origin, "receiver", endpointOrigin);
  await adoptTerminalContext();
  const terminal = { "x-pe-context": process.env.PE_CONTEXT! };
  const host = async (path: string, body: unknown) => {
    const res = await fetch(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...terminal },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    for (const marker of markers) assert(!text.includes(marker) || path === "/pe/time/day", path);
    return { status: res.status, code: res.headers.get("x-pe-refusal"), json: JSON.parse(text) };
  };
  const dayState = async () =>
    timeDayStateSchema.parse((await host("/pe/time/day", { day, zone })).json);

  browser = await openBrowser({ mode: "headless", home: join(root, "chromium") });
  const errors: string[] = [];
  const read = <T>(page: BrowserPage, fn: () => T) =>
    page.evaluate(fn as () => never) as Promise<T>;
  const open = async (inZone = zone) => {
    const page = await browser!.page();
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    page.subscribe(({ method, params }) => {
      if (method === "Runtime.exceptionThrown") errors.push(JSON.stringify(params));
    });
    await page.send("Page.navigate", { url: `${origin}/activity?day=${day}&zone=${inZone}` });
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
  const revisionOf = (page: BrowserPage) =>
    read(page, () =>
      Number(document.querySelector("[data-draft-revision]")?.getAttribute("data-draft-revision")),
    );
  const panel = (page: BrowserPage) =>
    read(
      page,
      () => document.querySelector("[data-time-assist]")?.getAttribute("data-time-assist") ?? null,
    );
  const assistRefusal = (page: BrowserPage) =>
    read(
      page,
      () =>
        document
          .querySelector("[data-time-assist] [data-time-refusal]")
          ?.getAttribute("data-time-refusal") ?? null,
    );
  const drafting = (page: BrowserPage) =>
    read(
      page,
      () =>
        document
          .querySelector('[aria-label="Draft with the private processor"]')
          ?.getAttribute("aria-disabled") ?? null,
    );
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
  const act = (page: BrowserPage) => {
    const g = gestures(page as never);
    return {
      front: () => page.send("Page.bringToFront"),
      press: async (target: Parameters<typeof g.click>[0]) => {
        const result = await g.click(target);
        assert.equal(
          result.outcome,
          "done",
          `press ${JSON.stringify(target)}: ${JSON.stringify(result)}`,
        );
      },
      fill: async (selector: string, value: string) => {
        const done = (result: { outcome: string }, what: string) =>
          assert.equal(result.outcome, "done", `${what} ${selector}: ${JSON.stringify(result)}`);
        done(await g.press("Ctrl+a", { target: selector }), "select");
        done(await g.press("Backspace"), "clear");
        if (value) done(await g.type(selector, value), "type");
      },
    };
  };
  /** A Host call as this page makes it: the person's own local browser. */
  const asPage = (page: BrowserPage, path: string, body: unknown, method = "POST") =>
    page.evaluate(
      async (args: { path: string; body: string; service: string; method: string }) => {
        const res = await fetch(args.path, {
          method: args.method,
          headers: { "content-type": "application/json", "x-pe-runtime-service": args.service },
          body: args.body,
        });
        return {
          status: res.status,
          code: res.headers.get("x-pe-refusal"),
          text: await res.text(),
        };
      },
      { path, body: JSON.stringify(body), service: cfg.serviceName, method },
    ) as Promise<{ status: number; code: string | null; text: string }>;
  // p3 answered null for under a second after fresh records were written (S4.md); the drive waits
  // for the Host's own check to report the new state instead of guessing a delay.
  const offered = async (page: BrowserPage) => {
    const { status, text } = await asPage(page, "/pe/time/assist/check", {});
    assert.equal(status, 200);
    return (JSON.parse(text).destination?.approvalId as string | undefined) ?? null;
  };
  const field = (key: string, name: string) => `[data-time-entry="${key}"] [aria-label^="${name}"]`;

  // The local draft first, exactly as without any processor.
  const page = await open();
  const one = act(page);
  await one.press({ role: "button", name: "Draft from recorded activity" });
  await until("local revision 1", async () => (await revisionOf(page)) === 1);
  assert.equal(await panel(page), null, "no processor option before a destination exists");
  const checkByTerminal = await host("/pe/time/assist/check", {});
  assert.deepEqual([checkByTerminal.status, checkByTerminal.code], [403, "time.browser-only"]);

  if (absent) {
    // Valid records are in place, but this runtime offers no seam: nothing to approve, and the
    // local draft still accepts.
    const local = (await dayState()).draft!;
    const byTerminal = await host("/pe/time/assist", {
      day,
      zone,
      replace: local.digest,
      approved: {
        approvalId: "0".repeat(64),
        provider: "aperture-claude",
        model,
        endpointOrigin,
        expiresAtMs: Date.now(),
      },
    });
    assert.deepEqual([byTerminal.status, byTerminal.code], [403, "time.browser-only"]);
    await page.send("Page.reload");
    await until("reloaded", () =>
      read(page, () => (document.querySelector("[data-draft-revision]") ? true : null)),
    );
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await panel(page), null, "no option without the seam");
    for (const key of local.entries.map((e) => e.key)) {
      await page.evaluate(
        (s: string) => {
          (document.querySelector(s) as HTMLElement).focus();
          return null;
        },
        field(key, "Activity"),
      );
      await gestures(page as never).press("g");
      await page.evaluate(
        (s: string) => {
          (document.querySelector(s) as HTMLElement).focus();
          return null;
        },
        field(key, "Category"),
      );
      await gestures(page as never).press("a");
    }
    await one.press({ role: "button", name: "Save edits" });
    await until("local revision 2", async () => (await revisionOf(page)) === 2);
    await one.press({ role: "button", name: /^Accept / });
    await until("accepted", async () => (await dayState()).acceptance?.revision === 2);
    await shot(page, "absent-accepted.png");
    verdict.absent = { option: "none", acceptance: (await dayState()).acceptance?.entries };
    assert.equal(seen.length, 0, "no request reached the receiver");
  } else {
    // The person selects one context item for this revision and saves it.
    await one.press(`[data-time-context-item="${tickedId}"] input[type=checkbox]`);
    await one.press({ role: "button", name: "Save edits" });
    await until("revision 2 with selection", async () => (await revisionOf(page)) === 2);
    assert.deepEqual((await dayState()).draft!.contextIds, [tickedId]);

    // A verified destination appears: the panel names provider, model and origin.
    provision();
    const verified = await until("destination verified", () => offered(page));
    await page.send("Page.reload");
    const first = await until("processor offered", () => panel(page));
    assert.equal(first, verified);
    verdict.firstDestination = JSON.parse(
      (await asPage(page, "/pe/time/assist/check", {})).text,
    ).destination;
    const text = await read(
      page,
      () => (document.querySelector("[data-time-assist]") as HTMLElement).innerText,
    );
    assert.match(text, new RegExp(model));
    assert.match(text, new RegExp(endpointOrigin.replaceAll(".", "\\.")));
    assert.equal(await drafting(page), "true", "no send before the person approves");
    await shot(page, "1-offered.png", "[data-time-assist]");
    const assistByTerminal = await host("/pe/time/assist", {
      day,
      zone,
      replace: (await dayState()).draft!.digest,
      approved: {
        approvalId: first,
        provider: "aperture-claude",
        model,
        endpointOrigin,
        expiresAtMs: 0,
      },
    });
    assert.deepEqual([assistByTerminal.status, assistByTerminal.code], [403, "time.browser-only"]);
    assert.equal(seen.length, 0);

    // One approved send.
    const local = (await dayState()).draft!;
    await one.press("[data-time-assist-approve]");
    assert.equal(await drafting(page), null);
    await one.press({ role: "button", name: "Draft with the private processor" });
    await until("assisted revision 3", async () => (await revisionOf(page)) === 3);
    assert.equal(seen.length, 1);
    const payload = JSON.parse(seen[0].body);
    assert.deepEqual(Object.keys(payload).sort(), [
      "max_tokens",
      "messages",
      "model",
      "output_config",
    ]);
    assert.equal(payload.model, model);
    assert.equal(payload.messages.length, 1);
    const prompt: string = payload.messages[0].content;
    assert(prompt.includes(tickedMarker), "the selected context was sent");
    for (const absentText of [
      untickedMarker,
      title,
      "drive-thread",
      "drive-turn",
      "attention:",
      ...local.entries.map((e) => e.key),
    ])
      assert(!prompt.includes(absentText), `prompt carries ${absentText.slice(0, 16)}`);
    const sent = inputOf(prompt);
    assert.deepEqual(
      sent.entries,
      local.entries.map((e, i) => ({
        entry: `entry-${i + 1}`,
        app: e.measured!.app,
        measuredMs: e.measured!.ms,
      })),
    );
    assert.deepEqual(
      sent.notes.map((c: { id: string }) => c.id),
      [tickedId],
    );
    assert.equal(
      await read(
        page,
        () => (document.querySelector("[data-time-assist-approve]") as HTMLInputElement).checked,
      ),
      false,
      "approval is for one send",
    );
    const assisted = (await dayState()).draft!;
    assert.equal(assisted.assist?.approvalId, first);
    assert.equal(assisted.assist?.endpointOrigin, endpointOrigin);
    assert.deepEqual(assisted.assist?.contextIds, [tickedId]);
    assert.equal(assisted.assist?.inputDigest, hash("sha256", prompt));
    // Fields filled; keys, hours and recorded time exactly the Host's.
    assert.deepEqual(
      assisted.entries.map((e) => [e.key, e.hours, e.measured]),
      local.entries.map((e) => [e.key, e.hours, e.measured]),
    );
    assert.deepEqual(
      assisted.entries.map((e) => [e.hours, e.activity, e.line, e.category, e.measured?.app]),
      [
        [0.91, "m-design", "4410", null, "Revit"],
        [0.19, "coordination", null, "internal-meetings", "Mail"],
      ],
    );
    assert.deepEqual(
      assisted.entries.map((e) => e.notes),
      [[tickedId], []],
    );
    assert.deepEqual(assisted.assist?.filled, local.entries.map((e) => e.key));
    assert.deepEqual(assisted.contextIds, [tickedId]);
    verdict.assisted = {
      revision: assisted.revision,
      assist: assisted.assist,
      entries: assisted.entries,
      requestBytes: seen[0].body.length,
    };
    await shot(page, "2-assisted.png", "[data-time-assist-provenance]");

    // The person still edits and accepts.
    const [revitEntry, mailEntry] = assisted.entries;
    await one.fill(field(mailEntry.key, "Detail"), "Coordination with structure");
    await one.press({ role: "button", name: "Save edits" });
    await until("revision 4", async () => (await revisionOf(page)) === 4);
    await one.press({ role: "button", name: /^Accept 2 entries/ });
    await until("accepted", async () => (await dayState()).acceptance?.revision === 4);
    const acceptance = (await dayState()).acceptance!;
    assert.deepEqual(acceptance.corrections, { added: 0, removed: 0, changed: 1 });
    assert.equal(acceptance.entries[0]!.args.detail, revitEntry.detail);
    verdict.acceptance = {
      revision: acceptance.revision,
      entries: acceptance.entries,
      corrections: acceptance.corrections,
    };
    assert.equal(seen.length, 1, "accepting sent nothing");
    await shot(page, "3-accepted.png");

    // A changed verification needs a fresh approval: nothing leaves.
    await one.press("[data-time-assist-approve]");
    provision();
    await until("new verification", async () => {
      const id = await offered(page);
      return id !== null && id !== first;
    });
    await one.press({ role: "button", name: "Draft with the private processor" });
    assert.equal(
      await until("changed binding refused", () => assistRefusal(page)),
      "time.assist-changed",
    );
    assert.equal(seen.length, 1);
    const stale = await asPage(page, "/pe/time/assist", {
      day,
      zone,
      replace: (await dayState()).draft!.digest,
      approved: verdict.firstDestination,
    });
    log("refusal as the page receives it", stale.status, stale.code, stale.text);
    assert.equal(stale.code, "time.assist-changed");
    const second = await until("fresh destination", async () => {
      const id = await panel(page);
      return id !== first && id;
    });
    await shot(page, "4-changed.png", "[data-time-assist]");

    // An answer citing a note that was never sent is refused whole; the draft stays.
    mode = "unsent-note";
    await one.press("[data-time-assist-approve]");
    await one.press({ role: "button", name: "Draft with the private processor" });
    assert.equal(
      await until("unsent note refused", () => assistRefusal(page)),
      "time.assist-invalid",
    );
    assert.equal(seen.length, 2);
    // The person reads the Host's fixed words, never the processor's.
    assert.equal(
      await read(page, () =>
        document.querySelector("[data-time-assist] [data-time-refusal]")?.textContent?.trim(),
      ),
      "The processor's answer did not fit the draft rules. Nothing was drafted.",
    );
    // So is one that breaks a billing rule The Current enforces (no unbilled reason on a category).
    mode = "billing";
    await one.press("[data-time-assist-approve]");
    await one.press({ role: "button", name: "Draft with the private processor" });
    await until("billing answer sent", async () => seen.length === 3);
    assert.equal(
      await until(
        "billing answer refused",
        async () => (await assistRefusal(page)) === "time.assist-invalid" && "ok",
      ),
      "ok",
    );
    assert.equal((await dayState()).draft!.revision, 4);
    await shot(page, "5-invalid.png", "[data-time-assist]");

    // Cancel closes the one request; nothing is stored.
    mode = "hold";
    await one.press("[data-time-assist-approve]");
    await one.press({ role: "button", name: "Draft with the private processor" });
    await until("held request", async () => seen.length === 4);
    // While the processor works, the person tries to edit: every editing control refuses, and
    // Cancel stays live.
    const g = gestures(page as never);
    const mailDetail = field(mailEntry.key, "Detail");
    const typed = await g.type(mailDetail, " typed while waiting");
    assert.notEqual(typed.outcome, "done", `typing while waiting: ${JSON.stringify(typed)}`);
    // Add and Rebuild are otherwise open here, so their refusal is the lock itself.
    for (const name of ["Add an entry", "Rebuild from activity"]) {
      const pressed = await g.click({ role: "button", name });
      assert.equal(pressed.outcome, "blocked", `${name} while waiting: ${JSON.stringify(pressed)}`);
    }
    // Every mutating button names the wait as its reason.
    const reasons = await read(page, () =>
      ["Add an entry", "Save edits", "Discard edits", "Rebuild from activity", "Accept "].map(
        (label) => {
          const button = document.querySelector(`[aria-label^="${label}"]`);
          const hint = button && document.getElementById(button.getAttribute("interestfor") ?? "");
          return [label, button?.getAttribute("aria-disabled"), hint?.textContent];
        },
      ),
    );
    for (const [label, disabled, reason] of reasons) {
      assert.equal(disabled, "true", `${label} disabled while waiting`);
      assert.equal(reason, "Wait for the private processor, or cancel it", `${label} reason`);
    }
    const tick = await g.click(`[data-time-context-item="${tickedId}"] input[type=checkbox]`);
    assert.equal(tick.outcome, "blocked", `note while waiting: ${JSON.stringify(tick)}`);
    const lockedWhileWaiting = (await page.evaluate(
      (selector: string) => ({
        rows: document.querySelectorAll("[data-time-locked]").length,
        detail: (document.querySelector(selector) as HTMLInputElement).value,
      }),
      mailDetail,
    )) as { rows: number; detail: string };
    assert.equal(lockedWhileWaiting.rows, 2);
    assert.equal(lockedWhileWaiting.detail, "Coordination with structure");
    await shot(page, "6a-waiting.png", "[data-time-entries]");
    verdict.whileWaiting = { typed, lockedRows: lockedWhileWaiting.rows };
    await one.press({ role: "button", name: "Cancel" });
    assert.equal(await until("cancelled", () => assistRefusal(page)), "time.assist-cancelled");
    await until("receiver saw the close", async () => seen[3].closed);
    release?.();
    assert.equal((await dayState()).draft!.revision, 4);
    // The editor takes edits again, and nothing typed earlier was lost or stored.
    await until("editor unlocked", () =>
      read(page, () => (document.querySelector("[data-time-locked]") ? null : true)),
    );
    assert.equal((await dayState()).draft!.entries[1]!.detail, "Coordination with structure");
    await shot(page, "6-cancelled.png", "[data-time-assist]");

    // A save that lands while the processor works wins; the late answer is discarded. The save is
    // the person's own browser request on the real route. A second headless tab could not take
    // keyboard focus here (gesture blocked: focus, hit body), so the drive does not type into one.
    await one.press("[data-time-assist-approve]");
    await one.press({ role: "button", name: "Draft with the private processor" });
    await until("second held request", async () => seen.length === 5);
    const before = (await dayState()).draft!;
    const meanwhile = await asPage(
      page,
      "/pe/time/draft",
      {
        day,
        zone,
        baseDigest: before.digest,
        entries: before.entries.map(({ measured: _measured, ...entry }, i) =>
          i === 0 ? { ...entry, detail: "Saved meanwhile" } : entry,
        ),
        contextIds: before.contextIds,
      },
      "PUT",
    );
    assert.equal(meanwhile.status, 200, meanwhile.text);
    release?.();
    assert.equal(
      await until("late answer refused", () => assistRefusal(page)),
      "time.draft-changed",
    );
    const kept = (await dayState()).draft!;
    assert.equal(kept.revision, 5);
    assert.equal(kept.entries[0].detail, "Saved meanwhile");
    // Recovery: the stale view offers a reload and holds Draft until the person takes it.
    const reloadOffer = await until("reload offered", () =>
      read(page, () => (document.querySelector("[data-time-outdated]") ? true : null)),
    );
    assert(reloadOffer);
    assert.equal(await drafting(page), "true", "no fill against a stale revision");
    await shot(page, "6b-stale.png", "[data-time-outdated]");
    await one.press({ role: "button", name: "Load the current draft" });
    await until("current revision loaded", async () => (await revisionOf(page)) === 5);
    assert.equal(
      await read(
        page,
        () =>
          (document.querySelector('[data-time-entry] [aria-label^="Detail"]') as HTMLInputElement)
            .value,
      ),
      "Saved meanwhile",
    );
    assert(await read(page, () => !document.querySelector("[data-time-outdated]")));
    await one.press("[data-time-assist-approve]");
    assert.equal(await drafting(page), null, "Draft is available again on the current revision");
    await one.press("[data-time-assist-approve]");

    // A draft built in another zone is never a basis here: the panel holds, and the Host refuses.
    const elsewhere = await open("America/New_York");
    await until("offered elsewhere", () => panel(elsewhere));
    assert.equal(await drafting(elsewhere), "true", "held while the draft is another zone's");
    const away = await asPage(elsewhere, "/pe/time/assist", {
      day,
      zone: "America/New_York",
      replace: kept.digest,
      approved: JSON.parse((await asPage(elsewhere, "/pe/time/assist/check", {})).text).destination,
    });
    assert.deepEqual([away.status, away.code], [409, "time.window-changed"]);
    assert.equal(seen.length, 5);
    await shot(elsewhere, "7-elsewhere.png", "[data-time-assist]");
    await elsewhere.close();

    // Withdrawn records: an open approval refuses and the option disappears on reload.
    await page.send("Page.reload");
    await until("reloaded with option", async () => (await panel(page)) === second && "ok");
    await one.press("[data-time-assist-approve]");
    withdraw();
    await until("withdrawal seen", async () => (await offered(page)) === null && "ok");
    await one.press({ role: "button", name: "Draft with the private processor" });
    assert.equal(
      await until("withdrawn refused", () =>
        read(
          page,
          () =>
            document
              .querySelector(
                "[data-time-assist] [data-time-refusal], [data-time-assist-gone] [data-time-refusal]",
              )
              ?.getAttribute("data-time-refusal") ?? null,
        ),
      ),
      "time.assist-unavailable",
    );
    await page.send("Page.reload");
    await until("reloaded", () =>
      read(page, () => (document.querySelector("[data-draft-revision]") ? true : null)),
    );
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await panel(page), null, "no option after withdrawal");
    assert(await read(page, () => !!document.querySelector("[data-time-assist-provenance]")));
    await shot(page, "8-withdrawn.png");
    assert.equal(seen.length, 5, "five sends, each one approved click");
    verdict.sends = seen.length;
    writeFileSync(
      join(OUT, "receiver.json"),
      JSON.stringify(
        seen.map((s) => ({ bytes: s.body.length, closedEarly: s.closed })),
        null,
        2,
      ),
    );
  }
  assert.deepEqual(errors, [], "page exceptions");
} finally {
  await browser?.close().catch(() => {});
  launch.kill("SIGTERM");
  await exited(launch, 20_000);
  receiver.close();
  for (const marker of markers) assert(!output.includes(marker), "marker in Host output");
  log("host stopped", launch.exitCode, launch.signalCode);
  rmSync(etc, { recursive: true });
  rmSync(original, { recursive: true });
  rmSync(tls, { recursive: true });
}

// Every pe.db table: each marker only in its private home.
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
  `2@${timeNamespaces.context}`,
  `3@${timeNamespaces.draft}`,
  `3@${timeNamespaces.accept}`,
];
assert.deepEqual(
  [...hits].filter((h) => !allowed.includes(h)),
  [],
  "markers outside private storage",
);
// Every other file under the root, byte for byte, including p3's own databases and logs.
let scanned = 0;
const peDb = new Set([dbFile, dbFile + "-wal", dbFile + "-shm", dbFile + "-journal"]);
for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const path = join(entry.parentPath, entry.name);
  if (peDb.has(path) || path.includes(`${sep}chromium${sep}`)) continue;
  const bytes = readFileSync(path);
  for (const marker of markers) assert(!bytes.includes(marker), `marker in ${path}`);
  scanned++;
}
log("pe.db marker homes", [...hits].sort(), "other files clean", scanned);
writeFileSync(
  join(OUT, absent ? "verdict-absent.json" : "verdict.json"),
  JSON.stringify({ ...verdict, hits: [...hits].sort(), scanned }, null, 2),
);
rmSync(root, { recursive: true });
log("PASS");
