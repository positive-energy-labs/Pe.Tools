import { HOST_CONTEXT_HEADER, hostProcessIdentity } from "@pe/host-contracts/contracts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import {
  type ServiceHostHandle,
  serviceCredentials,
} from "@pe/host-contracts/node/service-credentials";
/**
 * In-process Host Chromium falsifier for Trap 2 & Trap 3 (`w1-b1-caller-host-owns-do`):
 * - Serves a published HTML Page framed inside a host shell under the real `ADR 0062`
 *   opaque-origin CSP sandbox (`window.origin === "null"`).
 * - Records every real HTTP request arriving at the booted Host server from Chromium.
 * - Proves:
 *   1. `<pe-do>` op mutation (`op:scripting.execute`) sends **exactly 1 `page.act` and 0 `page.call`**,
 *      settles `succeeded`, and dispatches to Revit.
 *   2. `<pe-do>` op queries (`op:revit.context.summary` + `op:host.status`) send **1 `page.act`
 *      and 0 `page.call`** each and answer with live data.
 *   3. The Autodesk token (`op:aps.auth.token`) is refused on `<pe-do>` AND refused (`grant.context-cannot-hold`)
 *      when invoked through `pe.do("op:aps.auth.token")` (`page.act`), with 0 `page.call`.
 *   4. Raw mutation sent to read-only `pe.call("scripting.execute", ...)` is refused with 403.
 */
