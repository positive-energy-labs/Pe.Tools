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
  browser = await openBrowser({ mode: "headless" });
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

test("the narrow composer wraps its controls and keeps Send inside the box", async () => {
  const dimensions = await page.evaluate(() => {
    const box = document.querySelector(".dl-composer-box")!;
    const lead = box.querySelector("[data-composer-lead]")!.getBoundingClientRect();
    const send = box.querySelector('[aria-label="Send"]')!.getBoundingClientRect();
    return {
      leadTop: lead.top,
      sendTop: send.top,
      sendRight: send.right,
      right: box.getBoundingClientRect().right,
      paneWidth: box.closest('[data-slot="pane"]')!.getBoundingClientRect().width,
    };
  });
  expect(dimensions.paneWidth).toBe(248);
  expect(dimensions.sendRight).toBeLessThan(dimensions.right);
  expect(dimensions.sendTop).toBeGreaterThan(dimensions.leadTop);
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

test.each(["Left", "Right"])("the %s ear stays flush when folded and open", async (name) => {
  const measure = (label: string) =>
    page.evaluate((label) => {
      if (document.documentElement.hasAttribute("data-move")) return null;
      const ear = document.querySelector(`[aria-label="${label}"]`);
      const pane = ear?.closest('[data-slot="pane"]');
      if (!ear || !pane) return null;
      const mark = ear.querySelector("[data-ear-mark]")!.getBoundingClientRect();
      const bounds = pane.getBoundingClientRect();
      return {
        top: mark.top - bounds.top,
        edge:
          ear.getAttribute("data-ear") === "start"
            ? mark.left - bounds.left
            : bounds.right - mark.right,
        width: mark.width,
        height: mark.height,
      };
    }, label);
  const open = await measure(`Fold ${name}`);
  expect(open).toMatchObject({ top: 0, edge: 0 });
  expect(await gestures(page).click({ role: "button", name: `Fold ${name}` })).toMatchObject({
    outcome: "done",
  });
  await vi.waitFor(async () => expect(await measure(`Expand ${name}`)).toEqual(open));
  expect(await gestures(page).click({ role: "button", name: `Expand ${name}` })).toMatchObject({
    outcome: "done",
  });
  await vi.waitFor(async () => expect(await measure(`Fold ${name}`)).toEqual(open));
});

const dockCases = [526, 900, 1440].flatMap((width) =>
  (["open", "folded"] as const).map((mode) => ({ width, mode })),
);

async function openDock(width: number, mode: "open" | "folded") {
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
        const ears = own("[data-ear]").map(box);
        return {
          id,
          seam,
          panes,
          ears,
          intersects: !!seam && [...panes, ...ears].some((bounds) => overlaps(seam, bounds)),
          gutter: parseFloat(getComputedStyle(split).getPropertyValue("--gutter")),
        };
      });
    });
    const [dock, threads] = geometry;
    expect(
      geometry.map(({ intersects }) => intersects),
      JSON.stringify(geometry),
    ).toEqual([false, false]);
    expect(threads!.seam).toBeNull();
    if (mode === "folded") {
      expect(dock!.seam).toBeNull();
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

test("the dock gutter reveals its marks for hover, keyboard focus and a captured drag", async () => {
  await openDock(900, "open");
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
  expect((await measure()).marks).toEqual(visible);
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
