import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, afterEach, expect, test } from "vite-plus/test";
import {
  attachBrowser,
  gestures,
  openBrowser,
  type BrowserPage,
  type BrowserSession,
  type GesturePage,
} from "../src/index.ts";
import { MISPLACED_NEXT } from "../src/guide.ts";
import { fixtureServer } from "./fixtures/server.ts";

let server: Awaited<ReturnType<typeof fixtureServer>>;
let browser: BrowserSession;
let page: BrowserPage;

const ready = (of: BrowserPage, path: string) =>
  expect
    .poll(() => of.evaluate(() => [location.pathname, document.readyState]))
    .toEqual([path, "complete"]);
const pressPage = async () => {
  const opened = await browser.page({ create: true, url: `${server.url}/press` });
  await ready(opened, "/press");
  return opened;
};

beforeAll(async () => {
  server = await fixtureServer();
  browser = await openBrowser({ mode: "headless" });
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});
beforeEach(async () => {
  page = await pressPage();
});
afterEach(async () => {
  await page.close();
});

const log = () => page.evaluate(() => document.getElementById("log")!.textContent);
const focused = () => page.evaluate(() => document.activeElement?.id ?? "");
const slide = (under: "discard" | "frame") =>
  page.evaluate((id) => {
    document.getElementById("column")!.dataset.under = id;
    return true;
  }, under);