import { NodeHttpServer } from "@effect/platform-node";
import { gestures, openBrowser } from "@pe/browser";
import { documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, request as nodeHttpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { reveal } from "@pe/host-contracts/credential-read";

import { productRoot, stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  RevitFleet,
  RevitTransport,
  type RevitSessionRef,
  type WireRequest,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import type { DesktopReadRuntime } from "../src/reads/desktop-reads.ts";
import { settle } from "./effect-test.ts";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const DOC_KEY: DocumentKey = documentKeySchema.parse("doc-b1-page-do-browser");
const DOC_FENCE = { incarnationId: "inc-page-do", openId: "open-page-do-1", keyEpoch: 1 };
const SESSION_ID = "revit-page-do-session";
const encoder = new TextEncoder();

const jsonReply = (payload: unknown, status = 200) => ({
  status,
  body: encoder.encode(JSON.stringify(payload)),
});

function rawHttp(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = nodeHttpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const PAGE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Page Do Witness</title><script>window.__errs=[];window.addEventListener("error",(e)=>window.__errs.push(e.message));</script><script src="/pages/pe.js"></script></head>
  <body>
    <h1>Page Do Witness</h1>
    <pe-do id="do-mutate" class="primary-action" data-testid="mutate-btn" aria-label="Run Script" key="op:scripting.execute" input='{"scriptContent":"WriteLine(\\"browser-ok\\");"}'>Run Script</pe-do>
    <pe-do id="do-bad-mode" key="op:scripting.execute" mode="safe" input='{"scriptContent":"WriteLine(\\"no-mode\\");"}'>Bad Mode</pe-do>
    <pe-do id="do-bad-perm" key="op:scripting.execute" permission-mode="ReadOnly" input='{"scriptContent":"WriteLine(\\"no-perm\\");"}'>Bad Perm</pe-do>
    <pe-do id="do-bad-rollback" key="op:scripting.execute" rollback input='{"scriptContent":"WriteLine(\\"no-rb\\");"}'>Bad Rollback</pe-do>
    <pe-do id="do-doc-query" key="op:revit.context.summary">Summary</pe-do>
    <pe-do id="do-host-query" key="op:host.status">Host Status</pe-do>
    <pe-do id="do-denied" key="op:aps.auth.token">APS Token</pe-do>
    <form><label for="field">Name</label><input id="field"><button>Submit</button></form>
    <button id="plain">Plain</button>
    <span data-pe-keep-focus><button id="keep">Keep</button></span>
    <button id="move">Edit name</button>
    <script>
      const field = document.querySelector("#field");
      let submits = 0, escapes = 0;
      document.querySelector("#move").onclick = () => field.focus();
      field.form.onsubmit = e => { e.preventDefault(); submits++; };
      field.onkeydown = e => { if (e.key === "Escape" && ++escapes === 1) e.preventDefault(); };
      const events = [];
      window.addEventListener("pe-do", (event) => {
        events.push({ id: event.target?.id ?? null, detail: event.detail });
      });
      const snapshot = () => ({
        origin: window.origin,
        hasPe: typeof window.pe === "object",
        errs: window.__errs ?? [],
        mutateState: document.querySelector("#do-mutate")?.getAttribute("data-state") ?? null,
        badModeState: document.querySelector("#do-bad-mode")?.getAttribute("data-state") ?? null,
        badModeStatus: document.querySelector("#do-bad-mode .pe-do-status")?.textContent ?? "",
        badPermState: document.querySelector("#do-bad-perm")?.getAttribute("data-state") ?? null,
        badPermStatus: document.querySelector("#do-bad-perm .pe-do-status")?.textContent ?? "",
        badRollbackState: document.querySelector("#do-bad-rollback")?.getAttribute("data-state") ?? null,
        badRollbackStatus: document.querySelector("#do-bad-rollback .pe-do-status")?.textContent ?? "",
        docQueryState: document.querySelector("#do-doc-query")?.getAttribute("data-state") ?? null,
        hostQueryState: document.querySelector("#do-host-query")?.getAttribute("data-state") ?? null,
        deniedState: document.querySelector("#do-denied")?.getAttribute("data-state") ?? null,
        events,
      });
      window.addEventListener("message", async (msg) => {
        const { reqId, action, selector } = msg.data ?? {};
        if (!reqId) return;
        let payload;
        try {
          if (action === "snapshot") {
            payload = snapshot();
          } else if (action === "point") {
            const box = document.querySelector(selector).getBoundingClientRect();
            payload = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          } else if (action === "focus") {
            // Queue the reply behind pe.js's click timer and its parent message.
            await new Promise(resolve => setTimeout(resolve, 0));
            payload = { active: document.activeElement.id, value: field.value, submits, escapes };
          } else if (action === "press") {
            payload = (await document.querySelector("#do-host-query").press().settled).state;
          } else if (action === "return") {
            pe.focusReturn();
            payload = true;
          } else if (action === "click") {
            const el = document.querySelector(selector);
            (el.querySelector("button") ?? el).click();
            payload = { clicked: selector };
          } else if (action === "probeDeniedAct") {
            try {
              const result = await window.pe.do("op:aps.auth.token", {});
              payload = { ok: true, result };
            } catch (error) {
              payload = { ok: false, message: error?.message ?? String(error), refusal: error?.refusal ?? null };
            }
          } else if (action === "probeDeniedCallMutation") {
            try {
              const result = await window.pe.read("scripting.execute", {
                scriptContent: 'WriteLine("nope");',
              });
              payload = { ok: true, result };
            } catch (error) {
              payload = { ok: false, message: error?.message ?? String(error), status: error?.status ?? null };
            }
          } else if (action === "probeScriptRollback") {
            const expectedDocument = await window.pe.documentAct();
            const data = await window.pe.script('WriteLine("preview");', {
              rollback: true,
              expectedDocument,
            });
            payload = { data, lastRun: window.pe.lastRun };
          } else if (action === "probeDiffSingleRun") {
            const expectedDocument = await window.pe.documentAct();
            payload = await window.pe.diff(
              { script: 'WriteLine("edit");', expect: [77], expectedDocument },
              ["Diameter"],
            );
          } else if (action === "probeRejectedScriptIntent") {
            const expectedDocument = await window.pe.documentAct();
            const runCase = async (fn) => {
              try {
                await fn();
                return { ok: true };
              } catch (error) {
                return { ok: false, message: error?.message ?? String(error) };
              }
            };
            payload = {
              scriptMode: await runCase(() =>
                window.pe.script('WriteLine("no");', { mode: "safe", expectedDocument }),
              ),
              scriptPerm: await runCase(() =>
                window.pe.script('WriteLine("no");', { permissionMode: "ReadOnly", expectedDocument }),
              ),
              scriptBadRollback: await runCase(() =>
                window.pe.script('WriteLine("no");', { rollback: "false", expectedDocument }),
              ),
              diffRollback: await runCase(() =>
                window.pe.diff(
                  { script: 'WriteLine("no");', rollback: true, expect: [77], expectedDocument },
                  ["Diameter"],
                ),
              ),
              diffMode: await runCase(() =>
                window.pe.diff(
                  { script: 'WriteLine("no");', mode: "safe", expect: [77], expectedDocument },
                  ["Diameter"],
                ),
              ),
              badModePress: document.querySelector("#do-bad-mode").press() ?? null,
              badPermPress: document.querySelector("#do-bad-perm").press() ?? null,
              badRollbackPress: document.querySelector("#do-bad-rollback").press() ?? null,
            };
          }
        } catch (error) {
          payload = { error: error?.message ?? String(error) };
        }
        window.parent.postMessage({ reqId, payload }, "*");
      });
    </script>
  </body>
</html>`;

const SHELL_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Host Shell</title></head>
  <body>
    <iframe id="page-frame" src="/pages/page-do-witness/?target=${encodeURIComponent(DOC_KEY)}" style="width:800px;height:600px"></iframe>
    <script>
      let nextReq = 1;
      const pending = new Map();
      const returns = [];
      window.addEventListener("message", (event) => {
        if (event.data?.kind === "pe.focus-return")
          returns.push({ origin: event.origin, mounted: event.source === document.querySelector("#page-frame").contentWindow });
        const { reqId, payload } = event.data ?? {};
        if (reqId && pending.has(reqId)) {
          const resolve = pending.get(reqId);
          pending.delete(reqId);
          resolve(payload);
        }
      });
      window.__askPage = (action, selector) =>
        new Promise((resolve, reject) => {
          const frame = document.querySelector("#page-frame");
          if (!frame?.contentWindow) return reject(new Error("iframe missing"));
          const reqId = nextReq++;
          const timer = setTimeout(() => {
            pending.delete(reqId);
            reject(new Error("iframe reply timeout"));
          }, 1500);
          pending.set(reqId, (val) => {
            clearTimeout(timer);
            resolve(action === "focus" ? { ...val, returns: returns.splice(0) } : val);
          });
          frame.contentWindow.postMessage({ reqId, action, selector }, "*");
        });
    </script>
  </body>
</html>`;

test("Chromium: Page focus return, <pe-do> op mutation sends 1 page.act and 0 page.call, pe.script/pe.diff run once without modes, op queries answer via act, denied ops refuse through act, and pe.call stays read-only", async () => {
  const dispatchedOps: Array<{ key: string; body: Record<string, unknown> }> = [];
  const wireRequests: Array<{ method: string; path: string; status?: number }> = [];
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-b1-page-do-browser-"));
  const stateDir = join(isolatedRoot, "state");
  const userHome = join(isolatedRoot, "user-home");
  const firmHome = join(isolatedRoot, "shared-drive", "Software", "Pe.Tools");
  const webRoot = join(isolatedRoot, "web-shell");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(userHome, "Pods"), { recursive: true });
  mkdirSync(firmHome, { recursive: true });
  mkdirSync(webRoot, { recursive: true });
  cpSync(join(repoRoot, "examples", "pods", "hydronic"), join(userHome, "Pods", "hydronic"), {
    recursive: true,
  });
  writeFileSync(join(webRoot, "index.html"), SHELL_HTML);

  const prevProductHome = process.env.PE_TOOLS_PRODUCT_HOME;
  const prevSharedRoot = process.env.PE_TOOLS_SHARED_ROOT;
  process.env.PE_TOOLS_PRODUCT_HOME = userHome;
  process.env.PE_TOOLS_SHARED_ROOT = firmHome;

  const baseOwnership = resolveDesktopHostConfig();
  const hostOwnership = {
    ...baseOwnership,
    rootPath: stateDir,
    stateTree: () => stateTree(stateDir),
  };
  const scope = Scope.makeUnsafe();
  const server = createServer();
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const readRuntime: DesktopReadRuntime = {};
  const dbPath = desktopPeDbPath(hostOwnership);
  const sseQueue = await settle(Queue.unbounded<string>());
  await settle(
    Queue.offer(
      sseQueue,
      JSON.stringify({
        incarnationId: DOC_FENCE.incarnationId,
        seq: 0,
        documents: [
          {
            openId: DOC_FENCE.openId,
            key: DOC_KEY,
            source: DOC_KEY,
            fence: DOC_FENCE,
            title: "Hospital.rvt",
            path: "/models/Hospital.rvt",
            isActive: true,
            isFamilyDocument: false,
            changeRevision: 1,
            projectHome: null,
          },
        ],
      }),
    ),
  );

  const sessionRef: RevitSessionRef = {
    sessionId: SESSION_ID,
    process: { id: process.pid, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-page-do" },
    year: 2026,
    sdkSessionId: "sdk-page-do",
    buildStamp: "page-do-test",
    selector: { lane: "dev", serviceName: "page-do-test", sourceRoot: null, installedRoot: null },
  };

  let detailReadCount = 0;
  let hydronicPipeDiameterMm = 25;
  const transportLayer = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.make({ sessions: [sessionRef], complete: true }).pipe(
        Stream.concat(Stream.never),
      ),
      events: () => Stream.fromQueue(sseQueue),
      exchange: (_sessionId: string, request: WireRequest) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        const opBody = ((body.body ?? body.request) as Record<string, unknown> | undefined) ?? {};
        dispatchedOps.push({ key: opKey, body: opBody });
        if (opKey === "host.ops.catalog") {
          return Effect.succeed(
            jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              result: {
                hostContractVersion: HOST_CONTRACT_VERSION,
                keys: [
                  "host.ops.catalog",
                  "scripting.execute",
                  "revit.context.summary",
                  "revit.detail.elements",
                  "mep.system.members",
                  "mep.segment.sizes",
                ],
              },
            }),
          );
        }
        if (opKey === "scripting.execute") {
          const isPreview = opBody.rollback === true;
          if (opBody.sourcePath === "pages/sizing/Heal.cs") {
            const inputObj = (opBody.input ?? {}) as {
              edits?: Array<{ uniqueId: string; expected: number; diameter: number }>;
            };
            const edits = Array.isArray(inputObj.edits) ? inputObj.edits : [];
            const prevMm = hydronicPipeDiameterMm;
            const nextMm = edits[0]?.diameter ?? prevMm;
            if (!isPreview) hydronicPipeDiameterMm = nextMm;
            return Effect.succeed(
              jsonReply({
                requestId,
                key: opKey,
                verdict: "ok",
                touched: isPreview
                  ? { kind: "rolledBack" }
                  : { kind: "wrote", created: [], modified: [101], deleted: [] },
                result: {
                  status: "Succeeded",
                  output: "hydronic-heal-ok",
                  diagnostics: [],
                  revitVersion: "2026",
                  targetFramework: "net8.0-windows",
                  executionId: requestId,
                  data: {
                    rows: edits.map((edit) => ({
                      uniqueId: edit.uniqueId,
                      before: prevMm,
                      after: edit.diameter,
                    })),
                  },
                  changes: {
                    added: { ids: [], total: 0 },
                    modified: { ids: [101], total: 1 },
                    deleted: { ids: [], total: 0 },
                    transactions: ["Hydronic sizing heal"],
                    kept: !isPreview,
                    summary: `Modified Pipe 101 (${prevMm} -> ${nextMm} mm)`,
                    overlapped: false,
                  },
                },
              }),
            );
          }
          return Effect.succeed(
            jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              touched: isPreview
                ? { kind: "rolledBack" }
                : { kind: "wrote", created: [], modified: [77, 88], deleted: [] },
              result: {
                status: "Succeeded",
                output: "browser-ok",
                diagnostics: [],
                revitVersion: "2026",
                targetFramework: "net8.0-windows",
                executionId: requestId,
                data: { edited: 2, rollback: isPreview },
                changes: {
                  added: { ids: [], total: 0 },
                  modified: { ids: [77, 88], total: 2 },
                  deleted: { ids: [], total: 0 },
                  transactions: ["Apply pipe diameters"],
                  kept: !isPreview,
                  summary: isPreview ? "Rolled back 2 modified elements" : "Modified 2 elements",
                  overlapped: false,
                },
              },
            }),
          );
        }
        if (opKey === "revit.detail.elements") {
          detailReadCount++;
          const query = opBody.query as { elementIds?: number[] } | undefined;
          const ids = query?.elementIds ?? [];
          const diameter = detailReadCount === 1 ? "25 mm" : "32 mm";
          return Effect.succeed(
            jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              result: {
                documentTitle: "Hospital.rvt",
                entries: ids.map((id) => ({
                  elementId: id,
                  elementUniqueId: `uid-${id}`,
                  name: `Pipe ${id}`,
                  categoryName: "Pipes",
                  typeName: "Standard",
                  requestedParameters: [
                    { name: "Diameter", rawValue: diameter, displayValue: diameter },
                  ],
                })),
              },
            }),
          );
        }
        if (opKey === "mep.system.members") {
          return Effect.succeed(
            jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              result: {
                systemUniqueId: "sys-1",
                systems: [
                  {
                    uniqueId: "sys-1",
                    name: "CHW-1",
                    domain: "piping",
                    source: {
                      state: "Value",
                      value: {
                        baseConnectorId: 1,
                        connectors: [{ connectorId: 1, peers: [{ uniqueId: "pipe-1" }] }],
                      },
                    },
                  },
                ],
                elements: [
                  {
                    uniqueId: "pipe-1",
                    elementId: 101,
                    name: "Pipe",
                    kind: "curve",
                    flowCubicFeetPerSecond: { state: "Value", value: 1 / 28.316846592 },
                    nominalDiameterFt: { state: "Value", value: hydronicPipeDiameterMm / 304.8 },
                    lengthFt: { state: "Value", value: 10 / 0.3048 },
                    segment: { state: "Value", value: { uniqueId: "seg-1" } },
                    connectors: [{ peers: [] }],
                  },
                ],
              },
            }),
          );
        }
        if (opKey === "mep.segment.sizes") {
          return Effect.succeed(
            jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              result: {
                segments: [
                  {
                    uniqueId: "seg-1",
                    sizes: [
                      { nominalDiameterFt: 25 / 304.8, innerDiameterFt: 25 / 304.8 },
                      { nominalDiameterFt: 32 / 304.8, innerDiameterFt: 32 / 304.8 },
                    ],
                  },
                ],
              },
            }),
          );
        }
        if (opKey === "revit.context.summary") {
          return Effect.succeed(
            jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              result: {
                documentTitle: "Hospital.rvt",
                activeViewName: "Level 1",
                isFamilyDocument: false,
                document: {
                  title: "Hospital.rvt",
                  isFamilyDocument: false,
                },
              },
            }),
          );
        }
        return Effect.succeed(jsonReply({ requestId, key: opKey, verdict: "ok", result: {} }));
      },
    }),
  );

  const coreLayer = desktopHostLayer(hostOwnership, {
    readRuntime,
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      revitTransportLayer: transportLayer,
      principalVerifier: { port: () => port },
    },
  });
  const { routes, services } = makePeAppLayer(
    {
      config: hostOwnership,
      coreLayer,
      readRuntime,
      capabilities: { ...toDesktopCapabilities(hostOwnership), revit: true },
      lifecycle: { handle },
      webRoot,
    },
    () => port,
  );
  const fullServices = services.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
  );
  const serviceContext = await settle(Layer.build(fullServices).pipe(Scope.provide(scope)));
  const serviceLayer = Layer.succeedContext(serviceContext);
  const httpEffect = await settle(
    HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(Scope.provide(scope)),
  );
  const handler = await settle(
    NodeHttpServer.makeHandler(httpEffect, { scope }).pipe(Effect.provide(serviceLayer)),
  );
  server.on("request", (req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const entry: { method: string; path: string; status?: number } = {
      method: req.method ?? "GET",
      path,
    };
    wireRequests.push(entry);
    res.on("finish", () => {
      entry.status = res.statusCode;
    });
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  port = addr && typeof addr !== "string" ? addr.port : 0;

  const claimed = await serviceCredentials.claimServiceHost(productRoot(baseOwnership), {
    name: hostOwnership.serviceName,
    port,
    version: "0.0.0-test",
    lane: hostOwnership.lane,
    sourceRoot: hostOwnership.sourceRoot ?? undefined,
    executablePath: process.execPath,
    shutdown: hostProcessIdentity.shutdownPath,
    health: hostProcessIdentity.healthPath,
    policy: { evicts: [] },
  });
  if (!claimed.claimed) throw new Error("Failed to claim test service host");
  Deferred.doneUnsafe(handle, Effect.succeed(claimed.handle));

  const fleet = Context.get(serviceContext, RevitFleet);
  const journal = Context.get(serviceContext, ActionJournal);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const roster = await settle(fleet.roster);
    if (roster.documents.some((d) => d.act.key === DOC_KEY)) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const humanCtx = mintContext({ kind: "human", via: "local" });
  try {
    const pubId = randomUUID();
    const pubRes = await rawHttp(`${baseUrl}/actions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(humanCtx),
      },
      body: JSON.stringify({
        id: pubId,
        key: "page.publish",
        target: { kind: "host" },
        input: {
          kind: "page",
          slug: "page-do-witness",
          title: "Page Do Witness",
          html: PAGE_HTML,
        },
      }),
    });
    expect([200, 202], pubRes.text).toContain(pubRes.status);
    const pubReceipt = await settle(journal.wait(pubId));
    expect(pubReceipt.state).toBe("succeeded");

    const browser = await openBrowser({ mode: "headless" });
    try {
      const page = await browser.page();
      const errors: string[] = [];
      page.subscribe(({ method, params }) => {
        if (method === "Runtime.exceptionThrown") {
          const event = params as {
            exceptionDetails?: { text?: string; exception?: { description?: string } };
          };
          errors.push(
            event.exceptionDetails?.exception?.description ??
              event.exceptionDetails?.text ??
              "exception",
          );
        }
      });
      await page.send("Runtime.enable");

      const nav = await page.send("Page.navigate", { url: `${baseUrl}/` });
      expect(nav.errorText).toBeUndefined();

      type PageSnapshot = {
        origin: string;
        hasPe: boolean;
        mutateState: string | null;
        badModeState: string | null;
        badModeStatus: string;
        badPermState: string | null;
        badPermStatus: string;
        badRollbackState: string | null;
        badRollbackStatus: string;
        docQueryState: string | null;
        hostQueryState: string | null;
        deniedState: string | null;
        events: Array<{
          id: string | null;
          detail: { state: string; receipt?: { result?: unknown } };
        }>;
      };

      const askPage = async <T>(action: string, selector: string | null = null): Promise<T> =>
        JSON.parse(
          await page.evaluate(
            async ({ a, s }: { a: string; s: string | null }) =>
              JSON.stringify(
                await (
                  window as unknown as {
                    __askPage: (action: string, selector: string | null) => Promise<unknown>;
                  }
                ).__askPage(a, s),
              ),
            { a: action, s: selector },
          ),
        ) as T;

      // Wait for the sandboxed Page iframe to boot pe.js and resolve all <pe-do> buttons.
      await expect
        .poll(
          async () => {
            try {
              const snap = await askPage<PageSnapshot & { errs?: string[] }>("snapshot");
              return {
                origin: snap.origin,
                hasPe: snap.hasPe,
                errs: snap.errs ?? [],
                mutateState: snap.mutateState,
                docQueryState: snap.docQueryState,
                hostQueryState: snap.hostQueryState,
                deniedState: snap.deniedState,
                wire: wireRequests.filter((r) => r.path.includes("pe.js")).slice(-3),
              };
            } catch {
              return { waiting: true, wire: wireRequests.slice(-8) };
            }
          },
          { timeout: 6_000 },
        )
        .toEqual({
          origin: "null",
          hasPe: true,
          errs: [],
          mutateState: "ready",
          docQueryState: "ready",
          hostQueryState: "ready",
          deniedState: "ready",
          wire: [{ method: "GET", path: "/pages/pe.js", status: 200 }],
        });

      const countDoor = (suffix: "/act" | "/call") =>
        wireRequests.filter(
          (r) => r.method === "POST" && r.path === `/pages/page-do-witness${suffix}`,
        ).length;

      // 1. Click <pe-do id="do-mutate"> (op:scripting.execute): MUST send 1 page.act and 0 page.call!
      wireRequests.length = 0;
      await askPage("click", "#do-mutate");
      await expect
        .poll(
          async () =>
            (await askPage<PageSnapshot>("snapshot")).events.find((e) => e.id === "do-mutate")
              ?.detail.state ?? null,
          { timeout: 15_000 },
        )
        .toBe("succeeded");
      expect(countDoor("/act")).toBe(1);
      expect(countDoor("/call")).toBe(0);
      const firstScriptCalls = dispatchedOps.filter((d) => d.key === "scripting.execute");
      expect(firstScriptCalls).toHaveLength(1);
      expect(firstScriptCalls[0]!.body.suppressDialogs).toBe(true);
      expect(firstScriptCalls[0]!.body).not.toHaveProperty("permissionMode");
      expect(firstScriptCalls[0]!.body).not.toHaveProperty("caller");
      expect(firstScriptCalls[0]!.body).not.toHaveProperty("holdOrigin");

      // 1b. `pe.script` with optional `rollback: true` runs ONCE with no mode/permissionMode and keeps result + changes!
      wireRequests.length = 0;
      const preview = await askPage<{
        data?: { edited: number; rollback: boolean };
        lastRun?: { changes?: { kept?: boolean } };
        error?: string;
      }>("probeScriptRollback");
      expect(preview.data, JSON.stringify(preview)).toEqual({ edited: 2, rollback: true });
      expect(preview.lastRun?.changes?.kept).toBe(false);
      expect(countDoor("/act")).toBe(1);
      const previewScriptCalls = dispatchedOps.filter((d) => d.key === "scripting.execute");
      expect(previewScriptCalls).toHaveLength(2);
      expect(previewScriptCalls[1]!.body.rollback).toBe(true);
      expect(previewScriptCalls[1]!.body.suppressDialogs).toBe(true);
      expect(previewScriptCalls[1]!.body).not.toHaveProperty("permissionMode");

      // 1c. `pe.diff` executes ONE native run (no hidden dry run), returns truthful before/after rows + unread count!
      wireRequests.length = 0;
      detailReadCount = 0;
      const diff = await askPage<{
        data: { edited: number; rollback: boolean };
        changes: { kept: boolean; modified: { ids: number[]; total: number } };
        elements: Array<{ id: number; change: string }>;
        rows: Array<{ id: number; parameter: string; before: string | null; after: string | null }>;
        unread: number;
        truncated: boolean;
      }>("probeDiffSingleRun");
      expect(countDoor("/act")).toBe(1);
      expect(dispatchedOps.filter((d) => d.key === "scripting.execute")).toHaveLength(3);
      expect(diff.data).toEqual({ edited: 2, rollback: false });
      expect(diff.changes.kept).toBe(true);
      expect(diff.rows).toContainEqual({
        id: 77,
        change: "modified",
        parameter: "Diameter",
        before: "25 mm",
        after: "32 mm",
      });
      expect(diff.unread).toBe(1);
      expect(diff.truncated).toBe(false);

      // 1d. Unsupported preview intent / control attributes refuse BEFORE any HTTP /act or Revit dispatch!
      wireRequests.length = 0;
      const scriptsBeforeRejects = dispatchedOps.filter(
        (d) => d.key === "scripting.execute",
      ).length;
      const detailReadsBeforeRejects = detailReadCount;
      const rejectedSnap = await askPage<PageSnapshot>("snapshot");
      expect(rejectedSnap.badModeState).toBe("refused");
      expect(rejectedSnap.badModeStatus).toMatch(/mode/);
      expect(rejectedSnap.badPermState).toBe("refused");
      expect(rejectedSnap.badPermStatus).toMatch(/permission-mode/);
      expect(rejectedSnap.badRollbackState).toBe("refused");
      expect(rejectedSnap.badRollbackStatus).toMatch(/rollback/);
      await askPage("click", "#do-bad-mode");
      await askPage("click", "#do-bad-perm");
      await askPage("click", "#do-bad-rollback");
      const rejectedProbes = await askPage<{
        scriptMode: { ok: boolean; message?: string };
        scriptPerm: { ok: boolean; message?: string };
        scriptBadRollback: { ok: boolean; message?: string };
        diffRollback: { ok: boolean; message?: string };
        diffMode: { ok: boolean; message?: string };
        badModePress: unknown;
        badPermPress: unknown;
        badRollbackPress: unknown;
      }>("probeRejectedScriptIntent");
      expect(rejectedProbes.scriptMode.ok).toBe(false);
      expect(rejectedProbes.scriptMode.message).toMatch(/mode/);
      expect(rejectedProbes.scriptPerm.ok).toBe(false);
      expect(rejectedProbes.scriptPerm.message).toMatch(/permissionMode/);
      expect(rejectedProbes.scriptBadRollback.ok).toBe(false);
      expect(rejectedProbes.scriptBadRollback.message).toMatch(/boolean/);
      expect(rejectedProbes.diffRollback.ok).toBe(false);
      expect(rejectedProbes.diffRollback.message).toMatch(
        /pe\.script\(keyOrPath,\s*\{\s*input,\s*rollback:\s*true,\s*expectedDocument\s*\}\)/,
      );
      expect(rejectedProbes.diffMode.ok).toBe(false);
      expect(rejectedProbes.diffMode.message).toMatch(/mode/);
      expect(rejectedProbes.badModePress).toBeNull();
      expect(rejectedProbes.badPermPress).toBeNull();
      expect(rejectedProbes.badRollbackPress).toBeNull();
      expect(countDoor("/act")).toBe(0);
      expect(dispatchedOps.filter((d) => d.key === "scripting.execute")).toHaveLength(
        scriptsBeforeRejects,
      );
      expect(detailReadCount).toBe(detailReadsBeforeRejects);

      // 2. Click <pe-do id="do-doc-query"> (op:revit.context.summary): MUST send 1 page.act and 0 page.call!
      wireRequests.length = 0;
      await askPage("click", "#do-doc-query");
      await expect
        .poll(
          async () => {
            const found = (await askPage<PageSnapshot>("snapshot")).events.find(
              (e) => e.id === "do-doc-query",
            );
            return found
              ? { state: found.detail.state, result: found.detail.receipt?.result }
              : null;
          },
          { timeout: 15_000 },
        )
        .toMatchObject({
          state: "succeeded",
          result: { documentTitle: "Hospital.rvt", activeViewName: "Level 1" },
        });
      expect(countDoor("/act")).toBe(1);
      expect(countDoor("/call")).toBe(0);

      // 3. Click <pe-do id="do-host-query"> (op:host.status): documentless op query via act (1 act, 0 call)!
      wireRequests.length = 0;
      await askPage("click", "#do-host-query");
      await expect
        .poll(
          async () =>
            (await askPage<PageSnapshot>("snapshot")).events.find((e) => e.id === "do-host-query")
              ?.detail.state ?? null,
          { timeout: 15_000 },
        )
        .toBe("succeeded");
      expect(countDoor("/act")).toBe(1);
      expect(countDoor("/call")).toBe(0);

      // 4. Click <pe-do id="do-denied" key="op:aps.auth.token"> -> 1 page.act, 0 page.call, refused!
      wireRequests.length = 0;
      await askPage("click", "#do-denied");
      await expect
        .poll(
          async () => {
            const found = (await askPage<PageSnapshot>("snapshot")).events.find(
              (e) => e.id === "do-denied",
            );
            return found
              ? {
                  state: found.detail.state,
                  error: (found.detail as { error?: string | null }).error ?? null,
                }
              : null;
          },
          { timeout: 10_000 },
        )
        .toMatchObject({
          state: "refused",
          error: expect.stringMatching(/Autodesk token/),
        });
      expect(countDoor("/act")).toBe(1);
      expect(countDoor("/call")).toBe(0);

      // 4b. Also invoke `pe.do("op:aps.auth.token")` directly -> 1 page.act, 0 page.call, refused!
      wireRequests.length = 0;
      const deniedAct = await askPage<{
        ok: boolean;
        message?: string;
        refusal?: { code?: string } | null;
      }>("probeDeniedAct");
      expect(deniedAct.ok).toBe(false);
      expect(deniedAct.message).toMatch(/Autodesk token/);
      expect(countDoor("/act")).toBe(1);
      expect(countDoor("/call")).toBe(0);

      // 5. Raw mutation via `pe.read("scripting.execute", ...)` -> refused 403 on read-only page.call door!
      wireRequests.length = 0;
      const deniedCall = await askPage<{
        ok: boolean;
        message?: string;
        status?: number | null;
      }>("probeDeniedCallMutation");
      expect(deniedCall.ok).toBe(false);
      expect(deniedCall.message).toMatch(/Read|grant\.context-cannot-hold|403/i);
      expect(countDoor("/call")).toBe(1);
      expect(countDoor("/act")).toBe(0);
      expect(dispatchedOps.filter((d) => d.key === "scripting.execute")).toHaveLength(3);

      // Trusted input exercises Page → parent emission. Only WebView2 can prove the native relay.
      const offset = await page.evaluate(() => {
        const frame = document.querySelector("iframe")!;
        const box = frame.getBoundingClientRect();
        return { x: box.x + frame.clientLeft, y: box.y + frame.clientTop };
      });
      const click = async (selector: string) => {
        const point = await askPage<{ x: number; y: number }>("point", selector);
        const x = offset.x + point.x,
          y = offset.y + point.y;
        for (const type of ["mousePressed", "mouseReleased"] as const)
          await page.send("Input.dispatchMouseEvent", {
            type,
            x,
            y,
            button: "left",
            clickCount: 1,
          });
      };
      const focus = async (count: number, state: Record<string, unknown> = {}) => {
        expect(await askPage("focus")).toMatchObject({
          ...state,
          returns: Array.from({ length: count }, () => ({ origin: "null", mounted: true })),
        });
      };
      const { press } = gestures(page);
      await click("#plain");
      await focus(1, { active: "plain" });
      await click("#keep");
      await focus(0, { active: "keep" });
      await click("#move");
      await focus(0, { active: "field" });
      await click("#field");
      await press("a");
      await focus(0, { active: "field", value: "a" });
      await press("Escape");
      await focus(0, { escapes: 1 });
      await press("Escape");
      await focus(1, { escapes: 2 });
      await press("Enter");
      await focus(1, { active: "field", submits: 1 });
      expect(await askPage("press")).toBe("succeeded");
      await focus(0, { active: "field" });
      await click("#plain");
      await focus(1, { active: "plain" });
      expect(await askPage("press")).toBe("succeeded");
      await focus(1);
      await click("label");
      await focus(0, { active: "field" });
      await askPage("return");
      await focus(1);
      await click("#do-host-query button");
      await expect
        .poll(async () =>
          (await askPage<PageSnapshot>("snapshot")).events
            .filter((e) => e.id === "do-host-query")
            .map((e) => e.detail.state),
        )
        .toEqual(Array(4).fill("succeeded"));
      await focus(2); // Trusted click and settled action.

      // 6. Load the real shipped Hydronic sizing Page inside a real same-host iframe (opaque origin):
      //    (a) Read system populates PageState; choosing 32 mm and clicking Apply runs Heal.cs ONCE
      //        with captured podDirectory + suppressDialogs:true (no permissionMode) and performs
      //        independent mep.system.members readback updating the table to 32 mm;
      //    (b) Choosing 25 mm then reopening the document via real SSE refuses Apply before dispatch!
      await page.evaluate(
        (src: string) => {
          const frame = document.createElement("iframe");
          frame.id = "hydronic-frame";
          frame.src = src;
          frame.style.width = "900px";
          frame.style.height = "700px";
          document.body.appendChild(frame);
          return true;
        },
        `/pages/hydronic--sizing/?target=${encodeURIComponent(DOC_KEY)}`,
      );
      let hydronicTargetId: string | undefined;
      await expect
        .poll(
          async () => {
            const targets = await browser.targets();
            const found = targets.find((t) => t.url.includes("/pages/hydronic--sizing/"));
            hydronicTargetId = found?.id;
            return found?.id ?? null;
          },
          { timeout: 10_000 },
        )
        .not.toBeNull();
      const hydronicPage = await browser.page({ targetId: hydronicTargetId! });
      try {
        await expect
          .poll(
            () =>
              hydronicPage.evaluate(() =>
                Array.from(document.querySelectorAll("button")).map(
                  (b) => b.textContent?.trim() ?? "",
                ),
              ),
            { timeout: 10_000 },
          )
          .toContain("Read system");
        expect(await hydronicPage.evaluate(() => window.origin)).toBe("null");
        await hydronicPage.evaluate(() => {
          const btn = Array.from(document.querySelectorAll("button")).find(
            (b) => b.textContent?.trim() === "Read system",
          );
          (btn as HTMLButtonElement).click();
          return true;
        });
        await expect
          .poll(
            () =>
              hydronicPage.evaluate(
                () => document.querySelector('select[aria-label="Diameter for Pipe 101"]') !== null,
              ),
            { timeout: 10_000 },
          )
          .toBe(true);
        await hydronicPage.evaluate(() => {
          const sel = document.querySelector(
            'select[aria-label="Diameter for Pipe 101"]',
          ) as HTMLSelectElement;
          const setter = Object.getOwnPropertyDescriptor(
            HTMLSelectElement.prototype,
            "value",
          )!.set!;
          setter.call(sel, "32");
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        });
        await expect
          .poll(
            () =>
              hydronicPage.evaluate(() => {
                const btn = Array.from(document.querySelectorAll("button")).find(
                  (b) => b.textContent?.trim() === "Apply chosen diameters",
                ) as HTMLButtonElement | undefined;
                return !!btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true";
              }),
            { timeout: 5_000 },
          )
          .toBe(true);

        // (a) Apply chosen diameters on the unchanged opening -> 1 Heal.cs run + independent readback!
        const hydronicMemberReadsBeforeApply = dispatchedOps.filter(
          (d) => d.key === "mep.system.members",
        ).length;
        const scriptsBeforeFirstApply = dispatchedOps.filter(
          (d) => d.key === "scripting.execute",
        ).length;
        await hydronicPage.evaluate(() => {
          const btn = Array.from(document.querySelectorAll("button")).find(
            (b) => b.textContent?.trim() === "Apply chosen diameters",
          );
          (btn as HTMLButtonElement).click();
          return true;
        });
        await expect
          .poll(() => hydronicPage.evaluate(() => document.body.textContent ?? ""), {
            timeout: 10_000,
          })
          .toContain('"after": 32');
        await expect
          .poll(
            () =>
              hydronicPage.evaluate(() =>
                Array.from(document.querySelectorAll("tbody tr td")).map(
                  (td) => td.textContent?.trim() ?? "",
                ),
              ),
            { timeout: 10_000 },
          )
          .toContain("32");
        const healDispatches = dispatchedOps
          .filter((d) => d.key === "scripting.execute")
          .slice(scriptsBeforeFirstApply);
        expect(healDispatches).toHaveLength(1);
        expect(healDispatches[0]!.body.sourcePath).toBe("pages/sizing/Heal.cs");
        expect(healDispatches[0]!.body.podDirectory).toBe(join(userHome, "Pods", "hydronic"));
        expect(healDispatches[0]!.body.suppressDialogs).toBe(true);
        expect(healDispatches[0]!.body).not.toHaveProperty("permissionMode");
        expect(dispatchedOps.filter((d) => d.key === "mep.system.members").length).toBeGreaterThan(
          hydronicMemberReadsBeforeApply,
        );
        expect(hydronicPipeDiameterMm).toBe(32);

        // (b) Choose 25 mm, then reopen document with a new openId via real SSE before Apply.
        await hydronicPage.evaluate(() => {
          const sel = document.querySelector(
            'select[aria-label="Diameter for Pipe 101"]',
          ) as HTMLSelectElement;
          const setter = Object.getOwnPropertyDescriptor(
            HTMLSelectElement.prototype,
            "value",
          )!.set!;
          setter.call(sel, "25");
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        });
        await expect
          .poll(
            () =>
              hydronicPage.evaluate(() => {
                const btn = Array.from(document.querySelectorAll("button")).find(
                  (b) => b.textContent?.trim() === "Apply chosen diameters",
                ) as HTMLButtonElement | undefined;
                return !!btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true";
              }),
            { timeout: 5_000 },
          )
          .toBe(true);
        await settle(
          Queue.offer(
            sseQueue,
            JSON.stringify({
              event: "snapshot",
              incarnationId: DOC_FENCE.incarnationId,
              seq: 1,
              documents: [
                {
                  openId: "open-page-do-2",
                  key: DOC_KEY,
                  source: DOC_KEY,
                  fence: { ...DOC_FENCE, openId: "open-page-do-2", keyEpoch: 2 },
                  title: "Hospital.rvt",
                  path: "/models/Hospital.rvt",
                  isActive: true,
                  isFamilyDocument: false,
                  changeRevision: 2,
                  projectHome: null,
                },
              ],
            }),
          ),
        );
        await expect
          .poll(async () => (await settle(fleet.roster)).documents[0]?.act.fence.openId ?? null, {
            timeout: 5_000,
          })
          .toBe("open-page-do-2");

        const hydronicActsBefore = wireRequests.filter(
          (r) => r.method === "POST" && r.path === "/pages/hydronic--sizing/act",
        ).length;
        const scriptsBeforeHydronicApply = dispatchedOps.filter(
          (d) => d.key === "scripting.execute",
        ).length;
        await hydronicPage.evaluate(() => {
          const btn = Array.from(document.querySelectorAll("button")).find(
            (b) => b.textContent?.trim() === "Apply chosen diameters",
          );
          (btn as HTMLButtonElement).click();
          return true;
        });
        await expect
          .poll(
            () =>
              hydronicPage.evaluate(
                () => document.querySelector('[role="status"]')?.textContent?.trim() ?? "",
              ),
            { timeout: 5_000 },
          )
          .toContain("The document changed");
        expect(
          wireRequests.filter(
            (r) => r.method === "POST" && r.path === "/pages/hydronic--sizing/act",
          ),
        ).toHaveLength(hydronicActsBefore);
        expect(dispatchedOps.filter((d) => d.key === "scripting.execute")).toHaveLength(
          scriptsBeforeHydronicApply,
        );
      } finally {
        await hydronicPage.release();
      }
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  } finally {
    retireContext(humanCtx);
    await claimed.handle.release();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await settle(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    if (prevProductHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
    else process.env.PE_TOOLS_PRODUCT_HOME = prevProductHome;
    if (prevSharedRoot === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
    else process.env.PE_TOOLS_SHARED_ROOT = prevSharedRoot;
    closeSharedPeDb(dbPath);
  }
}, 60_000);
