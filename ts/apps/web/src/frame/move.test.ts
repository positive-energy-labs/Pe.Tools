import tailwind from "@tailwindcss/vite";
import { openBrowser } from "@pe/browser";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer } from "vite-plus";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";

/**
 * The house move primitive on a real engine (jsdom has no layout and no animation timing). Each
 * test inverts a platform fact the motion round found against view transitions: a press during a
 * move lands on what is drawn, a second move starts from the drawn pose, a leaving piece stays
 * drawn without a clone, and flights touch only compositor properties.
 */
let server: Awaited<ReturnType<typeof createServer>>;
let browser: Awaited<ReturnType<typeof openBrowser>>;
let page: Awaited<ReturnType<typeof browser.page>>;
type Rect = { x: number; y: number; w: number; h: number };
type Flight = { piece: string; duration: number; properties: string[] };
type Fixture = {
  presses: string[];
  ended: string[];
  transitions(): number;
  reset(): void;
  pace(ms: number): void;
  move(next: object): void;
  later(next: object, kind?: "landed" | "stayed"): Promise<{ x: number; animations: number }>;
  rect(id: string): Rect;
  drawn(id: string): Rect;
  flights(): Flight[];
  ghost(): { copies: number; visibility: string; drawn: boolean };
  sample(png: string, x: number, y: number): Promise<number[]>;
};
const S = <T>(read: (fixture: Fixture, input: string) => T | Promise<T>, input = "") =>
  page.evaluate(
    async (source, input) =>
      (await (0, eval)(`(${source})`)((window as unknown as { S: Fixture }).S, input)) ?? null,
    read.toString(),
    input,
  ) as Promise<T>;
const press = async (x: number, y: number) => {
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"] as const)
    await page.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: type === "mouseMoved" ? "none" : "left",
      buttons: type === "mousePressed" ? 1 : 0,
      clickCount: 1,
    });
};
const center = ({ x, y, w, h }: Rect) => [x + w / 2, y + h / 2] as const;

beforeAll(async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  server = await createServer({
    configFile: false,
    root,
    cacheDir: "node_modules/.vite-move",
    plugins: [tailwind() as never],
    resolve: { alias: { "#": root + "/src" }, dedupe: ["react", "react-dom"] },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  browser = await openBrowser({ mode: "headless", viewport: { width: 1000, height: 800 } });
  page = await browser.page();
  const errors: unknown[] = [];
  page.subscribe((event) => {
    if (event.method === "Runtime.exceptionThrown") errors.push(event.params);
  });
  await page.send("Runtime.enable");
  await page.send("Page.navigate", {
    url: server.resolvedUrls!.local[0] + "src/frame/move.fixture.html",
  });
  await vi.waitFor(
    async () => {
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => "S" in window)).toBe(true);
    },
    { timeout: 15_000 },
  );
}, 30_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await server?.close();
  }
}, 65_000);

beforeEach(async () => {
  await page.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  await S((s) => (s.reset(), s.pace(1600)));
});

test("a press in the middle of a move lands on the control drawn under it", async () => {
  await S((s) => s.move({ right: true }));
  await sleep(500);
  const drawn = await S((s) => s.rect("box"));
  // Partway across: neither where it started (0) nor where it lands (600).
  expect(drawn.x).toBeGreaterThan(40);
  expect(drawn.x).toBeLessThan(560);
  await press(...center(drawn));
  await press(80, 430);
  expect(await S((s) => s.presses)).toEqual(["box", "outside"]);
  expect(await S((s) => s.transitions())).toBe(0);
});

test("a second move starts every piece from where it is drawn, and retargets the first", async () => {
  await S((s) => s.move({ right: true }));
  await sleep(500);
  const before = await S((s) => s.rect("box").x);
  const after = await S((s) => (s.move({ right: false }), s.rect("box").x));
  // One sampling step at most: the reads are a CDP round trip apart, the move 1600 ms long.
  expect(Math.abs(after - before)).toBeLessThan(30);
  await sleep(1800);
  // The reset cancelled the last test's flights under its move, which this test's first move retargets.
  expect(await S((s) => s.ended.slice(-2))).toEqual(["retargeted", "landed"]);
  expect(await S((s) => s.rect("box").x)).toBe(0);
});

