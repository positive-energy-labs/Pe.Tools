import {
  startHostInstance,
  type HostInstance,
  type HostInstanceOptions,
  type HostInstancePaths,
} from "@pe/host/scripts/host-instance.ts";
import { readPeError } from "@pe/host-contracts/pe-api";
import { createPeClient } from "@pe/product-catalog/catalog";
import { viewportProject } from "@pe/web-kernel/scene/projection";
import type { Bounds } from "@pe/web-kernel/scene/types";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect } from "vite-plus/test";
import { ProofError, type Scope } from "../src/outcome.ts";
import { openPage } from "../src/page.ts";

const ts = fileURLToPath(new URL("../../../", import.meta.url));
const CAMERA_FLIGHT = 45;
const jiti = ["--import", "jiti/register"];
const wrong = (message: string) => new ProofError("assertion-failed", message);
export const PROFILE = { widthFt: 1, heightFt: 1, clearanceFt: 0 };

export async function seededHost<Seed>(
  scope: Scope,
  script: string,
  how: (paths: HostInstancePaths) => { args: string[]; env?: NodeJS.ProcessEnv },
) {
  const root = mkdtempSync(join(tmpdir(), "pe-seeded-"));
  let said = "";
  const start = async (seed?: HostInstanceOptions["seed"]) => {
    const started = await startHostInstance({ root, seed });
    scope.cleanup("the Host stops", started.stop);
    return started;
  };
  const world = {
    host: await start((paths, own) => {
      const { args, env: more } = how(paths);
      said = execFileSync(process.execPath, [...jiti, `scripts/${script}`, ...args], {
        cwd: join(ts, "apps/host"),
        env: { ...own, ...more },
        encoding: "utf8",
      });
    }),
    seed: JSON.parse(said.trim().split("\n").at(-1)!) as Seed,
    async pea(key: string, request: unknown): Promise<any> {
      if (key.startsWith("http:")) {
        return createPeClient(world.host.url, (input, init) =>
          world.host.fetch(input, init),
        ).invoke(key.slice("http:".length) as never, request as never);
      }
      const response = await world.host.fetch("/call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, request }),
      });
      if (response.ok) return { kind: "executed", result: { data: await response.json() } };
      const problem = await readPeError(response);
      return { kind: "refused", code: problem.code, reason: problem.message };
    },
    async ask(key: string, request: unknown): Promise<any> {
      const answer = await world.pea(key, request);
      expect(answer, key).toMatchObject({ kind: "executed" });
      return answer.result.data;
    },
    async restart(between: () => void = () => {}) {
      await world.host.stop();
      between();
      world.host = await start();
    },
  };
  return world;
}

export const timeless = (value: any): any =>
  JSON.parse(JSON.stringify(value), (key, inner) => (/(^ms|Ms)$/.test(key) ? undefined : inner));

interface SceneFile {
  bounds: Bounds;
  elements: {
    handle: { uniqueId: string; linkInstanceUniqueId?: string | null; proposal?: string | null };
    bounds: Bounds;
  }[];
}
export async function sceneFile(host: HostInstance, id: string) {
  const response = await host.fetch(`/pe/space/scenes/${id}/artifact`);
  expect(response.status, `scene ${id}`).toBe(200);
  const bytes = Buffer.from(await response.arrayBuffer());
  return JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString()) as SceneFile;
}

const watchContexts = () => {
  const made: any[] = [];
  const canvas = HTMLCanvasElement.prototype as any;
  const get = canvas.getContext;
  canvas.getContext = function (type: string, ...rest: unknown[]) {
    const context = get.call(this, type, ...rest);
    if (context && /webgl/.test(type) && !made.includes(context)) made.push(context);
    return context;
  };
  (window as any).peContexts = () =>
    made.map((c) => ({ lost: c.isContextLost(), attached: c.canvas.isConnected }));
};

