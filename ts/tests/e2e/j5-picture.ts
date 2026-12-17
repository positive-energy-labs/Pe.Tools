// J5 · One picture: open a dated picture, orbit, cut, pick a crossing, hide the obstruction (view
// state only), pin it, restart host and browser, reopen the pin identically, then lose the scene
// bytes and see the gap named. Real host (checkout or `--built` p3), real headless Chromium, trusted
// CDP input; the observation is seeded through the host's own Space ingest (`apps/host/tests/j5-seed.ts`).
//   J5_SCENE=<chadds-rv7.psc1> J5_OUT=<dir> node --import jiti/register tests/e2e/j5-picture.ts [--built]
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gestures, openBrowser, type BrowserPage, type BrowserSession } from "@pe/browser";
import {
  checkoutBrowserOrigin,
  checkoutHostArgs,
  exited,
  stopOwned,
  wait,
} from "./owned-runtime.ts";

const built = process.argv.includes("--built");
const SCENE = process.env.J5_SCENE;
if (!SCENE) throw Error("PRECONDITION: J5_SCENE names the Chadds RV-7 PSC1 (see the J5 recipe)");
const OUT = process.env.J5_OUT ?? join(process.cwd(), "../.artifacts/j5-picture");
mkdirSync(OUT, { recursive: true });
const RV7 = "UniqueId:c2628c11-4138-4b64-a140-8eb1604fb551-006a1b7c";
const log = (line: string) => process.stdout.write(`${line}\n`);

const root = await mkdtemp(join(tmpdir(), "pe-j5-"));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PE_LANE: "dev",
  PE_HOST_RUNTIME_ROOT: join(root, "state"),
  PE_TOOLS_PRODUCT_HOME: join(root, "home"),
  PE_TOOLS_SHARED_ROOT: join(root, "firm"),
  LOCALAPPDATA: join(root, "local"),
  APPDATA: join(root, "appdata"),
  // The seed and the host are one `--no-revit` checkout host: same service name, same pe.db.
  PE_DEV_NO_REVIT: "1",
};
for (const key of [
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_TOOLS_FRONTEND_BASE_URL",
  "PE_SERVICE_LEASE_PATH",
  "PE_TEST_HOME_ROOT",
])
  delete env[key];
for (const dir of ["state", "home", "firm"]) mkdirSync(join(root, dir), { recursive: true });
const hostDir = new URL("../../apps/host/", import.meta.url);

