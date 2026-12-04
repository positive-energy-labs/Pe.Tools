import tailwind from "@tailwindcss/vite";
import { gestures, openBrowser } from "@pe/browser";
import { fileURLToPath } from "node:url";
import { createServer } from "vite-plus";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

let server: Awaited<ReturnType<typeof createServer>>;
let browser: Awaited<ReturnType<typeof openBrowser>>;
let page: Awaited<ReturnType<typeof browser.page>>;

beforeAll(async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  server = await createServer({
    configFile: false,
    root,
    cacheDir: "node_modules/.vite-pane-press",
    plugins: [tailwind() as never],
    resolve: { alias: { "#": root + "/src" }, dedupe: ["react", "react-dom"] },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  browser = await openBrowser({
    mode: "headless",
    // Injected mouse events do not change the pointer capabilities Chrome reports to CSS.
    args: [
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    ],
  });
  page = await browser.page();
  const errors: unknown[] = [];
  page.subscribe((event) => {
    if (event.method === "Runtime.exceptionThrown") errors.push(event.params);
  });
  await page.send("Runtime.enable");
  await page.send("Page.navigate", {
    url: server.resolvedUrls!.local[0] + "src/frame/pane-press.fixture.html",
  });
  await vi.waitFor(
    async () => {
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => !!document.querySelector('[aria-label="Draft"]'))).toBe(
        true,
      );
    },
    { timeout: 15_000 },
  );
  await page.evaluate(async () => {
    await document.fonts.ready;
    return true;
  });
}, 30_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await server?.close();
  }
}, 65_000);

test("the narrow composer keeps Attach and Send visible on one line", async () => {
  const dimensions = await page.evaluate(() => {
    const box = document.querySelector(".dl-composer-box")!;
    const lead = box.querySelector("[data-composer-lead]")!.getBoundingClientRect();
    const attach = box.querySelector('[aria-label="Attach"]')!.getBoundingClientRect();
    const send = box.querySelector('[aria-label="Send"]')!.getBoundingClientRect();
    return {
      leadTop: lead.top,
      leadRight: lead.right,
      attachRight: attach.right,
      sendTop: send.top,
      sendLeft: send.left,
      sendRight: send.right,
      right: box.getBoundingClientRect().right,
      paneWidth: box.closest('[data-slot="pane"]')!.getBoundingClientRect().width,
    };
  });
  // 248 less the folded Tools lip (24) and its seam (8).
  expect(dimensions.paneWidth).toBe(216);
  expect(dimensions.sendRight).toBeLessThan(dimensions.right);
  expect(dimensions.sendTop).toBe(dimensions.leadTop);
  expect(dimensions.attachRight).toBeLessThanOrEqual(dimensions.leadRight);
  expect(dimensions.leadRight).toBeLessThan(dimensions.sendLeft);
});

test("a framed press collapses its resting shadow", async () => {
  const measure = () =>
    page.evaluate(() => {
      const button = document.querySelector('[aria-label="Read"]')!;
      const rect = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      const probe = document.createElement("span");
      const wash = "color-mix(in srgb, var(--pe-ink) 7.5%, transparent)";
      probe.style.backgroundImage = `linear-gradient(${wash}, ${wash})`;
      button.append(probe);
      const expectedFill = getComputedStyle(probe).backgroundImage;
      probe.remove();
      return {
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        shadow: style.boxShadow,
        travel: style.translate,
        fill: style.backgroundImage,
        expectedFill,
      };
    });
  const rest = await measure();
  const { x, y } = rest;
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const hover = await measure();
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    buttons: 1,
    clickCount: 1,
    x,
    y,
  });
  try {
    const pressed = await measure();
    expect(rest.shadow).not.toBe("none");
    expect(hover.fill).toBe(hover.expectedFill);
    expect(pressed.shadow).toContain("inset");
    expect(pressed.shadow).not.toBe(rest.shadow);
    expect(pressed.travel).not.toBe("none");
  } finally {
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      x,
      y,
    });
  }
});