const before = (type: string, act: () => Promise<unknown>, on: BrowserPage = page): GesturePage => {
  let acted = false;
  return {
    evaluate: on.evaluate,
    send: (async (method: string, params: { type?: string }) => {
      if (!acted && method === "Input.dispatchMouseEvent" && params.type === type) {
        acted = true;
        await act();
      }
      return on.sendRaw(method, params);
    }) as GesturePage["send"],
  };
};
const stopped = {
  outcome: "blocked",
  reason: "covered",
  hit: expect.stringContaining("Discard"),
};
const person = async (id: string) => {
  const point = await page.evaluate((id) => {
    const box = document.getElementById(id)!.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, id);
  for (const type of ["mousePressed", "mouseReleased"] as const)
    await page.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
};
const PRESSED = "discard pointerdown;discard mousedown;discard click;";

test("a click in a tab that wakes and moves its layout presses the target where it now is", async () => {
  const other = await pressPage();
  await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("hidden");
  await page.evaluate(() => {
    document.getElementById("column")!.dataset.wakes = "1";
    return true;
  });
  const waking = before("mouseMoved", () => other.close());
  expect(await gestures(waking).click({ role: "button", name: "Keep" })).toMatchObject({
    outcome: "done",
  });
  expect(await log()).toBe("keep;");
});

test("a press that would land on another control is stopped before that control reacts", async () => {
  const moving = before("mousePressed", () => slide("discard"));
  expect(await gestures(moving).click({ role: "button", name: "Keep" })).toMatchObject(stopped);
  expect(await log()).toBe("");
  expect(await focused()).not.toBe("discard");
  await person("discard");
  expect(await log(), "a later press by the person goes through").toBe(PRESSED);
});

test("a press that goes into an embedded frame is misplaced, never done", async () => {
  const moving = before("mousePressed", () => slide("frame"));
  expect(await gestures(moving).click({ role: "button", name: "Keep" })).toMatchObject({
    outcome: "misplaced",
    wanted: "button Keep",
    hit: expect.stringContaining("iframe"),
    next: MISPLACED_NEXT,
  });
  expect(await log()).toBe("frame;");
});

test("a click aimed at an embedded frame reaches the control inside it", async () => {
  expect(await gestures(page).click("#frame")).toMatchObject({ outcome: "done" });
  await expect.poll(log).toBe("frame;");
});

test("a target replaced by its own press is done", async () => {
  const g = gestures(page);
  expect(await g.click("#clicked-away")).toMatchObject({ outcome: "done" });
  expect(await g.click("#pressed-away")).toMatchObject({ outcome: "done" });
  expect(await log()).toBe("clicked-away;pressed-away;");
});

test("controls that react to the press itself, labels, shadow DOM and native selects all press", async () => {
  const g = gestures(page);
  for (const id of ["#labelled", "#label", "#host", "#native"])
    expect(await g.click(id), id).toMatchObject({ outcome: "done" });
  expect(await log()).toBe("labelled;labelled;shadow;native;");
  await g.press("Escape");
  expect(await g.click("#opens-menu")).toMatchObject({ outcome: "done" });
  expect(await log()).toContain("menu;");
});

test("a control covered by its own label can be pressed", async () => {
  expect(await gestures(page).click("#covered")).toMatchObject({ outcome: "done" });
  expect(await log()).toBe("covered;");
});

test("a click whose handler opens a dialog itself is done once the dialog is answered", async () => {
  await page.send("Page.enable");
  const stop = page.subscribe(({ method }) => {
    if (method === "Page.javascriptDialogOpening")
      void page.send("Page.handleJavaScriptDialog", { accept: true });
  });
  expect(await gestures(page).click("#alerts")).toMatchObject({ outcome: "done" });
  stop();
});

test("a press that fails partway leaves no guard behind", async () => {
  await slide("discard");
  const failing = before("mousePressed", () => Promise.reject(new Error("refused")));
  await expect(gestures(failing).click("#keep")).rejects.toThrow("refused");
  expect(await page.evaluate(() => "pePress" in globalThis)).toBe(false);
  await person("discard");
  expect(await log()).toBe(PRESSED);
});

test("a dropped connection leaves a guard that ends by itself", async () => {
  const dropped = await attachBrowser({ endpoint: browser.info.endpoint, direct: true });
  const driven = await dropped.page({ targetId: page.targetId });
  const cut = before(
    "mousePressed",
    async () => {
      await slide("discard");
      await dropped.disconnect();
    },
    driven,
  );
  await expect(gestures(cut).click("#keep")).rejects.toThrow();
  await person("discard");
  expect(await log(), "the guard still stands").toBe("");
  await expect
    .poll(async () => (await person("discard"), log()), { interval: 500, timeout: 5_000 })
    .toBe(PRESSED);
});

test("two overlapping clicks both press, and leave no guard behind", async () => {
  const inside = before("mousePressed", async () => {
    await slide("discard");
    expect(await gestures(page).click("#discard")).toMatchObject({ outcome: "done" });
    await page.evaluate(() => delete document.getElementById("column")!.dataset.under);
  });
  expect(await gestures(inside).click("#keep")).toMatchObject({ outcome: "done" });
  expect(await log()).toBe(`${PRESSED}keep;`);
  expect(await page.evaluate(() => "pePress" in window)).toBe(false);
  await person("discard");
  expect(await log()).toBe(`${PRESSED}keep;${PRESSED}`);
});

test("a finished press leaves the page to the person", async () => {
  expect(await gestures(page).click("#keep")).toMatchObject({ outcome: "done" });
  await person("discard");
  expect(await log()).toBe(`keep;${PRESSED}`);
});

test("a press that leaves the page or closes the tab is done and leaves no guard behind", async () => {
  expect(await gestures(page).click("#leaves")).toMatchObject({ outcome: "done" });
  await ready(page, "/gestures");
  await person("enabled");
  await expect.poll(log).toBe("enabled;");

  await page.send("Page.navigate", { url: `${server.url}/press` });
  await ready(page, "/press");
  expect(await gestures(page).click("#opens")).toMatchObject({ outcome: "done" });
  const popup = async () =>
    (await browser.targets()).find(
      ({ id, url }) => id !== page.targetId && url === `${server.url}/press`,
    );
  await expect.poll(popup).toBeTruthy();
  const closing = await browser.page({ targetId: (await popup())!.id });
  await ready(closing, "/press");
  expect(await gestures(closing).click("#closes")).toMatchObject({ outcome: "done" });
  await expect
    .poll(async () => (await browser.targets()).some(({ id }) => id === closing.targetId))
    .toBe(false);
});

test.each([
  ["while the release is on its way", false],
  ["before the release is sent", true],
])("a press that closes its own tab %s is done", async (_, waits) => {
  expect(await gestures(page).click("#opens")).toMatchObject({ outcome: "done" });
  const others = async () =>
    (await browser.targets()).filter(
      ({ id, url }) => id !== page.targetId && url === `${server.url}/press`,
    );
  await expect.poll(others).toHaveLength(1);
  const closing = await browser.page({ targetId: (await others())[0]!.id });
  await ready(closing, "/press");
  await closing.evaluate(() => {
    document.getElementById("keep")!.addEventListener("pointerdown", () => {
      window.opener.addEventListener("close-popup", () => window.close(), { once: true });
    });
    return true;
  });
  const gone = () => expect.poll(others).toHaveLength(0);
  const pressing = before(
    "mouseReleased",
    async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("close-popup")));
      if (waits) await gone();
    },
    closing,
  );
  expect(await gestures(pressing).click("#keep")).toMatchObject({ outcome: "done" });
  await gone();
});