/* ── Seed: one retained observation, through the host's ingest ─────────────────────────────── */
const seed = JSON.parse(
  execFileSync(process.execPath, ["--import", "jiti/register", "tests/j5-seed.ts", SCENE], {
    cwd: fileURLToPath(hostDir),
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim(),
) as { observationId: string; scene: string; basis: unknown; subject: string };
assert.equal(seed.subject, RV7);
log(`seed observation ${seed.observationId} scene ${seed.scene}`);

async function startHost() {
  // `--built`: the built Pe plugin and web on p3 (`T3CODE_PE_DIR`), or else on the checkout's local
  // plugin host (Linux without a p3 build); without it, the checkout host with the Vite frontend.
  const args = built
    ? [
        "scripts/run-t3-pe.ts",
        "--no-revit",
        "--no-tray",
        ...(process.env.T3CODE_PE_DIR ? ["--t3-dir", process.env.T3CODE_PE_DIR] : []),
      ]
    : checkoutHostArgs(false);
  const host = spawn(process.execPath, args, {
    cwd: hostDir,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  const capture = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-16000));
  host.stdout?.on("data", capture);
  host.stderr?.on("data", capture);
  const origin = await wait(
    async () => {
      if (host.exitCode !== null) throw Error(`Host exited during startup:\n${output}`);
      return checkoutBrowserOrigin(output, built);
    },
    "host origin",
    180_000,
  );
  return { host, origin, output: () => output };
}

/** Every WebGL context the page makes, so the drive can read whether unmounted ones were released. */
const GL_PROBE = `(() => {
  const made = [];
  const get = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    const context = get.call(this, type, ...rest);
    if (context && /webgl/.test(type) && !made.includes(context)) made.push(context);
    return context;
  };
  window.__j5gl = () => made.map((c) => ({ lost: c.isContextLost(), attached: c.canvas.isConnected }));
})();`;

async function openPage(origin: string, profile: string) {
  // A Linux box without a GPU draws WebGL through SwiftShader; the picture code is unchanged.
  const browser = await openBrowser({
    mode: "headless",
    home: join(root, profile),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: GL_PROBE });
  const errors: string[] = [];
  page.subscribe(({ method, params }) => {
    if (method === "Runtime.exceptionThrown")
      errors.push(
        JSON.stringify((params as any).exceptionDetails?.exception?.description ?? params),
      );
  });
  return { browser, page, errors, origin };
}

type Crossing = {
  url: string;
  mode: string | null;
  busy: boolean;
  instances: number;
  scene: string | null;
  subject: string;
  path: unknown;
  measurement: unknown;
  omissions: unknown;
  gaps: unknown;
  camera: unknown;
  section: unknown;
  alerts: string[];
  canvas: { x: number; y: number; width: number; height: number } | null;
  gl: { lost: boolean; attached: boolean }[];
  cache: { decodedBytes: number; decodedScenes: number; maxDecodedBytes: number } | null;
};
const SEEN = "[data-j5-seen]";
// The state crosses CDP as one JSON string: its open-ended fields stay `unknown` here.
const read = async (page: BrowserPage) =>
  JSON.parse(
    await page.evaluate((): string => {
      // The frame mounts a route the manifest does not name twice (Pea dock and the sheet under
      // the desk); drive only the copy a person sees: the one whose canvas is hit at its centre.
      const roots = [...document.querySelectorAll("[data-crossing]")];
      // (or, with no picture drawn, the copy itself is hit at its centre)
      const seen = (r: Element) => {
        const c = (r.querySelector("canvas") ?? r).getBoundingClientRect();
        return (
          c.width > 0 &&
          r.contains(document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2))
        );
      };
      const root = roots.find(seen) ?? null;
      for (const r of roots) r.toggleAttribute("data-j5-seen", r === root);
      const attr = (sel: string, name: string) => {
        const value = root?.querySelector(sel)?.getAttribute(name);
        return value == null ? null : JSON.parse(value);
      };
      const canvas = root?.querySelector("canvas")?.getBoundingClientRect();
      const marks = performance.getEntriesByName("scene:decoded") as PerformanceMark[];
      return JSON.stringify({
        url: location.href,
        mode: root?.getAttribute("data-crossing") ?? null,
        busy: root?.getAttribute("aria-busy") === "true",
        scene: root?.getAttribute("data-scene") ?? null,
        instances: roots.length,
        subject:
          (root?.querySelector("[data-crossing-subject]") as HTMLElement | null)?.innerText ?? "",
        path: attr("[data-crossing-path]", "data-crossing-path"),
        measurement: attr("[data-crossing-measurement]", "data-crossing-measurement"),
        omissions: attr("[data-crossing-omissions]", "data-crossing-omissions"),
        gaps: attr("[data-crossing-gaps]", "data-crossing-gaps"),
        camera: attr("[data-crossing-camera]", "data-crossing-camera"),
        section: attr("[data-crossing-section]", "data-crossing-section"),
        alerts: [...(root?.querySelectorAll('[role="alert"]') ?? [])].map(
          (e) => (e as HTMLElement).innerText,
        ),
        canvas: canvas
          ? { x: canvas.x, y: canvas.y, width: canvas.width, height: canvas.height }
          : null,
        gl: (window as any).__j5gl?.() ?? [],
        cache: (marks.at(-1)?.detail as Crossing["cache"]) ?? null,
      } satisfies Crossing);
    }),
  ) as Crossing;
const until = async <T>(what: string, check: () => Promise<T | undefined | false>, ms = 120_000) =>
  wait(async () => (await check()) || undefined, what, ms) as Promise<T>;
const drawn = (page: BrowserPage) =>
  until("a drawn picture", async () => {
    const s = await read(page);
    // A picture is drawn once its canvas exists and the scene settled.
    return !s.busy && s.canvas && s.canvas.width > 0 && s.mode ? s : false;
  });

const mouse = (page: BrowserPage, type: string, x: number, y: number, extra: object = {}) =>
  page.sendRaw("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
async function clickAt(page: BrowserPage, x: number, y: number) {
  await mouse(page, "mouseMoved", x, y, { button: "none" });
  await mouse(page, "mousePressed", x, y, { buttons: 1 });
  await mouse(page, "mouseReleased", x, y);
}
async function drag(page: BrowserPage, from: [number, number], to: [number, number]) {
  await mouse(page, "mouseMoved", ...from, { button: "none" });
  await mouse(page, "mousePressed", ...from, { buttons: 1 });
  for (let i = 1; i <= 12; i++)
    await mouse(
      page,
      "mouseMoved",
      from[0] + ((to[0] - from[0]) * i) / 12,
      from[1] + ((to[1] - from[1]) * i) / 12,
      { buttons: 1 },
    );
  await mouse(page, "mouseReleased", ...to);
}
async function press(
  page: BrowserPage,
  target: Parameters<ReturnType<typeof gestures>["click"]>[0],
) {
  const result = await gestures(page as never).click(target);
  assert.equal(
    result.outcome,
    "done",
    `press ${JSON.stringify(target)}: ${JSON.stringify(result)}`,
  );
}
const shot = async (page: BrowserPage, name: string) => {
  const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  writeFileSync(join(OUT, name), Buffer.from(data, "base64"));
  log(`screenshot ${join(OUT, name)}`);
};
/** Spiral out from a canvas point until a pick lands on an element `accept` takes. */
async function pickWhere(
  page: BrowserPage,
  start: [number, number],
  accept: (subject: string, s: Crossing) => boolean,
) {
  for (let ring = 0; ring < 14; ring++)
    for (let k = 0; k < Math.max(1, ring * 8); k++) {
      const angle = (k / Math.max(1, ring * 8)) * Math.PI * 2;
      const x = start[0] + Math.cos(angle) * ring * 9;
      const y = start[1] + Math.sin(angle) * ring * 9;
      const before = JSON.stringify((await read(page)).path);
      await clickAt(page, x, y);
      await new Promise((r) => setTimeout(r, 60));
      const s = await read(page);
      if (accept(s.subject, s)) return { s, at: [x, y] as [number, number] };
      if (JSON.stringify(s.path) !== before || s.subject !== "pick a point on the subject")
        await press(page, { role: "button", name: "Clear picks", within: SEEN });
    }
  throw Error("No pick landed on the wanted element");
}

let host: ChildProcess | undefined;
let browser: BrowserSession | undefined;
let current: { page: BrowserPage; errors: string[] } | undefined;
const verdict: Record<string, unknown> = { built, seed };
try {
  /* ── 1. Open, orbit, cut, pick, hide, pin ───────────────────────────────────────────────── */
  let started = await startHost();
  host = started.host;
  let opened = await openPage(started.origin, "browser-1");
  browser = opened.browser;
  let page = opened.page;
  current = opened;
  const selection = {
    basis: seed.basis,
    observationId: seed.observationId,
    point: null,
    intent: "live",
  };
  const openUrl = `${started.origin}/crossing?scene=${seed.scene}&selection=${encodeURIComponent(JSON.stringify(selection))}`;
  const t0 = performance.now();
  await page.send("Page.navigate", { url: openUrl });
  let s = await drawn(page);
  verdict.openMs = Math.round(performance.now() - t0);
  assert.equal(s.mode, "open");
  assert.equal(s.scene, seed.scene);
  log(`opened in ${verdict.openMs} ms; omissions ${JSON.stringify(s.omissions)}`);
  // Missing sources are visible omissions from the start.
  assert.equal((s.omissions as unknown[]).length, 3, "three unloaded links are named omissions");
  await shot(page, "j5-1-open.png");

  const c = s.canvas!;
  const mid: [number, number] = [c.x + c.width / 2, c.y + c.height / 2];
  const cameraBefore = JSON.stringify(s.camera);
  await drag(page, [mid[0] - 120, mid[1]], [mid[0] + 60, mid[1] - 40]);
  s = await until(
    "an orbit to commit",
    async () => {
      const now = await read(page);
      return JSON.stringify(now.camera) !== cameraBefore ? now : false;
    },
    10_000,
  );
  log(`orbited: ${JSON.stringify(s.camera)}`);

  await press(page, { role: "radio", name: "box", within: `${SEEN} [aria-label="Section"]` });
  s = await until("a section", async () => ((await read(page)).section ? read(page) : false));
  assert.equal((s.section as { kind: string }).kind, "box");
  await shot(page, "j5-2-cut.png");

  // Pick RV-7 (the subject), then any other element as the obstruction.
  const first = await pickWhere(page, mid, (subject) => subject === RV7);
  const second = await pickWhere(
    page,
    [first.at[0] + 40, first.at[1] + 25],
    (_subject, now) => !!now.path,
  );
  s = second.s;
  assert.equal(s.subject, RV7);
  const measured = s.measurement as {
    valueFt: number;
    verdict: string;
    method: string;
    met: string | null;
  };
  assert.equal(measured.verdict, "sampled-gap", "the web never asserts a full verdict");
  log(`crossing ${JSON.stringify(s.path)} measured ${JSON.stringify(measured)}`);
  await shot(page, "j5-3-picked.png");

  // Hide the obstruction: view state only; the measurement cannot move.
  if (measured.met) {
    await press(page, { role: "button", name: "Hide obstruction", within: SEEN });
    const hidden = await read(page);
    assert.deepEqual(hidden.measurement, s.measurement, "hiding changes no answer");
    await shot(page, "j5-4-hidden.png");
    await press(page, { role: "button", name: "Show obstruction", within: SEEN });
    verdict.hideSameMeasurement = true;
  } else verdict.hideSameMeasurement = "no obstruction met on this path";

  const glBefore = (await read(page)).gl.length;
  await press(page, { role: "button", name: "Pin crossing", within: SEEN });
  const pinned = await until("the pin to reopen", async () => {
    const now = await read(page);
    return now.mode === "pinned" && !now.busy && (now.gaps as unknown[] | null) ? now : false;
  });
  const pinId = new URL(pinned.url).searchParams.get("pin")!;
  assert.match(pinId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(pinned.gaps, [], "every retained input present");
  // The pinned view replaced the open one: the old WebGL context is released and detached.
  const gl = pinned.gl.slice(0, glBefore);
  assert.ok(
    gl.length > 0 && gl.every((g) => g.lost && !g.attached),
    `released ${JSON.stringify(pinned.gl)}`,
  );
  assert.ok(
    pinned.cache &&
      pinned.cache.decodedScenes <= 32 &&
      pinned.cache.decodedBytes <= pinned.cache.maxDecodedBytes,
  );
  const saved = {
    subject: pinned.subject,
    path: pinned.path,
    section: pinned.section,
    camera: pinned.camera,
    measurement: pinned.measurement,
    omissions: pinned.omissions,
  };
  assert.equal(saved.subject, RV7);
  assert.deepEqual(saved.section, s.section);
  assert.deepEqual((saved.measurement as { valueFt: number }).valueFt, measured.valueFt);
  verdict.pin = { id: pinId, ...saved, gl: pinned.gl, cache: pinned.cache };
  await shot(page, "j5-5-pinned.png");
  log(`pinned ${pinId}`);

  /* ── 2. Restart host and browser; reopen the pin ────────────────────────────────────────── */
  await browser.close();
  browser = undefined;
  await stopOwned(host);
  host = undefined;
  started = await startHost();
  host = started.host;
  opened = await openPage(started.origin, "browser-2");
  browser = opened.browser;
  page = opened.page;
  current = opened;
  await page.send("Page.navigate", { url: `${started.origin}/crossing?pin=${pinId}` });
  const reopened = await until("the reopened pin", async () => {
    const now = await read(page);
    return now.mode === "pinned" && !now.busy && now.canvas && (now.gaps as unknown[] | null)
      ? now
      : false;
  });
  for (const key of Object.keys(saved) as (keyof typeof saved)[])
    assert.deepEqual(reopened[key], saved[key], `reopened ${key} is identical`);
  assert.deepEqual(reopened.gaps, []);
  verdict.reopenedIdentical = true;
  await shot(page, "j5-6-reopened.png");

  /* ── 3. Lose the scene bytes: the gap is named, nothing reads as clear ──────────────────── */
  await browser.close();
  browser = undefined;
  await stopOwned(host);
  host = undefined;
  const blobs = join(root, "state");
  const lost = (readdirSync(blobs, { recursive: true }) as string[]).filter((p) =>
    p.endsWith(seed.scene),
  );
  assert.ok(lost.length, "the retained scene blob is on disk");
  for (const p of lost) rmSync(join(blobs, p));
  started = await startHost();
  host = started.host;
  opened = await openPage(started.origin, "browser-3");
  browser = opened.browser;
  page = opened.page;
  current = opened;
  await page.send("Page.navigate", { url: `${started.origin}/crossing?pin=${pinId}` });
  const gapped = await until("the named scene gap", async () => {
    const now = await read(page);
    return now.mode === "pinned" && (now.gaps as unknown[] | null)?.length ? now : false;
  });
  assert.deepEqual(gapped.gaps, [{ role: "scene", sha256: seed.scene, reason: "missing" }]);
  assert.ok(
    gapped.alerts.some((a) => a.includes(`scene ${seed.scene.slice(0, 8)} missing`)),
    JSON.stringify(gapped.alerts),
  );
  assert.deepEqual(gapped.measurement, saved.measurement, "the saved answer stays inspectable");
  assert.deepEqual(gapped.omissions, saved.omissions);
  verdict.missingSceneNamed = gapped.alerts;
  await shot(page, "j5-7-scene-missing.png");
  verdict.pageErrors = opened.errors;
  verdict.outcome = "pass";
  log("J5 PASS");
} catch (error) {
  verdict.outcome = "fail";
  verdict.error = String(error instanceof Error ? error.stack : error);
  if (current) {
    verdict.lastState = await read(current.page).catch((e) => String(e));
    verdict.pageErrors = current.errors;
    verdict.body = await current.page
      .evaluate(() => document.body.innerText.slice(0, 2000))
      .catch((e) => String(e));
    await shot(current.page, "j5-failure.png").catch(() => {});
  }
  throw error;
} finally {
  writeFileSync(join(OUT, "j5-verdict.json"), JSON.stringify(verdict, null, 2));
  await browser?.close().catch(() => {});
  if (host) {
    await stopOwned(host);
    await exited(host, 5000).catch(() => {});
  }
  rmSync(root, { recursive: true, force: true });
}