test.each([
  ["Left", "start"],
  ["Right", "end"],
])(
  "the seam folds %s to a bordered lip on its own axis, and the lip opens it",
  async (name, side) => {
    // Every mark is measured against the axis of the box that holds it: the glyph and the title on
    // the lip's, the put-aside glyph on the seam's.
    const read = () =>
      page.evaluate((name) => {
        if (document.documentElement.hasAttribute("data-move")) return null;
        const box = (el: Element) => el.getBoundingClientRect();
        const centre = (r: DOMRect) => r.left + r.width / 2;
        const aside = document.querySelector(`[aria-label="Fold ${name}"]`);
        if (aside) {
          let cell = aside.parentElement;
          while (cell && !cell.querySelector('[role="separator"]')) cell = cell.parentElement;
          const seam = box(cell!.querySelector('[role="separator"]')!);
          const glyph = box(aside.querySelector("svg")!);
          return {
            open: true,
            off: Math.abs(centre(glyph) - centre(seam)),
            glyph: [glyph.width, glyph.height],
            side: aside.getAttribute("data-side"),
          };
        }
        const lip = document.querySelector(`[aria-label="Expand ${name}"]`);
        if (!lip) return null;
        const style = getComputedStyle(lip);
        const probe = document.createElement("span");
        probe.style.color = "var(--pe-edge)";
        lip.append(probe);
        const edge = getComputedStyle(probe).color;
        probe.remove();
        const own = box(lip);
        const glyph = box(lip.querySelector("svg")!);
        const title = box(lip.querySelector('[data-slot="pane-rail-title"]')!);
        return {
          open: false,
          width: own.width,
          border: ["Top", "Right", "Bottom", "Left"].map(
            (at) =>
              `${style.getPropertyValue(`border-${at.toLowerCase()}-width`)} ${style.getPropertyValue(`border-${at.toLowerCase()}-color`) === edge}`,
          ),
          glyph: [glyph.width, glyph.height],
          glyphOff: Math.abs(centre(glyph) - centre(own)),
          titleOff: Math.abs(centre(title) - centre(own)),
          // The title runs on below the glyph and stays inside the lip: nothing covers it.
          titleClear:
            title.top >= glyph.bottom && title.right <= own.right && title.left >= own.left,
          rail: lip.getAttribute("data-pane-rail-side"),
        };
      }, name);
    await vi.waitFor(async () => expect(await read()).toMatchObject({ open: true }));
    expect(await read()).toEqual({ open: true, off: 0, glyph: [16, 16], side });
    expect(await gestures(page).click({ role: "button", name: `Fold ${name}` })).toMatchObject({
      outcome: "done",
    });
    await vi.waitFor(async () => expect(await read()).toMatchObject({ open: false }));
    const folded = (await read())!;
    expect(folded).toMatchObject({
      width: 24,
      border: Array(4).fill("1px true"),
      glyph: [16, 16],
      titleClear: true,
      rail: side,
    });
    expect(folded.glyphOff).toBeLessThanOrEqual(0.5);
    expect(folded.titleOff).toBeLessThanOrEqual(0.5);
    expect(await gestures(page).click({ role: "button", name: `Expand ${name}` })).toMatchObject({
      outcome: "done",
    });
    await vi.waitFor(async () => expect(await read()).toMatchObject({ open: true }), {
      timeout: 5000,
    });
  },
);

test("a keyboard reaches the seam's glyph, Enter folds to the lip it focuses, Enter opens", async () => {
  const key = async (key: string, code: string, windowsVirtualKeyCode: number) => {
    for (const type of ["keyDown", "keyUp"] as const)
      await page.send("Input.dispatchKeyEvent", {
        type,
        key,
        code,
        windowsVirtualKeyCode,
        ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}),
      });
  };
  const focused = () =>
    page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
  for (let i = 0; i < 40 && (await focused()) !== "Fold Right"; i++) await key("Tab", "Tab", 9);
  expect(await focused()).toBe("Fold Right");
  await key("Enter", "Enter", 13);
  await vi.waitFor(async () => expect(await focused()).toBe("Expand Right"));
  await key("Enter", "Enter", 13);
  await vi.waitFor(async () =>
    expect(await page.evaluate(() => !!document.querySelector('[aria-label="Fold Right"]'))).toBe(
      true,
    ),
  );
});