test("losing the tab before the press is sent fails", async () => {
  const closing = await pressPage();
  const early = before("mousePressed", () => closing.close(), closing);
  await expect(gestures(early).click("#keep")).rejects.toMatchObject({ code: "TargetDetached" });
});

test("a press whose browser is lost before the release fails", async () => {
  const lost = await openBrowser({ mode: "headless", direct: true });
  try {
    const last = await lost.page({ create: true, url: `${server.url}/press` });
    await ready(last, "/press");
    const dying = before(
      "mouseReleased",
      async () => process.kill(lost.info.pid!, "SIGKILL"),
      last,
    );
    await expect(gestures(dying).click("#keep")).rejects.toMatchObject({
      message: expect.stringMatching(/^CDP (transport disconnected|client is closed)$/),
      method: "Input.dispatchMouseEvent",
    });
  } finally {
    await lost.close();
  }
});

test("a stopped press still closes an open popover", async () => {
  const open = () =>
    page.evaluate(() => document.getElementById("notes")!.matches(":popover-open"));
  await page.evaluate(() => {
    document.getElementById("notes")!.showPopover();
    return true;
  });
  const moving = before("mousePressed", () => slide("discard"));
  expect(await gestures(moving).click("#keep")).toMatchObject(stopped);
  expect(await log()).toBe("");
  expect(await open()).toBe(false);
});

test.each([
  ["#asks-later", "mouseReleased"],
  ["#asks-on-press", "mousePressed"],
])("a dialog opened just after the press on %s stays the caller's to answer", async (id, type) => {
  await page.send("Page.enable");
  const opened = new Promise<void>((done) => {
    const stop = page.subscribe(({ method }) => {
      if (method !== "Page.javascriptDialogOpening") return;
      stop();
      done();
    });
  });
  const slow: GesturePage = {
    evaluate: page.evaluate,
    send: (async (method: string, params: { type?: string }) => {
      const sent = await page.sendRaw(method, params);
      if (params?.type === type) await opened;
      return sent;
    }) as GesturePage["send"],
  };
  const click = gestures(slow).click(id);
  const first = await Promise.race([
    click,
    opened.then(() => new Promise((done) => setTimeout(() => done("held"), 3_000))),
  ]);
  await page.send("Page.handleJavaScriptDialog", { accept: true });
  await click;
  expect(first).toMatchObject({ outcome: "done" });
});

test("a control that renames itself on hover is the one that is pressed", async () => {
  expect(await gestures(page).click({ role: "button", name: "Following" })).toMatchObject({
    outcome: "done",
  });
  expect(await log()).toBe("follow;");
});

test("another control that takes the name on hover is not pressed instead", async () => {
  await page.evaluate(() => {
    document.getElementById("follow")!.addEventListener("pointerenter", () => {
      document.getElementById("twin")!.textContent = "Following";
    });
    return true;
  });
  await gestures(page).click({ role: "button", name: "Following" });
  expect(await log()).toBe("follow;");
});

test("a menu opened by the press in a tab that stays hidden is done", async () => {
  const other = await pressPage();
  try {
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("hidden");
    expect(await gestures(page).click("#opens-menu")).toMatchObject({ outcome: "done" });
    expect(await page.evaluate(() => document.visibilityState)).toBe("hidden");
    expect(await log()).toBe("menu;");
  } finally {
    await other.close();
  }
});

