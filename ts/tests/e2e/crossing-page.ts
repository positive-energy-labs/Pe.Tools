// The crossing page as a person drives it, shared by the J5 journeys: an owned checkout (or `--built`)
// host, headless Chromium with trusted CDP input, the crossing's own state read from its visible copy,
// and picks aimed through the projection `Scene3D` draws with.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gestures, openBrowser, type BrowserPage } from "@pe/browser";
import { checkoutBrowserOrigin, checkoutHostArgs, wait } from "./owned-runtime.ts";

export const log = (line: string) => process.stdout.write(`${line}\n`);

export async function startHost(hostDir: URL, env: NodeJS.ProcessEnv, built: boolean) {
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

export async function openPage(origin: string, home: string) {
  // A Linux box without a GPU draws WebGL through SwiftShader; the picture code is unchanged.
  const browser = await openBrowser({
    mode: "headless",
    home,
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

export type Crossing = {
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
export const SEEN = "[data-j5-seen]";
// The state crosses CDP as one JSON string: its open-ended fields stay `unknown` here.
export const read = async (page: BrowserPage) =>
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
export const until = async <T>(
  what: string,
  check: () => Promise<T | undefined | false>,
  ms = 120_000,
) => wait(async () => (await check()) || undefined, what, ms) as Promise<T>;
export const drawn = (page: BrowserPage) =>
  until("a drawn picture", async () => {
    const s = await read(page);
    // A picture is drawn once its canvas exists and the scene settled.
    return !s.busy && s.canvas && s.canvas.width > 0 && s.mode ? s : false;
  });

const mouse = (page: BrowserPage, type: string, x: number, y: number, extra: object = {}) =>
  page.sendRaw("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
export async function clickAt(page: BrowserPage, x: number, y: number) {
  await mouse(page, "mouseMoved", x, y, { button: "none" });
  await mouse(page, "mousePressed", x, y, { buttons: 1 });
  await mouse(page, "mouseReleased", x, y);
}
export async function drag(page: BrowserPage, from: [number, number], to: [number, number]) {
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
export async function press(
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
export const shot = async (page: BrowserPage, out: string, name: string) => {
  // Evidence only: SwiftShader paints a few seconds after the state settles; the asserts read state.
  await new Promise((r) => setTimeout(r, 2500));
  const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
    data: string;
  };
  writeFileSync(join(out, name), Buffer.from(data, "base64"));
  log(`screenshot ${join(out, name)}`);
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
export type Box = {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
};
export const middle = (b: Box) => [
  (b.minX + b.maxX) / 2,
  (b.minY + b.maxY) / 2,
  (b.minZ + b.maxZ) / 2,
];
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
function aim(s: Crossing, scene: Box, box: Box, covered?: Box): [number, number][] {
  const c = s.canvas!;
  const project = viewportProject(s.camera, scene, c);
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
export async function pick(
  page: BrowserPage,
  scene: Box,
  boxes: Box[],
  accept: (s: Crossing) => boolean,
  redo?: () => Promise<unknown>,
  covered?: Box,
) {
  for (const box of boxes)
    for (const [x, y] of aim(await read(page), scene, box, covered)) {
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