const dockCases = [526, 900, 1440].flatMap((width) =>
  (["open", "folded"] as const).map((mode) => ({ width, mode })),
);

async function openDock(width: number, mode: "open" | "folded" | "neighbours") {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height: 640,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.send("Page.navigate", {
    url: server.resolvedUrls!.local[0] + `src/frame/pane-press.fixture.html?dock=${mode}`,
  });
  await vi.waitFor(
    async () => {
      expect(
        await page.evaluate(() => ({
          mode: new URLSearchParams(location.search).get("dock"),
          width: innerWidth,
          ready: !!document.querySelector('[aria-label="Expand Threads"]'),
        })),
      ).toEqual({ mode, width, ready: true });
    },
    { timeout: 10_000 },
  );
}

test.each(dockCases)(
  "the dock and Threads seams stay in their tracks at $width px, tools $mode",
  async ({ width, mode }) => {
    await openDock(width, mode);
    const geometry = await page.evaluate(() => {
      const box = (el: Element) => {
        const { left, right, top, bottom } = el.getBoundingClientRect();
        return { left, right, top, bottom };
      };
      const overlaps = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      return ["route-dock", "column:start"].map((id) => {
        const split = document.querySelector(`[data-layout-split*='"${id}"']`)!;
        const own = (selector: string) =>
          [...split.querySelectorAll(selector)].filter(
            (el) => el.closest('[data-slot="pane-split"]') === split,
          );
        const handle = own('[role="separator"]')[0];
        const seam = handle ? box(handle) : null;
        const panes = own('[data-slot="pane"]')
          .map(box)
          .filter((pane) => pane.right > pane.left);
        // The seam's own put-aside glyphs sit on it; a pane or a lip never does.
        const lips = own('[data-slot="pane-rail"]').map(box);
        return {
          id,
          seam,
          panes,
          lips,
          intersects: !!seam && [...panes, ...lips].some((bounds) => overlaps(seam, bounds)),
          gutter: parseFloat(getComputedStyle(split).getPropertyValue("--gutter")),
        };
      });
    });
    const [dock, threads] = geometry;
    expect(
      geometry.map(({ intersects }) => intersects),
      JSON.stringify(geometry),
    ).toEqual([false, false]);
    // A folded side is a lip with its seam beside it, between the lip and the open side.
    const [lip] = threads!.lips;
    expect(threads!.seam).toMatchObject({ left: lip!.right, right: lip!.right + threads!.gutter });
    if (mode === "folded") {
      const [tools] = dock!.lips;
      expect(dock!.seam).toMatchObject({ left: tools!.right, right: dock!.panes[0]!.left });
      return;
    }
    const [tool, pea] = dock!.panes;
    expect(dock!.seam).toEqual({
      left: tool!.right,
      right: pea!.left,
      top: tool!.top,
      bottom: tool!.bottom,
    });
    expect(pea!.left - tool!.right).toBe(dock!.gutter);
  },
  15_000,
);

