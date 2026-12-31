import { runAction, runHost } from "./run-helpers.ts";
import { gestures, openBrowser } from "@pe/browser";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { peDbSchema, sharedPeDb } from "@pe/host-internal/sqlite";
import { oneName } from "@pe/host-contracts/agent";
import { webClient } from "../../../scripts/web-paths.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { shippedPodsSettled } from "../src/installed-pods.ts";
import { holdRequests } from "./held-requests.ts";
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

test("Chromium: a warm roster sees a new Page on the first visit and distinguishes deletion from a failed read", async () => {
  const { host, tab, pea, text, input, open, stop } = await start();
  try {
    const slug = "new-worksheet";
    const html =
      '<!doctype html><title>Worksheet</title><p id="entry">First edition</p><input type="checkbox">';
    const roster = async () => {
      const read = await runHost(pea, "reads.value", {
        body: { read: "page.roster", args: { target: { kind: "document", key: DOC_KEY } } },
      });
      expect(read.isError, read.text).toBe(false);
      return read.parsed.result;
    };
    await shippedPodsSettled();
    const warm = await roster();
    expect(JSON.stringify(warm)).not.toContain(slug);
    const publish = async (name: string) => {
      const made = await runHost(pea, "page.publish", {
        body: { kind: "page", slug: name, title: "Worksheet", html },
      });
      expect(made.isError, made.text).toBe(false);
    };
    await publish(slug);
    const file = join(host.userHome, "Pages", slug, "index.html");
    const disk = readFileSync(file, "utf8");
    expect(disk).toBe(html);
    const fetched = await fetch(`${host.baseUrl}/pages/${slug}/?target=${DOC_KEY}`, {
      headers: { authorization: "Bearer pea-bearer" },
    });
    const served = await fetched.text();
    expect(fetched.status, served).toBe(200);
    expect(served).toContain(html.slice("<!doctype html>".length));
    await open(slug);
    const status = () =>
      tab.evaluate(
        () => document.querySelector('[data-findings-route="page"] .pe-pane p')?.textContent ?? "",
      );
    const verdict = async () =>
      (await status()).includes("no longer exists") ? "gone" : text("entry");
    await expect.poll(verdict, { timeout: 15_000 }).toBeTruthy();
    const first = await verdict();
    await input.shot(join(shots, "5-first-visit.png"));
    const after = await roster();
    writeFileSync(
      join(shots, "roster.json"),
      JSON.stringify({ warm, disk, served, first, after }, null, 2),
    );
    expect(first).toBe("First edition");
    expect(after).toMatchObject({
      value: {
        source: { state: "ready" },
        pages: expect.arrayContaining([expect.objectContaining({ slug })]),
      },
    });
    const busy = () =>
      tab.evaluate(
        () =>
          document
            .querySelector('[data-findings-route="page"] .pe-pane')
            ?.getAttribute("aria-busy") ?? null,
      );
    await tab.evaluate(() => {
      document.querySelector("iframe")!.contentDocument!.querySelector("input")!.focus();
      return true;
    });
    await input.press(" ");
    const checked = () =>
      tab.evaluate(
        () =>
          document.querySelector("iframe")?.contentDocument?.querySelector("input")?.checked ??
          null,
      );
    await expect.poll(checked).toBe(true);
    const holdRoster = () => holdRequests(tab, "*/pe/reads/value*", "page.roster");
    const other = await holdRoster();
    await publish("other-worksheet");
    await expect.poll(busy).toBe("true");
    expect(await checked()).toBe(true);
    await other.stop();
    await expect.poll(busy).toBe("false");
    expect(await checked()).toBe(true);

    unlinkSync(file);
    await open(slug);
    await expect.poll(status).toBe(`Page ${slug} no longer exists.`);
    await input.shot(join(shots, "6-deleted.png"));
    const deleted = await roster();
    expect(deleted).toMatchObject({ value: { source: { state: "ready" } } });
    expect(JSON.stringify(deleted)).not.toContain(slug);
    const held = await holdRoster();
    await publish(slug);
    await expect.poll(status).toBe("Loading Pages…");
    await input.shot(join(shots, "7-refresh.png"));
    await held.stop();
    await expect.poll(() => text("entry")).toBe("First edition");

    const pages = join(host.userHome, "Pages");
    const next = "second-worksheet";
    mkdirSync(join(pages, next));
    writeFileSync(join(pages, next, "index.html"), html.replace("First edition", "Second edition"));
    const { url, startTime } = await tab.evaluate(() => ({
      url: location.href,
      startTime: performance.timeOrigin,
    }));
    const switching = await holdRoster();
    const changed = await runHost(pea, "places.put", {
      body: {
        kind: "patch-place",
        reads: {},
        id: new URL(url).searchParams.get("place"),
        on: DOC_KEY,
        basis: 0,
        patch: { page: oneName(next) },
        at: new Date().toISOString(),
      },
    });
    expect(changed.parsed.result, changed.text).toMatchObject({ kind: "place-saved" });
    await expect.poll(status).toBe("Loading Pages…");
    await input.shot(join(shots, "8-switching.png"));
    await switching.stop();
    await expect.poll(() => text("entry")).toBe("Second edition");
    expect(await tab.evaluate(() => performance.timeOrigin)).toBe(startTime);

    await tab.send("Page.navigate", { url: "about:blank" });
    renameSync(pages, join(host.userHome, "SavedPages"));
    writeFileSync(pages, "This is a file");
    const unavailable = await roster();
    writeFileSync(join(shots, "controls.json"), JSON.stringify({ deleted, unavailable }, null, 2));
    expect(unavailable).toMatchObject({
      value: { source: { state: "unknown", reason: expect.stringContaining("ENOTDIR") } },
    });
    await tab.send("Page.navigate", { url });
    await expect.poll(status).toBe("The Page list could not be read.");
    await input.shot(join(shots, "9-unavailable.png"));
  } finally {
    await stop();
  }
}, 60_000);