const readCrossing = () => {
  const roots = document.querySelectorAll<HTMLElement>("[data-crossing]");
  const root = roots[0];
  const at = (name: string) => root?.querySelector<HTMLElement>(`[${name}]`);
  const json = (name: string) => JSON.parse(at(name)?.getAttribute(name) ?? "null");
  const words = (name: string) => at(name)?.innerText ?? "";
  const hint = root?.querySelector('[aria-label="Pin crossing"]')?.getAttribute("interestfor");
  const decoded = performance.getEntriesByName("scene:decoded") as PerformanceMark[];
  return {
    url: location.href,
    mode: root?.dataset.crossing ?? null,
    busy: !!root?.querySelector("[data-scene-pending]") || root?.ariaBusy === "true",
    scene: root?.dataset.scene ?? null,
    instances: roots.length,
    body: root?.innerText ?? "",
    subject: words("data-crossing-subject"),
    path: json("data-crossing-path"),
    measurement: json("data-crossing-measurement"),
    measured: words("data-crossing-measurement"),
    sweep: json("data-crossing-sweep"),
    obstructions: words("data-crossing-obstructions"),
    omissions: json("data-crossing-omissions"),
    gaps: json("data-crossing-gaps"),
    camera: json("data-crossing-camera"),
    section: json("data-crossing-section"),
    origin: json("data-design-drawn"),
    design: words("data-design-drawn"),
    proposals: json("data-crossing-proposals"),
    pinRefusal: (hint && document.getElementById(hint)?.textContent) || null,
    canvas: root?.querySelector("canvas")?.getBoundingClientRect().toJSON() ?? null,
    contexts: (window as any).peContexts?.() ?? [],
    cache: decoded.at(-1)?.detail ?? null,
  };
};
interface Crossing extends ReturnType<typeof readCrossing> {}
type Spot = [number, number];

export const AXES = ["X", "Y", "Z"] as const;
export const middle = (b: Bounds) => AXES.map((axis) => (b[`min${axis}`] + b[`max${axis}`]) / 2);
export const within = "[data-crossing]";

function aim({ canvas, camera }: Crossing, scene: Bounds, box: Bounds, covered?: Bounds): Spot[] {
  const project = viewportProject(camera, scene, canvas);
  const extent = (b: Bounds) => {
    const corners = [b.minX, b.maxX].flatMap((x) =>
      [b.minY, b.maxY].flatMap((y) => [b.minZ, b.maxZ].flatMap((z) => [project([x, y, z]) ?? []])),
    );
    const [xs, ys] = [corners.flatMap((p) => p[0] ?? []), corners.flatMap((p) => p[1] ?? [])];
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  };
  const on = extent(box);
  const over = covered && extent(covered);
  const steps = [0.5, 0.3, 0.7];
  return [
    project(middle(box)) ?? [-1, -1],
    ...steps.flatMap((u) =>
      steps.map((v): Spot => [on.x0 + (on.x1 - on.x0) * u, on.y0 + (on.y1 - on.y0) * v]),
    ),
  ]
    .filter(([x, y]) => x > 2 && y > 2 && x < canvas.width - 2 && y < canvas.height - 2)
    .filter(([x, y]) => !over || x < over.x0 || x > over.x1 || y < over.y0 || y > over.y1)
    .map(([x, y]) => [canvas.x + x, canvas.y + y]);
}