test("a piece that leaves stays drawn for its move, with its canvas, and is never cloned", async () => {
  await S((s) => (s.pace(10_000), s.move({ ghost: false })));
  await sleep(300);
  const held = await S((s) => s.ghost());
  expect(held).toEqual({ copies: 2, visibility: "visible", drawn: true });
  const { data } = await page.send("Page.captureScreenshot", { format: "png" });
  const [r, g, b] = await S((s, png) => s.sample(png, 750, 550), data);
  // The canvas's green, faded part way toward the white page: drawn by the compositor.
  expect(g!).toBeGreaterThan(r! + 40);
  expect(g!).toBeGreaterThan(b! + 40);
  await vi.waitFor(
    async () =>
      expect(await S((s) => s.ghost())).toEqual({ copies: 2, visibility: "hidden", drawn: false }),
    { timeout: 8_000, interval: 250 },
  );
});

test("every flight animates transform, opacity and clip-path only", async () => {
  await S((s) => s.move({ right: true, open: true, ghost: false, extra: true }));
  const flights = await S((s) => s.flights());
  expect(new Set(flights.map(({ piece }) => piece))).toEqual(
    new Set(["box", "sheet", "ghost", "extra"]),
  );
  const compositor = new Set(["transform", "transformOrigin", "translate", "opacity", "clipPath"]);
  // Held, not animated: a leaving piece's visibility, and its place above its home.
  const holds = new Set(["visibility", "zIndex"]);
  for (const { properties } of flights)
    for (const property of properties)
      expect(compositor.has(property) || holds.has(property), property).toBe(true);
});

test("a piece with a home reveals out of its home's box", async () => {
  await S((s) => s.pace(100_000));
  await S((s) => s.move({ open: true }));
  // Read the flight's first frame itself, not wherever a loaded machine has carried it since.
  await page.evaluate(() => {
    for (const flight of document.getAnimations()) {
      flight.pause();
      flight.currentTime = 0;
    }
    return null;
  });
  const drawn = await S((s) => s.drawn("sheet"));
  // The sheet (300,150 400x300) is first drawn as exactly the card it rises out of (320,200 120x40).
  for (const [key, value] of Object.entries({ x: 320, y: 200, w: 120, h: 40 }))
    expect(drawn[key as keyof Rect], key).toBeCloseTo(value, 0);
});

test("a press inside a revealing piece lands on what is drawn there, and never past it", async () => {
  await S((s) => (s.pace(10_000), s.move({ open: true })));
  await sleep(2500);
  const drawn = await S((s) => s.drawn("sheet"));
  // Partway out of the card (120 wide) toward the sheet (400 wide).
  expect(drawn.w).toBeGreaterThan(190);
  expect(drawn.w).toBeLessThan(380);
  // "Near" (440..520, 250..290) is drawn now; "Far" (670..690, 420..440) is not yet.
  expect(drawn.x + drawn.w).toBeGreaterThan(520);
  expect(drawn.y + drawn.h).toBeGreaterThan(290);
  expect(drawn.x + drawn.w).toBeLessThan(670);
  // The content is drawn still where it is laid out while its box grows around it.
  const near = await page.evaluate(() => {
    const { x, y, width, height } = [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Near")!
      .getBoundingClientRect();
    return [x, y, width, height];
  });
  near.forEach((value, index) =>
    expect(value, `near ${index}`).toBeCloseTo([440, 250, 80, 40][index]!, 0),
  );
  await press(480, 270);
  await press(680, 430);
  expect(await S((s) => s.presses)).toEqual(["sheet"]);
});

test("a change that commits later starts its flight from the pose seen at the press", async () => {
  const landed = await S((s) => s.later({ right: true }));
  expect(landed.animations).toBe(1);
  expect(landed.x).toBeLessThan(40);
  const stayed = await S((s) => (s.reset(), s.pace(1600), s.later({ right: true }, "stayed")));
  expect(stayed).toEqual({ x: 0, animations: 0 });
  await vi.waitFor(async () => expect(await S((s) => s.ended)).toEqual(["stayed"]));
});

test("reduced motion draws no travel: an 80 ms fade on each arriving piece", async () => {
  await page.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  const moved = await S((s) => {
    s.move({ right: true, extra: true });
    return { flights: s.flights(), x: s.rect("box").x };
  });
  expect(moved).toEqual({
    flights: [{ piece: "extra", duration: 80, properties: ["opacity"] }],
    x: 600,
  });
});
