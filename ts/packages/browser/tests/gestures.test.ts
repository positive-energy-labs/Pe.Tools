import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { gestures, openBrowser, type BrowserPage, type BrowserSession } from "../src/index.ts";
import { fixtureServer } from "./fixtures/server.ts";

let server: Awaited<ReturnType<typeof fixtureServer>>;
let browser: BrowserSession;
let page: BrowserPage;
const log = () => page.evaluate(() => document.getElementById("log")!.textContent);

beforeAll(async () => {
  server = await fixtureServer();
  browser = await openBrowser({ mode: "headless" });
  page = await browser.page({ url: `${server.url}/gestures` });
  await page.send("Runtime.enable");
  for (let end = Date.now() + 10_000; ; ) {
    if (
      await page.evaluate(
        () => document.readyState === "complete" && !!document.getElementById("log"),
      )
    )
      break;
    if (Date.now() > end) throw new Error("gestures fixture never loaded");
    await new Promise((done) => setTimeout(done, 50));
  }
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

test("gestures press only what a person could press and read typing back", async () => {
  const g = gestures(page);

  const enabled = await g.click({ role: "button", name: "Enabled action" });
  expect(enabled).toMatchObject({ outcome: "done", url: `${server.url}/gestures` });
  expect(await log()).toBe("enabled;");

  expect(await g.click({ name: "Disabled action" })).toMatchObject({
    outcome: "blocked",
    reason: "disabled",
  });
  expect(await log(), "a blocked press must not reach the handler").toBe("enabled;");

  expect(await g.click("#under")).toMatchObject({
    outcome: "blocked",
    reason: "covered",
    hit: "span#overlay",
  });
  expect(await log()).toBe("enabled;");

  expect(
    await g.click({ role: "button", name: "Scoped action", within: '[aria-label="Pane"]' }),
  ).toMatchObject({ outcome: "done" });
  expect(await log()).toBe("enabled;scoped;");
});

test("a mismatch reports counts and never the typed text or the field's content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-gesture-trace-"));
  const trace = join(dir, "trace.jsonl");
  const secret = "Marker-7f3a-secret";
  try {
    const g = gestures(page, { trace });
    const doubling = { role: "textbox", name: "Doubling" };
    const result = await g.type(doubling, secret);
    expect(result).toEqual({
      outcome: "mismatch",
      had: 0,
      typed: secret.length,
      has: secret.length + 1,
      url: `${server.url}/gestures`,
    });
    const traced = await readFile(trace, "utf8");
    expect(traced).toContain('"mismatch"');
    for (const written of [JSON.stringify(result), traced]) {
      expect(written).not.toContain(secret);
      expect(written).not.toContain("7f3a");
    }
    expect(await g.type(doubling, "Duct", { replace: true })).toMatchObject({ outcome: "done" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("type --replace swaps the whole content of every kind of field, and append stays the default", async () => {
  await page.evaluate(() => {
    const box = document.createElement("div");
    box.innerHTML = `<input id=r1 value="old text"><input id=r2 type=password value=old><input id=r3 type=number value=12>
      <textarea id=r4>old\nlines</textarea><div id=r5 contenteditable><b>old</b><p>rich</p></div><div id=r6 contenteditable><br></div>`;
    document.body.append(box);
    return true;
  });
  const g = gestures(page);
  const holds = (id: string) =>
    page.evaluate((css) => {
      const e = document.querySelector<HTMLInputElement>(css)!;
      return e.value ?? e.innerText;
    }, id);
  for (const [id, text] of [
    ["#r1", "new"],
    ["#r2", "new"],
    ["#r3", "345"],
    ["#r4", "two\nlines"],
    ["#r5", "plain words"],
    ["#r6", "first words"],
  ] as const) {
    expect(await g.type(id, text, { replace: true }), id).toMatchObject({ outcome: "done" });
    expect((await holds(id)).trim(), id).toBe(text);
  }
  expect(await g.type("#r1", " more")).toMatchObject({ outcome: "done" });
  expect(await holds("#r1")).toBe("new more");
  expect(await g.type("#r6", " more")).toMatchObject({ outcome: "done" });
  expect(await g.type("#r1", "", { replace: true })).toMatchObject({ outcome: "done" });
  expect(await holds("#r1")).toBe("");
});

test("upload fills visible, labelled and hidden file inputs and says what they hold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-upload-"));
  const files = [join(dir, "one.pdf"), join(dir, "two.pdf")];
  const upload = await browser.page({ url: `${server.url}/` });
  try {
    for (const file of files) await writeFile(file, "x");
    const g = gestures(upload);
    expect(await g.upload("#upload", [files[0]!])).toEqual({
      files: ["one.pdf"],
      count: 1,
      url: `${server.url}/`,
    });
    expect(await upload.evaluate(() => document.getElementById("file-result")!.textContent)).toBe(
      "one.pdf",
    );
    await expect(g.upload("#upload", files)).rejects.toThrow("one file at a time");
    await expect(g.upload("#name", [files[0]!])).rejects.toMatchObject({ code: "NotFileInput" });
    await upload.evaluate(() => {
      const label = document.createElement("label");
      label.innerHTML = "Attach drawings <input type=file id=many multiple hidden>";
      const eats = document.createElement("input");
      eats.type = "file";
      eats.id = "eats";
      eats.onchange = () => (eats.value = "");
      document.body.append(label, eats);
      return true;
    });
    expect(await g.upload({ name: "Attach drawings" }, files)).toMatchObject({
      files: ["one.pdf", "two.pdf"],
      count: 2,
    });
    expect(await g.upload("#eats", [files[0]!])).toMatchObject({ files: [], count: 0 });
  } finally {
    await upload.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a headless page behind another comes forward for its picture, so the browser draws one", async () => {
  const front = await browser.page({ url: `${server.url}/gestures` });
  const shown = () => page.evaluate(() => document.visibilityState);
  try {
    await expect.poll(shown).toBe("hidden");
    const { data } = await page.send("Page.captureScreenshot", { format: "png" });
    expect(data.length).toBeGreaterThan(1000);
    expect(await shown()).toBe("visible");
  } finally {
    await front.close();
  }
});