export async function openCrossing(address: string, scope: Scope) {
  const { page, click, type, press, text, shot } = await openPage("about:blank", scope);
  scope.cleanup("the last picture is kept", () => shot("last.png"));
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${watchContexts})()` });
  const goto = async (url: string) => void (await page.send("Page.navigate", { url }));
  const read = (): Promise<Crossing> => page.evaluate(readCrossing);
  const frames = (count: number) =>
    page.evaluate(async (left) => {
      while (left--) await new Promise(requestAnimationFrame);
      return true;
    }, count);

  async function until<T>(
    what: string,
    look: () => Promise<T>,
  ): Promise<Exclude<T, null | undefined | false>> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const got = await look();
      if (got) return got as Exclude<T, null | undefined | false>;
      if (Date.now() > deadline)
        throw wrong(`Waited 60 s for ${what}. The page says: ${(await text()).slice(0, 3000)}`);
      await delay(100, undefined, { signal: scope.signal });
    }
  }
  const shows = async (what: string, ready: (now: Crossing) => unknown): Promise<Crossing> =>
    until(what, async () => {
      const now = await read();
      return ready(now) ? now : null;
    });
  const mouse = (
    type: "mouseMoved" | "mousePressed" | "mouseReleased",
    [x, y]: Spot,
    buttons = 0,
  ) =>
    page.send("Input.dispatchMouseEvent", { type, x, y, buttons, button: "left", clickCount: 1 });
  const drag = async (from: Spot, to: Spot, steps = 12) => {
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from[0], y: from[1] });
    await mouse("mousePressed", from, 1);
    for (let i = 1; i <= steps; i++) {
      const along = (a: number, b: number) => a + ((b - a) * i) / steps;
      await mouse("mouseMoved", [along(from[0], to[0]), along(from[1], to[1])], 1);
    }
    await mouse("mouseReleased", to);
  };
  const attribute = (selector: string, name: string): Promise<string | null> =>
    page.evaluate(
      (css, key) => document.querySelector(css)?.getAttribute(key) ?? null,
      selector,
      name,
    );
  const button = (name: string) => click({ role: "button", name, within });
  await goto(address);

  return {
    click,
    type,
    press,
    goto,
    read,
    until,
    shows,
    drag,
    button,
    tab: page,
    attribute,
    shown: (selector: string, name: string, value?: string) =>
      until(`${selector} ${value ?? name}`, async () => {
        const got = await attribute(selector, name);
        return value === undefined || got === value ? got : null;
      }),
    texts: (selector: string): Promise<string[]> =>
      page.evaluate(
        (css) => [...document.querySelectorAll<HTMLElement>(css)].map((e) => e.innerText.trim()),
        selector,
      ),
    drawn: (scene?: string) =>
      until("a drawn, settled picture", async () => {
        const [first, now] = [await read(), (await frames(CAMERA_FLIGHT), await read())];
        const pose = (s: Crossing) => JSON.stringify([s.scene, s.camera, s.canvas]);
        const ready = !now.busy && now.canvas?.width && (!scene || now.scene === scene);
        return ready && !first.busy && pose(first) === pose(now) && now;
      }),
    pinned: () =>
      shows("the pin", (s) => s.mode === "pinned" && !s.busy && s.canvas?.width && s.gaps),
    async sweep(n: number): Promise<any> {
      await button(n > 1 ? "Sweep again" : "Sweep");
      const { sweep } = await shows(`sweep ${n}`, (s) => s.sweep?.asks === n && s.sweep.answer);
      return timeless(sweep.answer);
    },
    async cut() {
      await click({ role: "radio", name: "box", within: `${within} [aria-label="Section"]` });
      return (await shows("a section", (s) => s.section)).section;
    },
    async pick(
      scene: Bounds,
      boxes: Bounds[],
      wanted: (s: Crossing) => boolean,
      redo?: { again: () => Promise<unknown>; covered?: Bounds },
    ) {
      const chosen = (s: Crossing) => JSON.stringify([s.subject, s.path]);
      for (const box of boxes)
        for (const spot of aim(await read(), scene, box, redo?.covered)) {
          const before = await read();
          await drag(spot, spot, 0);
          await frames(3);
          const now = await read();
          if (wanted(now)) return now;
          if (chosen(now) === chosen(before)) continue;
          if (!redo) throw wrong(`A pick landed elsewhere: ${chosen(now)}`);
          await button("Clear picks");
          await redo.again();
        }
      throw wrong("No aimed pick landed on the wanted element.");
    },
  };
}