test("a press that arrives after the guard has ended is not called misplaced", async () => {
  const late = before("mousePressed", () => new Promise((done) => setTimeout(done, 2_200)));
  expect(await gestures(late).click("#opens-menu")).toMatchObject({ outcome: "done" });
  expect(await log()).toBe("menu;");
});

test("a dialog a frame opens just after the press stays the caller's to answer", async () => {
  await page.send("Page.enable");
  await page.evaluate(() => {
    const frame = document.getElementById("frame") as HTMLIFrameElement;
    return new Promise<boolean>((done) => {
      frame.addEventListener("load", () => done(true));
      frame.src = "/press-frame-asks";
    });
  });
  const opened = new Promise<void>((done) => {
    const stop = page.subscribe(({ method }) => {
      if (method !== "Page.javascriptDialogOpening") return;
      stop();
      done();
    });
  });
  const slow: GesturePage = {
    evaluate: page.evaluate,
    send: (async (method: string, params: { type?: string }) => {
      const sent = await page.sendRaw(method, params);
      if (params?.type === "mousePressed") await opened;
      return sent;
    }) as GesturePage["send"],
  };
  const click = gestures(slow).click("#frame");
  const first = await Promise.race([
    click,
    opened.then(() => new Promise((done) => setTimeout(() => done("held"), 3_000))),
  ]);
  await page.send("Page.handleJavaScriptDialog", { accept: true });
  await click;
  expect(first).toMatchObject({ outcome: "done" });
});

test("a download whose click went nowhere or elsewhere fails at once with the click's answer", async () => {
  const downloadDir = await mkdtemp(join(tmpdir(), "pe-download-click-"));
  const options = { downloadDir, timeoutMs: 2_000 };
  try {
    const moving = before("mousePressed", () => slide("frame"));
    await expect(
      page.download(() => gestures(moving).click("#keep"), options),
    ).rejects.toMatchObject({
      code: "GestureBlocked",
      message: expect.stringMatching(/misplaced.*iframe/),
      outcome: "unknown",
      data: { outcome: "misplaced", next: MISPLACED_NEXT },
    });
    await page.evaluate(() => {
      document.body.innerHTML = `<div style="position:relative;width:300px;height:60px">
        <a id="file" href="/download" style="display:block;height:60px">File</a>
        <div id="tip" style="position:absolute;inset:0">Covering tip</div></div>`;
      return true;
    });
    await expect(page.download(() => gestures(page).click("#file"), options)).rejects.toMatchObject(
      {
        code: "GestureBlocked",
        message: 'Download click blocked (covered), hit div#tip "Covering tip"',
        outcome: "not-sent",
        data: { outcome: "blocked", reason: "covered" },
      },
    );
  } finally {
    await rm(downloadDir, { recursive: true, force: true });
  }
});

test("choosing an option sends one real change, whatever lies between", async () => {
  await page.evaluate(() => {
    const list = document.createElement("select");
    list.setAttribute("aria-label", "Room");
    list.innerHTML =
      '<option value="" disabled selected>Pick</option><option value="a">Kiosk</option><option value="x" disabled>Taken</option><optgroup label="Upstairs"><option value="b">Kitchen</option></optgroup><option value="c">Hall</option>';
    const changes: string[] = [];
    list.addEventListener("change", (event) => {
      changes.push(`${list.value}:${event.isTrusted}`);
      list.title = changes.join();
    });
    document.querySelector("main")!.prepend(list);
    return true;
  });
  const g = gestures(page);
  const room = { role: "combobox", name: "Room" };
  const changes = () => page.evaluate(() => document.querySelector("select")!.title);
  expect(await g.choose(room, "x")).toMatchObject({ outcome: "blocked", reason: "absent" });
  expect(await changes()).toBe("");
  for (const value of ["b", "c", "a"])
    expect(await g.choose(room, value)).toMatchObject({ outcome: "done" });
  expect(await changes()).toBe("b:true,c:true,a:true");
});