test.each([1440, 900, 526])(
  "two lips side by side at %i px keep their edges, axes and titles clear of the seam between",
  async (width) => {
    await openDock(width, "neighbours");
    const read = await page.evaluate(() => {
      const box = (el: Element) => el.getBoundingClientRect();
      const lips = ["Rulings", "Threads"].map((name) => {
        const lip = document.querySelector(`[aria-label="Expand ${name}"]`)!;
        return {
          lip: box(lip),
          glyph: box(lip.querySelector("svg")!),
          title: box(lip.querySelector('[data-slot="pane-rail-title"]')!),
        };
      });
      const asides = [...document.querySelectorAll('[data-slot="pane-aside"]')].map(box);
      // The dock's own seam, not the tool's nested one.
      const dock = document.querySelector(`[data-layout-split*='"route-dock"']`)!;
      const seam = box(
        [...dock.querySelectorAll('[role="separator"]')].find(
          (el) => el.closest('[data-slot="pane-split"]') === dock,
        )!,
      );
      const overlaps = (a: DOMRect, b: DOMRect) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const centre = (r: DOMRect) => r.left + r.width / 2;
      return {
        // Rulings ends before the dock seam (its sheet keeps its body inset) and Threads starts
        // where the seam ends: neither lip lies on the seam.
        apart: [seam.left - lips[0]!.lip.right >= 0, lips[1]!.lip.left - seam.right],
        widths: lips.map(({ lip }) => lip.width),
        off: lips.flatMap(({ lip, glyph, title }) => [
          Math.abs(centre(glyph) - centre(lip)),
          Math.abs(centre(title) - centre(lip)),
        ]),
        covered: lips.some(({ title, glyph }) =>
          [glyph, ...asides].some((mark) => overlaps(mark, title)),
        ),
        asidesOnSeam: asides.map((a) => Math.abs(centre(a) - centre(seam))),
      };
    });
    expect(read.apart).toEqual([true, 0]);
    expect(read.widths).toEqual([24, 24]);
    for (const off of read.off) expect(off).toBeLessThanOrEqual(0.5);
    expect(read.covered).toBe(false);
    expect(read.asidesOnSeam).toEqual([0, 0]);
  },
  15_000,
);

test("the dock gutter reveals its marks for hover, keyboard focus and a captured drag", async () => {
  await openDock(900, "open");
  expect(await page.evaluate(() => matchMedia("(hover: hover)").matches)).toBe(true);
  const measure = () =>
    page.evaluate(() => {
      const handle = document.querySelector(
        '[data-layout-split*=\'"route-dock"\'] [role="separator"]',
      )!;
      const bounds = handle.getBoundingClientRect();
      const left = bounds.left + 1;
      const right = bounds.right - 1;
      const y = bounds.top + bounds.height / 2;
      const hits = [left, right].map(
        (x) => document.elementFromPoint(x, y)?.closest('[role="separator"]') === handle,
      );
      return {
        left,
        right,
        y,
        hits,
        cursor: getComputedStyle(handle).cursor,
        focused: handle === document.activeElement,
        marks: [...handle.children].map((mark) => getComputedStyle(mark).visibility),
      };
    });
  const mouse = (
    type: "mouseMoved" | "mousePressed" | "mouseReleased",
    x: number,
    y: number,
    buttons = 0,
  ) =>
    page.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      buttons,
      button: type === "mouseMoved" && buttons === 0 ? "none" : "left",
      ...(type === "mouseMoved" ? {} : { clickCount: 1 }),
    });
  const tab = async () => {
    for (const type of ["keyDown", "keyUp"] as const)
      await page.send("Input.dispatchKeyEvent", {
        type,
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
  };
  const hidden = ["hidden", "hidden"];
  const visible = ["visible", "visible"];
  await mouse("mouseMoved", 0, 0);
  const { left, right, y } = await measure();
  expect(await measure()).toMatchObject({
    hits: [true, true],
    cursor: "col-resize",
    marks: hidden,
  });
  await tab();
  expect(await measure()).toMatchObject({ focused: true, marks: visible });
  await tab();
  expect(await measure()).toMatchObject({ focused: false, marks: hidden });
  await mouse("mouseMoved", right, y);
  await vi.waitFor(async () => expect((await measure()).marks).toEqual(visible));
  await mouse("mouseMoved", left, y);
  await mouse("mousePressed", left, y, 1);
  try {
    await mouse("mouseMoved", 20, y, 1);
    await vi.waitFor(
      async () => {
        const drag = await measure();
        expect(drag.marks).toEqual(visible);
        expect(drag.left).toBeLessThan(left);
        expect(drag.left).toBeGreaterThan(20);
      },
      { timeout: 5_000 },
    );
  } finally {
    await mouse("mouseReleased", 20, y);
  }
  expect((await measure()).marks).toEqual(hidden);
});