test("Chromium: a warm roster finds a new Pod Page on the first visit when no project home is bound", async () => {
  const { host, tab, pea, text, input, open, stop } = await start();
  try {
    const roster = async () => {
      const read = await runHost(pea, "reads.value", {
        body: { read: "page.roster", args: { target: { kind: "document", key: DOC_KEY } } },
      });
      expect(read.isError, read.text).toBe(false);
      return read.parsed.result;
    };
    const status = () =>
      tab.evaluate(
        () => document.querySelector('[data-findings-route="page"] .pe-pane p')?.textContent ?? "",
      );
    const verdict = async () =>
      (await status()).includes("no longer exists") ? "gone" : text("entry");
    await shippedPodsSettled();
    const warm = await roster();
    expect(warm).toMatchObject({ value: { source: { state: "ready" } } });
    expect(JSON.stringify(warm)).not.toContain("demo-pod--report");

    const podDir = join(host.userHome, "Pods", "demo-pod");
    const firstPage = join(podDir, "pages", "report", "index.html");
    mkdirSync(join(podDir, "pages", "report"), { recursive: true });
    writeFileSync(
      join(podDir, "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "demo-pod",
        name: "Demo Pod",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    writeFileSync(
      firstPage,
      '<!doctype html><title>Demo Report</title><p id="entry">Pod report</p>',
    );
    const beforeOpen = await roster();
    expect(beforeOpen).toMatchObject({
      value: {
        source: { state: "ready" },
        pages: expect.arrayContaining([expect.objectContaining({ slug: "demo-pod--report" })]),
      },
    });
    await open("demo-pod--report");
    await expect.poll(verdict, { timeout: 15_000 }).toBeTruthy();
    const first = await verdict();
    await input.shot(join(shots, "10-pod-first-visit.png"));
    expect(first).toBe("Pod report");

    const secondPage = join(podDir, "pages", "second", "index.html");
    mkdirSync(join(podDir, "pages", "second"), { recursive: true });
    writeFileSync(
      secondPage,
      '<!doctype html><title>Second Report</title><p id="entry">Second pod report</p>',
    );
    await open("demo-pod--second");
    await expect.poll(verdict, { timeout: 15_000 }).toBeTruthy();
    const second = await verdict();
    await input.shot(join(shots, "11-pod-second-page.png"));
    const afterSecond = await roster();
    expect(second).toBe("Second pod report");
    expect(afterSecond).toMatchObject({
      value: {
        source: { state: "ready" },
        pages: expect.arrayContaining([
          expect.objectContaining({ slug: "demo-pod--report" }),
          expect.objectContaining({ slug: "demo-pod--second" }),
        ]),
      },
    });

    const secondUrl = await tab.evaluate(() => location.href);
    unlinkSync(secondPage);
    await tab.send("Page.navigate", { url: "about:blank" });
    await tab.send("Page.navigate", { url: secondUrl });
    await expect.poll(status).toBe("Page demo-pod--second no longer exists.");
    const afterDelete = await roster();
    expect(afterDelete).toMatchObject({ value: { source: { state: "ready" } } });
    expect(JSON.stringify(afterDelete)).not.toContain("demo-pod--second");
    writeFileSync(
      join(shots, "pod-roster.json"),
      JSON.stringify({ warm, beforeOpen, first, second, afterSecond, afterDelete }, null, 2),
    );
  } finally {
    await stop();
  }
}, 60_000);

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
    const made = await runHost(pea, "page.publish", {
      body: { kind: "page", slug: "duct-shape", title: "Duct shape", html: chooser(REMEMBERS) },
    });
    expect(made.isError, made.text).toBe(false);
    await open("duct-shape");
    await expect.poll(() => text("said")).toMatch(/scratch Page stores nothing/);
    const refusal = await text("said");
    expect(refusal).toContain(
      'key: "pod.promote", target: { kind: "host" }, input: { page: "duct-shape"',
    );
    expect(refusal).toMatch(/cells in that Pod's pod\.json, then call pe\.cells/);
    await input.shot(join(shots, "1-scratch-refusal.png"));

    const promoted = await runAction(
      pea,
      "pod.promote",
      { page: "duct-shape", id: "duct-shape-tool" },
      { kind: "host" },
    );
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
    const moved = await pea.callTool("find", { card: "page:@duct-shape-tool/pages/duct-shape" });
    expect(moved.parsed.content, moved.text).toBe(chooser(REMEMBERS));
    await open("duct-shape-tool--duct-shape");
    await expect.poll(() => text("said")).toBe("ready");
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
    await expect.poll(choice).toBe("rectangular");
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
      const made = await runHost(pea, "page.publish", {
        body: { kind: "page", slug: "fan-curves", title: "Fan curves", html },
      });
      expect(made.isError, made.text).toBe(false);
    };
    const source = async () => {
      const read = await pea.callTool("find", { card: "page:@pages/fan-curves" });
      expect(read.isError, read.text).toBe(false);
      return read.parsed.content;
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
    await expect.poll(() => text("live")).toMatch(/^Hospital\.rvt, Level \d+$/);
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
    await expect.poll(() => text("curve")).toBe("hidden");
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
