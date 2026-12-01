import { mkdirSync, writeFileSync } from "node:fs";
import { Server, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { HOST_RUNTIME_SERVICE_QUERY } from "@pe/host-contracts/contracts";
import { hostOwnership } from "../src/host-ownership.ts";
import { bootHost } from "./real-server.ts";

/*
 * ADR 0062 rule 7 in a real browser engine, against the real host: a Page runs on an opaque origin,
 * its doors still answer it, and nothing it sends is ever the person. Node tests cannot see what
 * Chromium actually sends from a sandboxed document; this records the wire headers through CDP.
 */
const probe = `<!doctype html><title>probe</title><script src="/pages/pe.js"></script>
<script>
window.__probe = (async () => {
  const out = { origin: self.origin };
  try { out.cookie = document.cookie; } catch (error) { out.cookie = "throws"; }
  const state = await pe.fetch("/pages/probe/state");
  out.state = state.status;
  const call = await pe.fetch("/pages/probe/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: "bridge.sessions.list" }),
  });
  out.call = call.status;
  out.callBody = (await call.text()).slice(0, 400);
  // The S1 attack: a same-site referrer, at a route only the person may use.
  const human = await pe.fetch("/pe/share/devices", { referrer: "/" }).catch((e) => ({ status: String(e) }));
  out.human = human.status;
  // Another site's sandbox looks like this Page without its load: an opaque origin and nothing else.
  const foreign = await fetch("/pages/probe/state").catch((e) => ({ status: String(e) }));
  out.foreign = foreign.status;
  await pe.state({ reduce: (s) => s, base: {}, render: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  out.stream = pe.events ? pe.events.readyState : "none";
  return out;
})().then((out) => parent.postMessage({ probe: out }, "*"), (error) => parent.postMessage({ probe: { error: String(error) } }, "*"));
</script>`;

it("a sandboxed Page's own doors answer it in Chromium, and it is never the person", async () => {
  const { openBrowser } = await import("@pe/browser");
  const host = await bootHost();
  const page = join(host.home, "Pages", "probe");
  mkdirSync(page, { recursive: true });
  writeFileSync(join(page, "index.html"), probe);
  // An app page that frames the Page, as PageFrame does: the frame's address names the runtime
  // owner (runtimeFrameUrl), so the navigation is the person's and only then mints a load.
  writeFileSync(
    join(host.webDir, "index.html"),
    `<!doctype html><title>app</title><script>addEventListener("message", (e) => { if (e.data && e.data.probe) window.__probe = e.data.probe; });</script><iframe id="f" sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads" src="/pages/probe/?${HOST_RUNTIME_SERVICE_QUERY}=${hostOwnership.serviceName}"></iframe>`,
  );
  // What actually arrives at the host's own HTTP server: the host runs in this process.
  const arrived: { method: string; url: string; headers: IncomingMessage["headers"] }[] = [];
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (this: Server, event: string, ...args: unknown[]) {
    if (event === "request") {
      const request = args[0] as IncomingMessage;
      arrived.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
      });
    }
    return emit.call(this, event, ...args);
  } as typeof Server.prototype.emit;
  const browser = await openBrowser({ mode: "headless" });
  try {
    const tab = await browser.page();
    const sent: { url: string; headers: Record<string, string> }[] = [];
    const urls = new Map<string, string>();
    tab.subscribe((event) => {
      const params = event.params as {
        requestId: string;
        request?: { url: string };
        headers?: Record<string, string>;
      };
      if (event.method === "Network.requestWillBeSent" && params.request)
        urls.set(params.requestId, params.request.url);
      if (event.method === "Network.requestWillBeSentExtraInfo" && params.headers)
        sent.push({ url: urls.get(params.requestId) ?? params.requestId, headers: params.headers });
    });
    await tab.send("Network.enable");
    const results: Record<string, unknown> = {};
    // A plain navigation to a Page lands on the app's Place (302); a Page only ever runs framed.
    await tab.send("Page.navigate", { url: `${host.base}/app` });
    const read = () => tab.evaluate(() => (window as { __probe?: unknown }).__probe ?? null);
    await vi.waitFor(async () => expect(await read()).toBeTruthy(), { timeout: 20_000 });
    results.framed = await read();
    results.arrived = arrived
      .filter(({ url }) => /^\/pages\/probe\/|^\/pe\/share/.test(url))
      .map(({ method, url, headers }) => ({
        request: `${method} ${url.split("?")[0]}`,
        dest: headers["sec-fetch-dest"] ?? null,
        origin: headers.origin ?? null,
        referer: headers.referer ?? null,
        cookie: headers.cookie ? "present" : null,
        load: headers["x-pe-page-load"] ? "header" : url.includes("pe-page-load=") ? "query" : null,
      }));
    // The wire record for a report: `PE_PAGE_PROBE_OUT=<file>`.
    if (process.env.PE_PAGE_PROBE_OUT)
      writeFileSync(process.env.PE_PAGE_PROBE_OUT, JSON.stringify(results, null, 2));
    // Mutant, run red once (2026-11-30, before the load token): the Page's first door request
    // failed ("Failed to fetch"); Chromium sent no Referer, so the host refused every real Page.
    expect(results.framed).toEqual({
      origin: "null",
      cookie: "throws",
      state: 200,
      call: expect.any(Number),
      callBody: expect.any(String),
      human: 403,
      foreign: 403,
      stream: 1,
    });
    expect((results.framed as { call: number }).call).not.toBe(403);
    // What arrived: no Referer and no cookie from the Page; its load on every door and the stream.
    const arrivedRows = results.arrived as {
      request: string;
      dest: string | null;
      referer: string | null;
      cookie: string | null;
      load: string | null;
    }[];
    // The frame's navigation is the person's (ADR 0062 rule 7): the app's cookie mints the load.
    expect(arrivedRows.find((row) => row.dest === "iframe")).toMatchObject({
      request: "GET /pages/probe/",
      cookie: "present",
    });
    for (const row of arrivedRows.filter((one) => one.dest !== "iframe")) {
      expect(row, row.request).toMatchObject({ referer: null, cookie: null });
    }
    expect(arrivedRows.find((row) => row.request === "GET /pages/probe/events")?.load).toBe(
      "query",
    );
    expect(arrivedRows.find((row) => row.request === "POST /pages/probe/call")?.load).toBe(
      "header",
    );
  } finally {
    Server.prototype.emit = emit;
    await browser.close();
    await host.close();
  }
}, 90_000);
