// J5 · One picture: open a dated picture, orbit, cut, pick a crossing, hide the obstruction (view
// state only), pin it, restart host and browser, reopen the pin identically, then lose the scene
// bytes and see the gap named. Real host (checkout or `--built` p3), real headless Chromium, trusted
// CDP input; the observation is seeded through the host's own Space ingest (`apps/host/scripts/j5-seed.ts`).
//   J5_SCENE=<chadds-rv7.psc1> J5_OUT=<dir> node --import jiti/register tests/e2e/j5-picture.ts [--built]
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  execFileSync(process.execPath, ["--import", "jiti/register", "scripts/j5-seed.ts", SCENE], {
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
  body: string;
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
      // the desk); drive only the copy a person sees: the one a hit-test over its canvas (or, with
      // no picture drawn, over itself) lands in.
      const roots = [...document.querySelectorAll("[data-crossing]")];
      const seen = (r: Element) => {
        const c = (r.querySelector("canvas") ?? r).getBoundingClientRect();
        if (!c.width || !c.height) return false;
        // Any of five points: a hover readout may sit over one of them, never over all.
        return [
          [0.5, 0.5],
          [0.1, 0.1],
          [0.9, 0.1],
          [0.1, 0.9],
          [0.9, 0.9],
        ].some(([u, v]) =>
          r.contains(document.elementFromPoint(c.x + c.width * u!, c.y + c.height * v!)),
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
        body: (root as HTMLElement | null)?.innerText ?? "",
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
  // Evidence only: SwiftShader paints a few seconds after the state settles; the asserts read state.
  await new Promise((r) => setTimeout(r, 2500));
  const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  writeFileSync(join(OUT, name), Buffer.from(data, "base64"));
  log(`screenshot ${join(OUT, name)}`);
};
// The projection `Scene3D` draws with, so a pick aims where the picture shows an element. Loaded at
// run time: web-kernel's source is bundler-resolved and is not part of this node16 program.
const projection: string = "../../packages/web-kernel/src/scene/projection.ts";
const { viewportProject } = (await import(projection)) as {
  viewportProject: (
    viewport: unknown,
    bounds: Box,
    size: { width: number; height: number },
  ) => (point: readonly number[]) => [number, number] | null;
};
/** The scene's own element boxes (PSC1 metadata), host feet: where a person would aim. */
type Box = { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
const sceneBytes = readFileSync(SCENE);
const sceneMeta = JSON.parse(
  sceneBytes.subarray(8, 8 + sceneBytes.readUInt32LE(4)).toString("utf8"),
) as {
  bounds: Box;
  elements: { handle: { uniqueId: string; linkInstanceUniqueId: string | null }; bounds: Box }[];
};
const middle = (b: Box) => [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, (b.minZ + b.maxZ) / 2];
type Project = (point: readonly number[]) => [number, number] | null;
/** The canvas rectangle a box covers on screen, or null when it is behind the camera. */
function extent(project: Project, box: Box) {
  const corners = [0, 1, 2, 3, 4, 5, 6, 7]
    .map((i) =>
      project([
        i & 1 ? box.maxX : box.minX,
        i & 2 ? box.maxY : box.minY,
        i & 4 ? box.maxZ : box.minZ,
      ]),
    )
    .filter((p): p is [number, number] => !!p);
  if (!corners.length) return null;
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}
/**
 * Canvas points over `box` through the picture's own projection (`viewportProject`, the one
 * `Scene3D` draws with): its centre, then a 3x3 grid inside its projected extent; none where
 * `covered` (another box drawn over it) sits on screen.
 */
function aim(s: Crossing, box: Box, covered?: Box): [number, number][] {
  const c = s.canvas!;
  const project = viewportProject(s.camera, sceneMeta.bounds, c);
  const on = extent(project, box);
  const centre = project(middle(box));
  if (!centre || !on) return [];
  const over = covered ? extent(project, covered) : null;
  const grid = [0.3, 0.5, 0.7].flatMap((u) =>
    [0.3, 0.5, 0.7].map(
      (v) => [on.x0 + (on.x1 - on.x0) * u, on.y0 + (on.y1 - on.y0) * v] as [number, number],
    ),
  );
  return [centre, ...grid]
    .filter(([x, y]) => x > 2 && y > 2 && x < c.width - 2 && y < c.height - 2)
    .filter(([x, y]) => !over || x < over.x0 || x > over.x1 || y < over.y0 || y > over.y1)
    .map(([x, y]) => [c.x + x, c.y + y]);
}
/**
 * Click each aimed point until a pick lands that `accept` takes. A pick that lands but is refused is
 * undone by `redo` (clear and pick again up to the step before); with no `redo` it is a failure.
 */
async function pick(
  page: BrowserPage,
  boxes: Box[],
  accept: (s: Crossing) => boolean,
  redo?: () => Promise<unknown>,
  covered?: Box,
) {
  for (const box of boxes)
    for (const [x, y] of aim(await read(page), box, covered)) {
      const before = await read(page);
      await clickAt(page, x, y);
      await new Promise((r) => setTimeout(r, 80));
      const s = await read(page);
      if (accept(s)) return s;
      if (s.subject === before.subject && JSON.stringify(s.path) === JSON.stringify(before.path))
        continue;
      if (!redo) throw Error(`A pick landed elsewhere: ${s.subject} ${JSON.stringify(s.path)}`);
      log(`  refused pick: ${JSON.stringify(s.path)} ${JSON.stringify(s.measurement)}`);
      await redo();
    }
  throw Error("No aimed pick landed on the wanted element");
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

  // Pick RV-7 (the subject) where the picture draws it.
  const rv7 = sceneMeta.elements.find(
    (e) => !e.handle.linkInstanceUniqueId && `UniqueId:${e.handle.uniqueId}` === RV7,
  )!;
  const pickSubject = () => pick(page, [rv7.bounds], (now) => now.subject === RV7);
  s = await pickSubject();
  log(`picked subject ${s.subject}`);

  // Cut a box around the subject: what the person sees is now the subject's neighbourhood.
  await press(page, { role: "radio", name: "box", within: `${SEEN} [aria-label="Section"]` });
  s = await until("a section", async () => ((await read(page)).section ? read(page) : false));
  assert.equal((s.section as { kind: string }).kind, "box");
  await shot(page, "j5-2-cut.png");

  // The second pick: the nearest host neighbour inside the cut.
  const cut = (s.section as { kind: "box"; bounds: Box }).bounds;
  const inside = (b: Box) =>
    b.maxX >= cut.minX &&
    b.minX <= cut.maxX &&
    b.maxY >= cut.minY &&
    b.minY <= cut.maxY &&
    b.maxZ >= cut.minZ &&
    b.minZ <= cut.maxZ;
  const near = sceneMeta.elements
    .filter((e) => e !== rv7 && !e.handle.linkInstanceUniqueId && inside(e.bounds))
    .sort(
      (a, b) =>
        Math.hypot(...middle(a.bounds).map((v, i) => v - middle(rv7.bounds)[i]!)) -
        Math.hypot(...middle(b.bounds).map((v, i) => v - middle(rv7.bounds)[i]!)),
    )
    .map((e) => e.bounds);
  // It must land outside the subject and meet an element on the way, so hiding has something to hide.
  const outside = (p: number[]) =>
    p[0]! < rv7.bounds.minX - 0.01 ||
    p[0]! > rv7.bounds.maxX + 0.01 ||
    p[1]! < rv7.bounds.minY - 0.01 ||
    p[1]! > rv7.bounds.maxY + 0.01 ||
    p[2]! < rv7.bounds.minZ - 0.01 ||
    p[2]! > rv7.bounds.maxZ + 0.01;
  s = await pick(
    page,
    near.slice(0, 40),
    (now) =>
      Array.isArray(now.path) &&
      outside((now.path as number[][])[1]!) &&
      !!(now.measurement as { met: string | null } | null)?.met,
    async () => {
      await press(page, { role: "button", name: "Clear picks", within: SEEN });
      await pickSubject();
    },
    rv7.bounds,
  );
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
  assert.ok(measured.met, "the path meets an element");
  await press(page, { role: "button", name: "Hide obstruction", within: SEEN });
  const hidden = await until(
    "the obstruction hidden",
    async () => {
      const now = await read(page);
      return now.body.includes("Show obstruction") ? now : false;
    },
    10_000,
  );
  assert.deepEqual(hidden.measurement, s.measurement, "hiding changes no answer");
  await shot(page, "j5-4-hidden.png");
  await press(page, { role: "button", name: "Show obstruction", within: SEEN });
  assert.deepEqual((await read(page)).measurement, s.measurement, "showing changes no answer");
  verdict.hidden = { met: measured.met, measurement: hidden.measurement };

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
