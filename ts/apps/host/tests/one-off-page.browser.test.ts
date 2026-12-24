import { gestures, openBrowser } from "@pe/browser";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { peDbSchema, sharedPeDb } from "@pe/host-internal/sqlite";
import { webClient } from "../../../scripts/web-paths.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, DOC_KEY, jsonReply, openMcpSession } from "./action-host.ts";

const shots = process.env.PE_ONE_OFF_PAGE_SHOTS ?? join(tmpdir(), "pe-one-off-page");

const start = async () => {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(shots, { recursive: true });
  let reads = 0;
  const host = await bootHost({
    isolatedRoot: makeIsolatedTempDir(join(tmpdir(), "pe-one-off-page-")),
    webRoot: webClient,
    exchange: (_session, request) => {
      const { requestId = randomUUID(), key } = JSON.parse(request.body || "{}");
      return jsonReply({
        requestId,
        key,
        verdict: "ok",
        result: { documentTitle: "Hospital.rvt", activeViewName: `Level ${++reads}` },
      });
    },
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "thr-one-off",
          turn: "turn-one-off",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
  });
  const browser = await openBrowser({ mode: "headless" });
  const tab = await browser.page();
  await tab.send("Page.enable");
  await tab.send("Emulation.setDeviceMetricsOverride", {
    width: 900,
    height: 500,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
  const text = (id: string) =>
    tab.evaluate(
      (where) =>
        document.querySelector("iframe")?.contentDocument?.getElementById(where)?.textContent ?? "",
      id,
    );
  const choice = () =>
    tab.evaluate(
      () =>
        document
          .querySelector("iframe")
          ?.contentDocument?.querySelector<HTMLSelectElement>("#shape")?.value ?? null,
    );
  return {
    host,
    tab,
    pea,
    text,
    choice,
    input: gestures(tab),
    open: async (slug: string) => {
      await tab.send("Page.navigate", { url: "about:blank" });
      await tab.send("Page.navigate", {
        url: `${host.baseUrl}/pages/${slug}/?target=${DOC_KEY}`,
      });
    },
    stop: async () => {
      await browser.close();
      await host.close();
    },
  };
};

const chooser = (script: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Duct shape</title><link rel="stylesheet" href="/pages/pe.css"><script src="/pages/pe.js"></script></head>
<body><h1>Duct shape</h1>
<label>Shape <select id="shape"><option value="round">Round</option><option value="rectangular">Rectangular</option></select></label>
<p id="said" role="status"></p>
<script>${script}</script></body></html>`;

const REMEMBERS = `
const shape = document.getElementById("shape"), said = document.getElementById("said");
const kept = pe.cells((cells) => { shape.value = cells.get("shape")?.value ?? "round"; });
kept.then(() => { said.textContent = "ready"; }, (error) => { said.textContent = error.message; });
shape.onchange = async () => {
  const answer = await (await kept).set("shape", shape.value);
  said.textContent = answer.ok ? "kept" : [answer.error, ...(answer.refused ?? []).map((r) => r.reason)].join(" ");
};`;

test("Chromium: a scratch Page that wants to remember is told both steps, and after promote plus cells its choice survives a reload", async () => {
  const { host, tab, pea, text, choice, input, open, stop } = await start();
  try {
    const made = await pea.callTool("pe_do", {
      kind: "page",
      slug: "duct-shape",
      title: "Duct shape",
      html: chooser(REMEMBERS),
    });
    expect(made.isError, made.text).toBe(false);
    await open("duct-shape");
    await expect
      .poll(() => text("said"), { timeout: 30_000 })
      .toMatch(/scratch Page stores nothing/);
    const refusal = await text("said");
    expect(refusal).toContain('op:pod.promote with { page: "duct-shape"');
    expect(refusal).toMatch(/cells in that Pod's pod\.json, then call pe\.cells/);
    await input.shot(join(shots, "1-scratch-refusal.png"));

    const promoted = await pea.callTool("pe_do", {
      key: "op:pod.promote",
      input: { page: "duct-shape", id: "duct-shape-tool" },
    });
    expect(promoted.isError, promoted.text).toBe(false);
    const { directory } = (promoted.parsed as { result: { result: { directory: string } } }).result
      .result;
    const manifest = join(directory, "pod.json");
    const pod = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
    expect(pod.cells).toBeUndefined();
    writeFileSync(
      manifest,
      JSON.stringify({
        ...pod,
        cells: {
          shape: {
            home: "work",
            label: "Duct shape",
            domain: { kind: "enum", shape: { enum: ["round", "rectangular"] } },
          },
        },
      }),
    );
    await expect
      .poll(
        async () =>
          (
            await fetch(`${host.baseUrl}/pe/route-state/duct-shape-tool?target=${DOC_KEY}`, {
              headers: { authorization: "Bearer pea-bearer" },
            })
          ).status,
        { timeout: 45_000, interval: 500 },
      )
      .toBe(200);
    const moved = await pea.callTool("pe_read", { key: "page:@duct-shape-tool/pages/duct-shape" });
    expect(moved.parsed.result, moved.text).toBe(chooser(REMEMBERS));
    await open("duct-shape-tool--duct-shape");
    await expect.poll(() => text("said"), { timeout: 30_000 }).toBe("ready");
    await tab.evaluate(() => {
      document
        .querySelector("iframe")!
        .contentDocument!.querySelector<HTMLSelectElement>("#shape")!
        .focus();
      return true;
    });
    await input.press("ArrowDown");
    await expect
      .poll(async () => `${await choice()} ${await text("said")}`)
      .toBe("rectangular kept");
    await open("duct-shape-tool--duct-shape");
    await expect.poll(choice, { timeout: 30_000 }).toBe("rectangular");
    await input.shot(join(shots, "2-promoted-choice-after-reload.png"));
  } finally {
    await stop();
  }
}, 90_000);

const explainer = (takeaway: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Fan curves</title><link rel="stylesheet" href="/pages/pe.css"><script src="/pages/pe.js"></script></head>
<body><h1>Fan curves</h1>
<button id="toggle">Show system curve</button> <span id="curve">hidden</span>
<p id="takeaway">${takeaway}</p><p id="live">Reading the model.</p>
<script>
  toggle.onclick = () => { curve.textContent = curve.textContent === "hidden" ? "shown" : "hidden"; };
  pe.read("revit.context.summary").then((view) => { live.textContent = view.documentTitle + ", " + view.activeViewName; }, (error) => { live.textContent = error.message; });
</script></body></html>`;

test("Chromium: a throwaway explainer keeps its toggle while open, reads the live model, updates in place, stores nothing, and reads back as HTML", async () => {
  const { host, tab, pea, text, input, open, stop } = await start();
  try {
    const publish = async (html: string) => {
      const made = await pea.callTool("pe_do", {
        kind: "page",
        slug: "fan-curves",
        title: "Fan curves",
        html,
      });
      expect(made.isError, made.text).toBe(false);
    };
    const source = async () => {
      const read = await pea.callTool("pe_read", { key: "page:@pages/fan-curves" });
      expect(read.isError, read.text).toBe(false);
      return read.parsed.result;
    };
    const toggle = async () => {
      await tab.evaluate(() => {
        document.querySelector("iframe")!.contentDocument!.getElementById("toggle")!.focus();
        return true;
      });
      await input.press("Enter");
    };
    await publish(explainer("Pressure falls as flow rises."));
    await open("fan-curves");
    await expect
      .poll(() => text("live"), { timeout: 30_000 })
      .toMatch(/^Hospital\.rvt, Level \d+$/);
    const first = await text("live");
    await toggle();
    await expect.poll(() => text("curve")).toBe("shown");
    await input.shot(join(shots, "3-explainer-toggled.png"));
    expect(await source()).toBe(explainer("Pressure falls as flow rises."));

    await publish(explainer("The fan runs where the curves cross."));
    await expect.poll(() => text("takeaway")).toBe("The fan runs where the curves cross.");
    await expect.poll(() => text("live")).toMatch(/^Hospital\.rvt, Level \d+$/);
    expect(await text("live")).not.toBe(first);
    expect(await text("curve")).toBe("hidden");
    await input.shot(join(shots, "4-explainer-updated-while-open.png"));

    await toggle();
    await expect.poll(() => text("curve")).toBe("shown");
    await open("fan-curves");
    await expect.poll(() => text("curve"), { timeout: 30_000 }).toBe("hidden");
    expect(await text("takeaway")).toBe("The fan runs where the curves cross.");
    expect(await source()).toBe(explainer("The fan runs where the curves cross."));
    expect(readdirSync(join(host.userHome, "Pages", "fan-curves"))).toEqual(["index.html"]);
    const { db } = sharedPeDb(host.dbPath);
    const kept = db.select({ ns: peDbSchema.kv.ns }).from(peDbSchema.kv).all();
    expect(kept.filter(({ ns }) => ns.startsWith("page"))).toEqual([]);
    expect(db.select().from(peDbSchema.workEdit).all()).toEqual([]);
  } finally {
    await stop();
  }
}, 90_000);
