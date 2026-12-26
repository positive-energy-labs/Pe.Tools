import { gestures, openBrowser } from "@pe/browser";
import type { CellLike } from "@pe/host-contracts/agent";
import { subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { bootHost, DOC_KEY, jsonReply, rawHttp } from "./action-host.ts";

const examples = resolve(import.meta.dirname, "../../../../examples/pods");
const shots = process.env.PE_POD_FIELD_SHOTS ?? join(tmpdir(), "pe-pod-field");
const P1 = "aaaaaaaa-1111-2222-3333-444444444444-0000a001";
const number = { kind: "number" };
const manifest = {
  schemaVersion: 2,
  id: "fields",
  name: "Fields",
  version: "1.0.0",
  entrypoints: [],
  cells: {
    limit: { home: "setting", label: "Max limit", default: 5, domain: number },
    friction: { home: "setting", label: "Friction", default: 5, domain: number },
    spare: { home: "setting", label: "Spare", default: 5, domain: number },
    size: { home: "work", per: "subject", label: "Size", domain: number },
    other: { home: "work", per: "subject", label: "Other", domain: number },
    run: {
      home: "work",
      per: "subject",
      label: "Run",
      domain: {
        kind: "value",
        shape: {
          type: "object",
          properties: { length: { type: "string" }, amps: { type: "string" } },
        },
      },
    },
    note: { home: "work", label: "Note", domain: { kind: "text", shape: { type: "string" } } },
  },
};
const page = `<!doctype html>
<meta charset="utf-8">
<title>Fields</title>
<link rel="stylesheet" href="/pages/pe.css">
<script src="/pages/pe.js"></script>
<p><input id="limit"> <span id="limit-says"></span></p>
<p><input id="size"> <span id="size-says"></span></p>
<p><input id="length"> <span id="length-says"></span></p>
<p><textarea id="note" rows="4"></textarea> <span id="note-says"></span></p>
<p id="react"></p>
<button id="away">Away</button> <button id="save">Save size</button>
<script type="module">
await pe.uiReady;
const { h, createRoot, useState } = pe.ui;
const at = (id) => document.getElementById(id);
const shown = {
  limit: (cells) => cells.field("limit"),
  size: (cells) => cells.field("size", "${P1}", { label: "Size of Pipe 1" }),
  length: (cells) => cells.field("run", "${P1}", { label: "Length", part: "length" }),
  note: (cells) => cells.field("note"),
};
let again = () => {};
const draw = (cells) => {
  for (const [id, fieldOf] of Object.entries(shown)) {
    const { text, says } = fieldOf(cells);
    if (at(id).value !== (text ?? "")) at(id).value = text;
    at(id + "-says").textContent = says;
  }
  again({});
};
const cells = window.cells = await pe.cells(draw);
for (const [id, fieldOf] of Object.entries(shown)) {
  const field = fieldOf(cells);
  at(id).oninput = () => field.type(at(id).value);
  at(id).onkeydown = at(id).onblur = field.save;
}
at("save").onclick = () => shown.size(cells).save();
function Friction() {
  again = useState()[1];
  const field = cells.field("friction");
  return h("label", null, h("input", {
    id: "friction", value: field.text ?? "",
    onChange: (event) => { field.type(event.target.value); again({}); },
    onKeyDown: field.save, onBlur: field.save,
  }), h("span", { id: "friction-says" }, field.says));
}
createRoot(at("react")).render(h(Friction));
</script>`;

async function world(
  pod: string,
  fill: (folder: string) => void,
  answers: Record<string, unknown> = {},
) {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-pod-field-"));
  const folder = join(isolatedRoot, "user-home", "Pods", pod);
  mkdirSync(folder, { recursive: true });
  fill(folder);
  const host = await bootHost({
    isolatedRoot,
    webRoot: webClient,
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "thr-field",
          turn: "turn-field",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
    exchange: (_session, request) => {
      const { requestId = randomUUID(), key, target } = JSON.parse(request.body || "{}");
      if (key in answers)
        return jsonReply({ requestId, key, verdict: "ok", ranOn: target, result: answers[key] });
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  const browser = await openBrowser({ mode: "headless" });
  const tab = await browser.page();
  await tab.send("Page.enable");
  await tab.send("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(tab);
  const inPage = async <T = any>(run: string) =>
    JSON.parse(
      await tab.evaluate(
        async (body) =>
          JSON.stringify(
            (await new Function("win", "doc", `return (async () => ${body})()`)(
              document.querySelector("iframe")?.contentWindow,
              document.querySelector("iframe")?.contentDocument,
            )) ?? null,
          ),
        run,
      ),
    ) as T;

  const pea = { authorization: "Bearer pea-bearer", "content-type": "application/json" };
  const settingsFile = `settings?file=${encodeURIComponent(`user/Settings/${pod}.json`)}`;
  const modelWork = `${pod}?target=${encodeURIComponent(DOC_KEY)}`;
  const work = async (state: string) =>
    JSON.parse((await rawHttp(`${host.baseUrl}/pe/route-state/${state}`, { headers: pea })).text);
  const peaSets = async (state: string, target: object, value: unknown) => {
    const { handle } = await work(state);
    const staged = await rawHttp(`${host.baseUrl}/pe/cells/edit`, {
      method: "POST",
      headers: pea,
      body: JSON.stringify({
        product: pod,
        edits: [{ target, value }],
        seen: [handle],
        meta: { surface: { kind: "route", id: pod }, gestureId: randomUUID() },
      }),
    });
    expect(JSON.parse(staged.text)).toMatchObject({ ok: true });
  };
  const subject = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(P1) });
  const values = (read: () => Promise<CellLike | undefined>) => ({
    stored: async () => (await read())?.edit?.value ?? null,
    proposed: async () => (await read())?.suggestion?.value ?? null,
  });
  const setting = (name: string) => ({
    pea: (value: unknown) =>
      peaSets(settingsFile, { at: "setting", tier: "user", owner: pod, path: [name] }, value),
    ...values(async () => (await work(settingsFile)).doc.fields[`/${name}`]),
  });
  const cell = (name: string, per = true) => ({
    pea: (value: unknown) =>
      peaSets(modelWork, { at: "cell", product: pod, cell: name, ...(per && { subject }) }, value),
    ...values(async () => {
      const kept = (await work(modelWork)).doc[name];
      return per ? kept?.[subject] : kept;
    }),
  });

  const held: string[] = [];
  let holding = /^$/;
  const resume = (requestId: string) =>
    tab.send("Fetch.continueRequest", { requestId }).catch(() => {});
  tab.subscribe(({ method, params }) => {
    if (method !== "Fetch.requestPaused") return;
    const { requestId, request } = params as { requestId: string; request: { url: string } };
    if (holding.test(request.url)) held.push(requestId);
    else void resume(requestId);
  });
  await tab.send("Fetch.enable", {
    patterns: ["*/pe/route-state/*", "*/pe/cells/edit*"].map((urlPattern) => ({ urlPattern })),
  });
  const hold = (urls: RegExp) => {
    holding = urls;
  };
  const letGo = async () => {
    for (const requestId of held.splice(0)) await resume(requestId);
  };
  const flow = async () => {
    holding = /^$/;
    await letGo();
  };
  await tab.send("Network.enable");
  let sent = 0;
  let answered = 0;
  const saves = new Set<string>();
  tab.subscribe(({ method, params }) => {
    const { requestId, request } = params as { requestId: string; request?: { url: string } };
    if (method === "Network.requestWillBeSent" && request!.url.includes("/pe/cells/edit")) {
      sent++;
      saves.add(requestId);
    }
    if (method === "Network.responseReceived" && saves.has(requestId)) answered++;
  });

  return {
    host,
    tab,
    input,
    inPage,
    setting,
    cell,
    held,
    hold,
    letGo,
    flow,
    sent: () => sent,
    answered: () => answered,
    open: (slug: string) =>
      tab.send("Page.navigate", {
        url: `${host.baseUrl}/pages/${slug}/?target=${encodeURIComponent(DOC_KEY)}`,
      }),
    close: async () => {
      await browser.close();
      await host.close();
    },
  };
}
const READS = /\/pe\/route-state\//;
const SAVES = /\/pe\/cells\/edit/;

async function fieldsPage() {
  const at = await world("fields", (folder) => {
    writeFileSync(join(folder, "pod.json"), JSON.stringify(manifest));
    mkdirSync(join(folder, "pages", "all"), { recursive: true });
    writeFileSync(join(folder, "pages", "all", "index.html"), page);
  });
  const { input, inPage, tab } = at;
  const value = (id: string) => inPage<string>(`doc?.querySelector("#${id}")?.value ?? null`);
  const says = (id: string) =>
    inPage<string>(`doc?.querySelector("#${id}-says")?.textContent ?? null`);
  const focus = (id: string) =>
    inPage(`{ const box = doc.querySelector("#${id}"); box.focus(); box.select?.(); }`);
  const type = async (id: string, text: string) => {
    await focus(id);
    await input.press("Backspace");
    for (const key of text) await input.press(key);
    await expect.poll(() => value(id)).toBe(text);
  };
  const away = () => focus("away");
  const idle = () => inPage(`win.cells.undo && win.cells.refresh()`);
  const open = async () => {
    await tab.send("Page.navigate", { url: "about:blank" });
    await at.open("fields--all");
    await expect.poll(() => value("friction"), { timeout: 30_000 }).not.toBe(null);
    await expect.poll(() => inPage(`!!win.cells`)).toBe(true);
  };
  return { ...at, value, says, focus, type, away, idle, open };
}

test.each(["limit", "friction", "size", "length"])(
  "Chromium: the typed %s keeps its text, says when Pea changed it, and saves over Pea only on Enter",
  async (wanted) => {
    const at = await fieldsPage();
    const {
      input,
      inPage,
      setting,
      cell,
      held,
      hold,
      letGo,
      flow,
      sent,
      answered,
      value,
      says,
      focus,
      type,
      away,
      idle,
      open,
    } = at;
    const length = cell("run");
    const amps = (value: string | undefined, kept: string | undefined) =>
      length.pea({ ...(kept && { length: kept }), ...(value && { amps: value }) });
    const kinds = [
      { id: "limit", label: "Max limit", ...setting("limit"), beside: setting("spare").pea },
      { id: "friction", label: "Friction", ...setting("friction"), beside: setting("spare").pea },
      { id: "size", label: "Size of Pipe 1", ...cell("size"), beside: cell("other").pea },
      {
        id: "length",
        label: "Length",
        pea: (value: number) => length.pea({ length: String(value) }),
        stored: async () => Number(((await length.stored()) as { length: string } | null)?.length),
        proposed: async () =>
          Number(((await length.proposed()) as { length: string } | null)?.length),
        beside: async (value: unknown) =>
          amps(String(value), ((await length.stored()) as { length?: string } | null)?.length),
      },
    ];
    try {
      await open();
      const { id, label, pea, stored, proposed, beside } = kinds.find(
        (kind) => kind.id === wanted,
      )!;
      const other = id === "limit" ? "size" : "limit";
      const message = `${label} changed to 9 while you were typing. Press Enter again to save 7.`;

      await type(id, "7");
      hold(READS);
      await pea(9);
      await expect.poll(() => held.length).toBeGreaterThan(0);
      const before = answered();
      await input.press("Enter");
      await expect.poll(answered).toBe(before + 1);
      expect(await says(id)).toBe("");
      await letGo();
      await flow();
      await expect.poll(() => says(id)).toBe(message);
      expect(await value(id)).toBe("7");
      expect(await proposed()).toBe(9);

      await type(other, "3");
      expect(await value(id)).toBe("7");
      expect(await says(id)).toBe(message);
      await away();
      await expect.poll(() => value(other)).toBe("3");
      await idle();

      const quiet = sent();
      await focus(id);
      await away();
      await idle();
      expect(await proposed()).toBe(9);
      expect(await value(id)).toBe("7");
      expect(sent()).toBe(quiet);
      await focus(id);
      await input.press("Enter");
      await expect.poll(stored).toBe(7);
      await expect.poll(() => says(id)).toBe("");

      await type(id, "6");
      hold(SAVES);
      await input.press("Enter");
      await expect.poll(() => held.length).toBe(1);
      await pea(9);
      await expect
        .poll(() =>
          inPage(
            `JSON.stringify([win.cells.get("${id === "length" ? "run" : id}"), win.cells.elements("size"), win.cells.elements("run")])`,
          ),
        )
        .toContain("9");
      await letGo();
      await flow();
      await expect
        .poll(() => says(id))
        .toBe(`${label} changed to 9 while you were typing. Press Enter again to save 6.`);
      expect(await value(id)).toBe("6");
      expect(await proposed()).toBe(9);
      await input.press("Enter");
      await expect.poll(stored).toBe(6);

      await type(id, "4");
      hold(SAVES);
      const once = sent();
      await input.press("Enter");
      await expect.poll(() => held.length).toBe(1);
      await away();
      await letGo();
      await flow();
      await expect.poll(stored).toBe(4);
      await idle();
      expect(sent()).toBe(once + 1);
      expect(await says(id)).toBe("");

      await type(id, "2");
      hold(SAVES);
      await input.press("Enter");
      await expect.poll(() => held.length).toBe(1);
      await beside(21);
      await letGo();
      await expect.poll(() => held.length).toBe(1);
      expect(await says(id)).toBe("");
      await letGo();
      await flow();
      await expect.poll(stored).toBe(2);
      await expect.poll(() => value(id)).toBe("2");
      expect(await says(id)).toBe("");

      if (id === "length")
        expect(await inPage(`win.cells.set("run", { length: "2", amps: "30" }, "${P1}")`)).toEqual({
          ok: true,
        });
      await type(id, "8");
      hold(SAVES);
      const twice = sent();
      await input.press("Enter");
      for (const next of [31, 32]) {
        await expect.poll(() => held.length).toBe(1);
        await beside(next);
        await letGo();
      }
      await expect.poll(() => says(id)).toMatch(/^Its draft moved to r\d+ after you read r\d+$/);
      await flow();
      expect(await value(id)).toBe("8");
      expect(await stored()).toBe(2);
      expect(sent()).toBe(twice + 2);
      await away();
      await idle();
      expect(sent()).toBe(twice + 2);
      if (id === "length")
        expect(await inPage(`win.cells.get("run", "${P1}")`)).toEqual({
          value: { length: "2", amps: "30" },
          by: "human",
          suggestion: { value: { length: "2", amps: "32" }, by: "pea" },
        });
      await focus(id);
      await input.press("Enter");
      await expect.poll(stored).toBe(8);
      if (id === "length") expect(await length.stored()).toEqual({ length: "8", amps: "30" });
    } finally {
      await at.close();
    }
  },
  120_000,
);

test("Chromium: in a textarea Enter is a new line and Ctrl+Enter saves after the message", async () => {
  const at = await fieldsPage();
  const { input, inPage, cell, value, says, focus, type, away, idle, open } = at;
  try {
    await open();
    const note = cell("note", false);
    await type("note", "Low");
    await input.press("Enter");
    await input.press("x");
    await expect.poll(() => value("note")).toBe("Low\nx");
    expect(await note.stored()).toBe(null);
    await away();
    await expect.poll(note.stored).toBe("Low\nx");
    await type("note", "Mine");
    await note.pea("Pea measured 14 fittings");
    await expect
      .poll(() => inPage(`win.cells.get("note").suggestion.value`))
      .toBe("Pea measured 14 fittings");
    await away();
    await expect
      .poll(() => says("note"))
      .toBe(
        "Note changed to Pea measured 14 fittings while you were typing. Press Ctrl+Enter to save Mine.",
      );
    await input.shot(join(shots, "textarea-clash.png"));
    await focus("note");
    await inPage(
      `{ const box = doc.querySelector("#note"); box.selectionStart = box.value.length; }`,
    );
    await input.press("Enter");
    await input.press("y");
    await expect.poll(() => value("note")).toBe("Mine\ny");
    await expect.poll(() => says("note")).toMatch(/to save Mine\ny\.$/);
    await away();
    await idle();
    expect(await note.proposed()).toBe("Pea measured 14 fittings");
    await focus("note");
    await input.press("Ctrl+Enter");
    await expect.poll(note.stored).toBe("Mine\ny");
    expect(await value("note")).toBe("Mine\ny");
  } finally {
    await at.close();
  }
}, 120_000);

test("Chromium: a cleared value is named in words and closing the Page on a clash saves nothing", async () => {
  const at = await fieldsPage();
  const { input, inPage, cell, sent, tab, value, says, type, open } = at;
  try {
    await open();
    const size = cell("size");
    await size.pea(5);
    await expect.poll(() => value("size")).toBe("5");
    expect(await says("size")).toBe("Pea proposes 5 for Size of Pipe 1.");
    await type("size", "7");
    await size.pea(null);
    await expect.poll(() => inPage(`win.cells.elements("size").length`)).toBe(0);
    await input.press("Enter");
    await expect
      .poll(() => says("size"))
      .toBe("Size of Pipe 1 was cleared while you were typing. Press Enter again to save 7.");
    await input.press("Enter");
    await expect.poll(size.stored).toBe(7);
    await type("size", "");
    await size.pea(9);
    await expect.poll(() => inPage(`win.cells.elements("size")[0]?.suggestion?.value`)).toBe(9);
    await input.press("Enter");
    await expect
      .poll(() => says("size"))
      .toBe("Size of Pipe 1 changed to 9 while you were typing. Press Enter again to clear it.");

    const closing = sent();
    await tab.send("Page.navigate", { url: "about:blank" });
    await open();
    await expect.poll(() => value("size")).toBe("9");
    expect(await size.proposed()).toBe(9);
    expect(sent()).toBe(closing);
  } finally {
    await at.close();
  }
}, 120_000);

test.each(["cells.set", "a field", "a field refused once"])(
  "Chromium: undo waits for a save of %s that is still being sent",
  async (through) => {
    const at = await fieldsPage();
    const { input, inPage, cell, held, hold, letGo, flow, type, open } = at;
    try {
      await open();
      const size = cell("size");
      const set = (value: number) => `win.cells.set("size", ${value}, "${P1}")`;
      for (const value of [1, 2]) expect(await inPage(set(value))).toEqual({ ok: true });
      hold(SAVES);
      if (through === "cells.set") await inPage(`{ win.third = ${set(3)}; }`);
      else {
        await type("size", "3");
        await input.press("Enter");
      }
      await expect.poll(() => held.length).toBe(1);
      await inPage(`{ win.cells.undo().then((answer) => { win.undone = answer; }); }`);
      if (through === "a field refused once") {
        await cell("other").pea(21);
        await letGo();
        await expect.poll(() => held.length).toBe(1);
        expect(await inPage("win.undone")).toBe(null);
      }
      await new Promise((done) => setTimeout(done, 500));
      await flow();
      await expect.poll(() => inPage("win.undone")).toMatchObject({ ok: true });
      await inPage("win.cells.refresh()");
      expect(await size.stored()).toBe(2);
      await expect.poll(() => at.value("size")).toBe("2");
    } finally {
      await at.close();
    }
  },
  60_000,
);

const SIZE_CLASH = (text: string) =>
  `Size of Pipe 1 changed to 9 while you were typing. Press Enter again to save ${text}.`;

test("Chromium: a second value sent before the first is refused does not confirm a message nobody saw", async () => {
  const at = await fieldsPage();
  const { input, cell, held, hold, letGo, flow, sent, value, says, type, open } = at;
  try {
    await open();
    const size = cell("size");
    await size.pea(5);
    await expect.poll(() => value("size")).toBe("5");
    await type("size", "11");
    hold(SAVES);
    await input.press("Enter");
    await expect.poll(() => held.length).toBe(1);
    await size.pea(9);
    await type("size", "8");
    await input.press("Enter");
    await letGo();
    await flow();
    await expect.poll(() => says("size")).toBe(SIZE_CLASH("8"));
    await at.idle();
    expect(await size.proposed()).toBe(9);
    expect(await value("size")).toBe("8");
    expect(await says("size")).toBe(SIZE_CLASH("8"));
    expect(sent()).toBe(1);
    await at.focus("size");
    await input.press("Enter");
    await expect.poll(size.stored).toBe(8);
    await expect.poll(() => says("size")).toBe("");
  } finally {
    await at.close();
  }
}, 60_000);

test("Chromium: Enter on a message that named 9 does not save over a 10 that came after it", async () => {
  const at = await fieldsPage();
  const { input, cell, held, hold, letGo, flow, says, type, open } = at;
  try {
    await open();
    const size = cell("size");
    await size.pea(5);
    await expect.poll(() => at.value("size")).toBe("5");
    await type("size", "7");
    await size.pea(9);
    await expect.poll(() => at.inPage(`win.cells.elements("size")[0]?.suggestion?.value`)).toBe(9);
    await input.press("Enter");
    await expect.poll(() => says("size")).toBe(SIZE_CLASH("7"));
    hold(SAVES);
    await input.press("Enter");
    await expect.poll(() => held.length).toBe(1);
    await size.pea(10);
    await letGo();
    await flow();
    await expect.poll(() => says("size")).toMatch(/changed to 10 .* save 7\.$/);
    expect(await size.proposed()).toBe(10);
  } finally {
    await at.close();
  }
}, 60_000);

test("Chromium: one click on a Save button never confirms the message its own press caused", async () => {
  const at = await fieldsPage();
  const { input, inPage, cell, sent, says, type, open, tab } = at;
  try {
    await open();
    const size = cell("size");
    await size.pea(5);
    await expect.poll(() => at.value("size")).toBe("5");
    const spot = await tab.evaluate(() => {
      const frame = document.querySelector("iframe")!;
      const outer = frame.getBoundingClientRect();
      const box = frame.contentDocument!.querySelector("#save")!.getBoundingClientRect();
      return { x: outer.x + box.x + box.width / 2, y: outer.y + box.y + box.height / 2 };
    });
    await inPage(
      `{ win.clicks = 0; doc.querySelector("#save").addEventListener("click", () => win.clicks++); }`,
    );
    const mouse = (kind: "mousePressed" | "mouseReleased") =>
      tab.send("Input.dispatchMouseEvent", { type: kind, ...spot, button: "left", clickCount: 1 });
    await type("size", "7");
    await size.pea(9);
    await expect.poll(() => inPage(`win.cells.elements("size")[0]?.suggestion?.value`)).toBe(9);
    await mouse("mousePressed");
    await expect.poll(() => says("size")).toBe(SIZE_CLASH("7"));
    await mouse("mouseReleased");
    await expect.poll(() => inPage("win.clicks")).toBe(1);
    await at.idle();
    expect(await size.proposed()).toBe(9);
    expect(await says("size")).toBe(SIZE_CLASH("7"));
    expect(sent()).toBe(0);
    await at.focus("size");
    await input.press("Enter");
    await expect.poll(size.stored).toBe(7);
    await at.focus("size");
    await type("size", "6");
    await mouse("mousePressed");
    await mouse("mouseReleased");
    await expect.poll(size.stored).toBe(6);
    expect(await says("size")).toBe("");
  } finally {
    await at.close();
  }
}, 60_000);

test("Chromium: Enter held down across the refusal does not confirm the message", async () => {
  const at = await fieldsPage();
  const { input, cell, held, hold, letGo, flow, sent, value, says, type, open, tab } = at;
  const enter = (kind: "keyDown" | "keyUp", autoRepeat = false) =>
    tab.send("Input.dispatchKeyEvent", {
      type: kind,
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      ...(kind === "keyDown" && { text: "\r", autoRepeat }),
    });
  try {
    await open();
    const size = cell("size");
    await size.pea(5);
    await expect.poll(() => value("size")).toBe("5");
    await type("size", "7");
    hold(SAVES);
    await enter("keyDown");
    await expect.poll(() => held.length).toBe(1);
    await size.pea(9);
    for (let again = 0; again < 3; again++) await enter("keyDown", true);
    await letGo();
    await flow();
    await expect.poll(() => says("size")).toBe(SIZE_CLASH("7"));
    for (let again = 0; again < 5; again++) await enter("keyDown", true);
    await at.idle();
    expect(await size.proposed()).toBe(9);
    expect(await says("size")).toBe(SIZE_CLASH("7"));
    expect(sent()).toBe(1);
    await enter("keyUp");
    await input.press("Enter");
    await expect.poll(size.stored).toBe(7);
    await expect.poll(() => says("size")).toBe("");
  } finally {
    await at.close();
  }
}, 60_000);

test("Chromium: two values typed quickly with Enter each time save in order without a message", async () => {
  const at = await fieldsPage();
  const { input, cell, held, hold, flow, sent, value, says, type, open } = at;
  try {
    await open();
    const size = cell("size");
    await size.pea(5);
    await expect.poll(() => value("size")).toBe("5");
    await type("size", "8");
    hold(SAVES);
    await input.press("Enter");
    await expect.poll(() => held.length).toBe(1);
    await type("size", "9");
    await input.press("Enter");
    await flow();
    await expect.poll(size.stored).toBe(9);
    await at.idle();
    expect(sent()).toBe(2);
    expect(await value("size")).toBe("9");
    expect(await says("size")).toBe("");
  } finally {
    await at.close();
  }
}, 60_000);

const early = [
  { pod: "document-profiler", name: "profile", id: "maxElements", stored: 4000, text: "2000" },
  { pod: "snowdon-ducts", name: "tour", id: "note", stored: "Pea measured 14", text: "Low" },
];
const boxOf = (id: string) => `doc?.querySelector('[data-cell="${id}"], #${id}')`;

test.each(early)(
  "Chromium: $pod takes no typing before the stored values are shown, so none is saved over unseen",
  async ({ pod, name, id, stored, text }) => {
    const at = await world(pod, (folder) =>
      cpSync(join(examples, pod), folder, { recursive: true }),
    );
    const { input, inPage, held, hold, flow, sent } = at;
    const box = boxOf(id);
    const type = async () => {
      await inPage(`{ ${box}.focus(); ${box}.select(); }`);
      for (const key of text) await input.press(key);
    };
    try {
      const kept = at.cell(id, false);
      await kept.pea(stored);
      hold(READS);
      await at.open(`${pod}--${name}`);
      await expect.poll(() => held.length, { timeout: 30_000 }).toBeGreaterThan(0);
      await type();
      await input.press("Tab");
      await flow();
      await expect.poll(() => inPage(`${box}.value`)).toBe(String(stored));
      await inPage(`win.pe.cells().then(() => null)`);
      expect(await kept.proposed()).toBe(stored);
      expect(sent()).toBe(0);
      expect(await inPage(`${box}.disabled`)).toBe(false);
      await type();
      await input.press("Tab");
      await expect.poll(async () => String(await kept.stored())).toBe(text);
      expect(await inPage(`doc.querySelector("#kept").textContent`)).toBe("");
    } finally {
      await at.close();
    }
  },
  60_000,
);

test.each(early)(
  "Chromium: $pod says why its boxes stay off when the stored values cannot be read",
  async ({ pod, name, id }) => {
    const at = await world(pod, (folder) =>
      cpSync(join(examples, pod), folder, { recursive: true }),
    );
    const { inPage, held, hold, tab } = at;
    try {
      hold(READS);
      await at.open(`${pod}--${name}`);
      await expect.poll(() => held.length, { timeout: 30_000 }).toBeGreaterThan(0);
      const answerAll = (method: "Fetch.failRequest" | "Fetch.fulfillRequest", how: object) =>
        Promise.all(
          held.splice(0).map((requestId) => tab.send(method, { requestId, ...how } as never)),
        );
      await expect
        .poll(async () => {
          await answerAll("Fetch.failRequest", { errorReason: "Failed" });
          return inPage(`doc.body.innerText`);
        })
        .toContain("waiting for the host connection");
      expect(await inPage(`${boxOf(id)}.disabled`)).toBe(true);
      await expect
        .poll(async () => {
          await answerAll("Fetch.fulfillRequest", { responseCode: 500 });
          return inPage(`doc.querySelector("#kept").textContent`);
        })
        .toMatch(/could not be read.*Reload this Page/);
      expect(await inPage(`${boxOf(id)}.disabled`)).toBe(true);
      await inPage(`{ doc.querySelector("#kept").scrollIntoView({ block: "center" }); }`);
      await at.input.shot(join(shots, `${pod}-not-read.png`));
    } finally {
      await at.close();
    }
  },
  60_000,
);

const circuit = {
  circuitId: 91,
  circuitUniqueId: P1,
  panelName: "LP-1",
  circuitNumber: "7",
  loadName: "Lights",
  polesNumber: 1,
  wireSize: "2-#12, 1-#12 G",
  connectedElements: [],
  wires: [],
};
const measured = { circuitId: 91, amps: 10, voltage: 120, length: 200, material: "Copper" };

const circuitsPage = () =>
  world(
    "snowdon-circuits",
    (folder) => cpSync(join(examples, "snowdon-circuits"), folder, { recursive: true }),
    {
      "host.ops.catalog": {
        hostContractVersion: HOST_CONTRACT_VERSION,
        keys: ["scripting.execute", "revit.catalog.electrical-circuits.roster"],
      },
      "revit.context.summary": {
        documentTitle: "Tower.rvt",
        document: { title: "Tower.rvt", isFamilyDocument: false },
      },
      "revit.catalog.electrical-circuits.roster": { entries: [circuit], issues: [] },
      "scripting.execute": {
        status: "Succeeded",
        output: "",
        diagnostics: [],
        data: { v: 1, total: 1, copyOnly: true, rows: [measured] },
      },
    },
  );

test("Chromium: Snowdon Circuits keeps a typed target and a selected circuit's typed length when Pea changes them first", async () => {
  const at = await circuitsPage();
  const { input, inPage, setting, cell, held, hold, letGo, flow, answered } = at;
  const TARGET = "Design target percent";
  const LENGTH = "One-way length · ft";
  const box = (label: string) => `doc?.querySelector('[aria-label="${label}"]')`;
  const value = (label: string) => inPage<string>(`${box(label)}?.value ?? null`);
  const alerts = () =>
    inPage<string[]>(`[...doc.querySelectorAll('[role="alert"]')].map((each) => each.textContent)`);
  const focus = (label: string) => inPage(`{ ${box(label)}.focus(); ${box(label)}.select?.(); }`);
  const type = async (label: string, text: string) => {
    await focus(label);
    for (const key of text) await input.press(key);
    await expect.poll(() => value(label)).toBe(text);
  };
  const enterBeforePageReads = async (pea: () => Promise<void>) => {
    hold(READS);
    await pea();
    await expect.poll(() => held.length).toBeGreaterThan(0);
    const before = answered();
    await input.press("Enter");
    await expect.poll(answered).toBe(before + 1);
    await letGo();
    await flow();
  };
  try {
    await at.open("snowdon-circuits--tour");
    await expect.poll(() => value(TARGET), { timeout: 30_000 }).toBe("3");
    const target = setting("target");
    const overrides = cell("overrides");
    await type("Panel names", "LP-1");
    await focus("Read circuits");
    await input.press("Enter");
    await expect.poll(() => inPage(`!!${box("Select LP-1 circuit 7")}`)).toBe(true);
    await focus("Select LP-1 circuit 7");
    await input.press("Enter");
    await expect.poll(() => value(LENGTH)).toBe("200");

    await type(TARGET, "7");
    await enterBeforePageReads(() => target.pea(9));
    const clash = "Design target changed to 9 while you were typing. Press Enter again to save 7.";
    await expect.poll(alerts).toContain(clash);
    await type(LENGTH, "120");
    expect(await value(TARGET)).toBe("7");
    expect(await alerts()).toContain(clash);
    await inPage(`${box(TARGET)}.scrollIntoView({ block: "center" })`);
    await input.shot(join(shots, "snowdon-circuits-clash.png"));
    expect(await target.proposed()).toBe(9);

    await enterBeforePageReads(() => overrides.pea({ amps: "20" }));
    await expect.poll(overrides.stored).toEqual({ length: "120" });
    await expect.poll(() => inPage(`win.pageState.state.overrides[91]`)).toEqual({ length: "120" });
    await expect.poll(() => value("Apparent load · A")).toBe("10");
    await type("Apparent load · A", "20");
    await input.press("Enter");
    await expect.poll(overrides.stored).toEqual({ amps: "20", length: "120" });
    await expect
      .poll(() => inPage(`win.pageState.state.overrides[91]`))
      .toEqual({ amps: "20", length: "120" });
    expect(await alerts()).toEqual([clash]);
    await type(LENGTH, "130");
    await enterBeforePageReads(() => overrides.pea({ amps: "20", length: "90" }));
    await expect
      .poll(alerts)
      .toContain(
        "One-way length changed to 90 while you were typing. Press Enter again to save 130.",
      );
    await input.press("Enter");
    await expect.poll(overrides.stored).toEqual({ amps: "20", length: "130" });

    await focus("Conductor size");
    await input.press("8");
    await expect.poll(overrides.stored).toEqual({ amps: "20", length: "130", size: "8" });

    await focus(TARGET);
    await input.press("Enter");
    await expect.poll(target.stored).toBe(7);
    await expect.poll(alerts).toEqual([]);
  } finally {
    await at.close();
  }
}, 120_000);

test("Chromium: a Snowdon Circuits dropdown saves another choice over Pea's only on Enter", async () => {
  const at = await circuitsPage();
  const { input, inPage, cell, held, hold, flow, letGo, sent, answered } = at;
  const SIZE = `doc?.querySelector('[aria-label="Conductor size"]')`;
  const press = async (label: string) => {
    await inPage(`{ doc.querySelector('[aria-label="${label}"]').focus(); }`);
    await input.press("Enter");
  };
  const chosen = () => inPage<string>(`${SIZE}.value`);
  const says = () =>
    inPage<string | null>(`${SIZE}.parentElement.querySelector('[role="alert"]')?.textContent`);
  const pick = async () => {
    const before = await chosen();
    await input.press("ArrowDown");
    await expect.poll(chosen).not.toBe(before);
    return chosen();
  };
  const clash = (text: string) =>
    `Conductor size changed to 4 while you were typing. Press Enter again to save ${text}.`;
  try {
    await at.open("snowdon-circuits--tour");
    await expect
      .poll(() => inPage(`!!doc?.querySelector('[aria-label="Panel names"]')`), { timeout: 30_000 })
      .toBe(true);
    await inPage(`{ doc.querySelector('[aria-label="Panel names"]').focus(); }`);
    for (const key of "LP-1") await input.press(key);
    await press("Read circuits");
    await expect
      .poll(() => inPage(`!!doc.querySelector('[aria-label="Select LP-1 circuit 7"]')`))
      .toBe(true);
    await press("Select LP-1 circuit 7");
    const overrides = cell("overrides");
    await overrides.pea({ size: "12" });
    await expect.poll(chosen).toBe("12");

    await inPage(`{ ${SIZE}.focus(); }`);
    hold(READS);
    await overrides.pea({ size: "4" });
    await expect.poll(() => held.length).toBeGreaterThan(0);
    const before = answered();
    const first = await pick();
    await expect.poll(answered).toBe(before + 1);
    await letGo();
    await flow();
    await expect.poll(says).toBe(clash(first));
    expect(await overrides.proposed()).toEqual({ size: "4" });

    const quiet = sent();
    const second = await pick();
    await expect.poll(says).toBe(clash(second));
    await inPage(`new Promise((done) => setTimeout(done, 500))`);
    expect(await overrides.proposed()).toEqual({ size: "4" });
    expect(sent()).toBe(quiet);

    await input.press("Enter");
    await expect.poll(overrides.stored).toEqual({ size: second });
    await expect.poll(says).toBe(null);
    expect(await chosen()).toBe(second);
  } finally {
    await at.close();
  }
}, 60_000);

test.each(["Enter", "Alt+ArrowDown", "Space"])(
  "Chromium: with the message showing, %s on a Snowdon Circuits dropdown saves or opens the list, never both",
  async (opener) => {
    const at = await circuitsPage();
    const { input, inPage, cell, held, hold, flow, letGo, answered, tab } = at;
    const SIZE = `doc?.querySelector('[aria-label="Conductor size"]')`;
    const press = async (label: string) => {
      await inPage(`{ doc.querySelector('[aria-label="${label}"]').focus(); }`);
      await input.press("Enter");
    };
    const chosen = () => inPage<string>(`${SIZE}.value`);
    const says = () =>
      inPage<string | null>(`${SIZE}.parentElement.querySelector('[role="alert"]')?.textContent`);
    const pick = async () => {
      const before = await chosen();
      await input.press("ArrowDown");
      await expect.poll(chosen).not.toBe(before);
      return chosen();
    };
    const clash = (text: string) =>
      `Conductor size changed to 4 while you were typing. Press Enter again to save ${text}.`;
    try {
      await at.open("snowdon-circuits--tour");
      await expect
        .poll(() => inPage(`!!doc?.querySelector('[aria-label="Panel names"]')`), {
          timeout: 30_000,
        })
        .toBe(true);
      await inPage(`{ doc.querySelector('[aria-label="Panel names"]').focus(); }`);
      for (const key of "LP-1") await input.press(key);
      await press("Read circuits");
      await expect
        .poll(() => inPage(`!!doc.querySelector('[aria-label="Select LP-1 circuit 7"]')`))
        .toBe(true);
      await press("Select LP-1 circuit 7");
      const overrides = cell("overrides");
      await overrides.pea({ size: "12" });
      await expect.poll(chosen).toBe("12");

      await inPage(`{ ${SIZE}.focus(); }`);
      hold(READS);
      await overrides.pea({ size: "4" });
      await expect.poll(() => held.length).toBeGreaterThan(0);
      const before = answered();
      const first = await pick();
      await expect.poll(answered).toBe(before + 1);
      await letGo();
      await flow();
      await expect.poll(says).toBe(clash(first));
      expect(await overrides.proposed()).toEqual({ size: "4" });

      const edits: unknown[] = [];
      tab.subscribe(({ method, params }) => {
        const { request } = params as { request?: { url: string; postData?: string } };
        if (method === "Network.requestWillBeSent" && request!.url.includes("/pe/cells/edit"))
          edits.push(JSON.parse(request!.postData ?? "{}").edits?.[0]?.value);
      });
      const listOpen = () => inPage<boolean>(`${SIZE}.matches(":open")`);
      const settled = () => new Promise((done) => setTimeout(done, 700));
      await input.press(opener === "Space" ? " " : opener);
      await settled();
      if (opener === "Enter") {
        expect(edits).toEqual([{ size: first }]);
        expect(await overrides.stored()).toEqual({ size: first });
        expect(await says()).toBe(null);
        expect(await listOpen()).toBe(false);
        await input.press("Enter");
        await expect.poll(listOpen).toBe(true);
        expect(edits).toHaveLength(1);
      } else {
        expect(await listOpen()).toBe(true);
        await input.press("ArrowDown");
        await input.press("Enter");
        await expect.poll(listOpen).toBe(false);
        await expect.poll(chosen).not.toBe(first);
        await settled();
        expect(edits).toEqual([]);
        expect(await overrides.proposed()).toEqual({ size: "4" });
        expect(await says()).toBe(clash(await chosen()));
      }
    } finally {
      await at.close();
    }
  },
  60_000,
);
