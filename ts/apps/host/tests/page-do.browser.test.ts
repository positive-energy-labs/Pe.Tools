import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { gestures, openBrowser } from "@pe/browser";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reveal } from "@pe/host-contracts/credential-read";
import { expect, test, vi } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { settle } from "./effect-test.ts";
import { Effect } from "effect";
import { bootHost, DOC_KEY, DOC_FENCE, SESSION_ID, rawHttp, jsonReply } from "./action-host.ts";
import { writeRecord, wrote, type WriteReceipt } from "./write-record.ts";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const PAGE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Page Do Witness</title><script>window.__errs=[];window.addEventListener("error",(e)=>window.__errs.push(e.message));</script><script src="/pages/pe.js"></script><script src="/pages/revit.js"></script></head>
  <body>
    <h1>Page Do Witness</h1>
    <pe-do id="do-mutate" class="primary-action" data-testid="mutate-btn" aria-label="Run Script" key="op:scripting.execute" input='{"scriptContent":"WriteLine(\\"browser-ok\\");"}'>Run Script</pe-do>
    <pe-do id="do-bad-mode" key="op:scripting.execute" mode="safe" input='{"scriptContent":"WriteLine(\\"no-mode\\");"}'>Bad Mode</pe-do>
    <pe-do id="do-bad-perm" key="op:scripting.execute" permission-mode="ReadOnly" input='{"scriptContent":"WriteLine(\\"no-perm\\");"}'>Bad Perm</pe-do>
    <pe-do id="do-bad-rollback" key="op:scripting.execute" rollback input='{"scriptContent":"WriteLine(\\"no-rb\\");"}'>Bad Rollback</pe-do>
    <pe-do id="do-doc-query" key="op:revit.context.summary">Summary</pe-do>
    <pe-do id="do-host-query" key="op:host.status">Host Status</pe-do>
    <pe-do id="do-denied" key="op:pod.member.read">Member without input</pe-do>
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
        warning: window.rv?.render(window.rv.fromWarnings([{severity:"Warning", description:"Duct disconnected", elementIds:[623]}]))?.includes("Duct disconnected"),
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
          } else if (action === "probeDeniedAct") {
            try {
              const result = await window.pe.do("op:pod.member.read", {});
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
          returns.push({ origin: event.origin, mounted: event.source === document.querySelector("iframe")?.contentWindow });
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

test("Chromium: same-origin Page focus, attributed Do, script and diff, read-only call and stale Hydronic edits", async () => {
  const dispatchedOps: Array<{ key: string; body: Record<string, unknown> }> = [];
  const wireRequests: Array<{ method: string; path: string; page?: string; status?: number }> = [];
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-b1-page-do-browser-"));
  const userHome = join(isolatedRoot, "user-home");
  const webRoot = join(isolatedRoot, "web-shell");
  mkdirSync(join(userHome, "Pods"), { recursive: true });
  mkdirSync(webRoot, { recursive: true });
  cpSync(join(repoRoot, "examples", "pods", "hydronic"), join(userHome, "Pods", "hydronic"), {
    recursive: true,
  });
  writeFileSync(join(webRoot, "index.html"), SHELL_HTML);

  let detailReadCount = 0;
  let hydronicPipeDiameterMm = 25;
  const host = await bootHost({
    isolatedRoot,
    webRoot,
    onRequest(req, res) {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const entry: { method: string; path: string; page?: string; status?: number } = {
        method: req.method ?? "GET",
        ...(req.headers["x-pe-page"] && { page: String(req.headers["x-pe-page"]) }),
        path,
      };
      wireRequests.push(entry);
      res.on("finish", () => {
        entry.status = res.statusCode;
      });
      return false;
    },
    exchange: (_sessionId, request) => {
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
                : wrote(["Hydronic sizing heal"], { modified: [101] }),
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
                changes: writeRecord(
                  ["Hydronic sizing heal"],
                  { modified: [101] },
                  { kept: !isPreview, summary: `Modified Pipe 101 (${prevMm} -> ${nextMm} mm)` },
                ),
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
              : wrote(["Apply pipe diameters"], { modified: [77, 88] }),
            result: {
              status: "Succeeded",
              output: "browser-ok",
              diagnostics: [],
              revitVersion: "2026",
              targetFramework: "net8.0-windows",
              executionId: requestId,
              data: { edited: 2, rollback: isPreview },
              changes: writeRecord(
                ["Apply pipe diameters"],
                { modified: [77, 88] },
                {
                  kept: !isPreview,
                  summary: isPreview ? "Rolled back 2 modified elements" : "Modified 2 elements",
                },
              ),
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
  });
  const { baseUrl, journal } = host;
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
        warning: boolean;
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

      await expect
        .poll(
          async () => {
            try {
              const snap = await askPage<PageSnapshot & { errs?: string[] }>("snapshot");
              return {
                origin: snap.origin,
                hasPe: snap.hasPe,
                warning: snap.warning,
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
          origin: baseUrl,
          hasPe: true,
          warning: true,
          errs: [],
          mutateState: "ready",
          docQueryState: "ready",
          hostQueryState: "ready",
          deniedState: "ready",
          wire: [{ method: "GET", path: "/pages/pe.js", status: 200 }],
        });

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
      const countDoor = (suffix: "/pe/do" | "/call" | "/pe/reads/value") =>
        wireRequests.filter(
          (r) => r.method === "POST" && r.path === suffix && r.page === "page-do-witness",
        ).length;

      wireRequests.length = 0;
      await click("#do-mutate button");
      await expect
        .poll(
          async () =>
            (await askPage<PageSnapshot>("snapshot")).events.find((e) => e.id === "do-mutate")
              ?.detail.state ?? null,
          { timeout: 15_000 },
        )
        .toBe("succeeded");
      expect(countDoor("/pe/do")).toBe(1);
      expect(countDoor("/call")).toBe(0);
      const firstEvent = (await askPage<PageSnapshot>("snapshot")).events.find(
        (e) => e.id === "do-mutate",
      );
      expect(firstEvent?.detail.receipt).toMatchObject({
        caller: {
          kind: "page",
          page: "page:@pages/page-do-witness",
          initiator: { kind: "human", via: "local" },
        },
        target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
      });
      const firstScriptCalls = dispatchedOps.filter((d) => d.key === "scripting.execute");
      expect(firstScriptCalls).toHaveLength(1);
      expect(firstScriptCalls[0]!.body.suppressDialogs).toBe(true);
      expect(firstScriptCalls[0]!.body).not.toHaveProperty("permissionMode");
      expect(firstScriptCalls[0]!.body).not.toHaveProperty("caller");
      expect(firstScriptCalls[0]!.body).not.toHaveProperty("holdOrigin");

      wireRequests.length = 0;
      const preview = await askPage<{
        data?: { edited: number; rollback: boolean };
        lastRun?: { changes?: { kept?: boolean } };
        error?: string;
      }>("probeScriptRollback");
      expect(preview.data, JSON.stringify(preview)).toEqual({ edited: 2, rollback: true });
      expect(preview.lastRun?.changes?.kept).toBe(false);
      expect(countDoor("/pe/do")).toBe(1);
      const previewScriptCalls = dispatchedOps.filter((d) => d.key === "scripting.execute");
      expect(previewScriptCalls).toHaveLength(2);
      expect(previewScriptCalls[1]!.body.rollback).toBe(true);
      expect(previewScriptCalls[1]!.body.suppressDialogs).toBe(true);
      expect(previewScriptCalls[1]!.body).not.toHaveProperty("permissionMode");

      wireRequests.length = 0;
      detailReadCount = 0;
      const diff = await askPage<{
        data: { edited: number; rollback: boolean };
        changes: WriteReceipt;
        elements: Array<{ id: number; change: string }>;
        rows: Array<{ id: number; parameter: string; before: string | null; after: string | null }>;
        unread: number;
        truncated: boolean;
      }>("probeDiffSingleRun");
      expect(countDoor("/pe/do")).toBe(1);
      expect(dispatchedOps.filter((d) => d.key === "scripting.execute")).toHaveLength(3);
      expect(diff.data).toEqual({ edited: 2, rollback: false });
      expect(diff.changes.kept).toBe(true);
      expect(diff.changes.modified.elements.map((element) => element.id)).toEqual([77, 88]);
      expect(diff.elements.map((element) => element.id)).toEqual([77, 88]);
      expect(diff.rows).toContainEqual({
        id: 77,
        change: "modified",
        parameter: "Diameter",
        before: "25 mm",
        after: "32 mm",
      });
      expect(diff.unread).toBe(1);
      expect(diff.truncated).toBe(false);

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
      await click("#do-bad-mode button");
      await click("#do-bad-perm button");
      await click("#do-bad-rollback button");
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
      expect(countDoor("/pe/do")).toBe(0);
      expect(dispatchedOps.filter((d) => d.key === "scripting.execute")).toHaveLength(
        scriptsBeforeRejects,
      );
      expect(detailReadCount).toBe(detailReadsBeforeRejects);

      wireRequests.length = 0;
      await click("#do-doc-query button");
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
      expect(countDoor("/pe/do")).toBe(1);
      expect(countDoor("/call")).toBe(0);

      wireRequests.length = 0;
      await click("#do-host-query button");
      await expect
        .poll(
          async () =>
            (await askPage<PageSnapshot>("snapshot")).events.find((e) => e.id === "do-host-query")
              ?.detail.state ?? null,
          { timeout: 15_000 },
        )
        .toBe("succeeded");
      expect(countDoor("/pe/do")).toBe(1);
      expect(countDoor("/call")).toBe(0);

      wireRequests.length = 0;
      await click("#do-denied button");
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
          error: expect.stringMatching(/Missing key/),
        });
      expect(countDoor("/pe/do")).toBe(1);
      expect(countDoor("/call")).toBe(0);

      wireRequests.length = 0;
      const deniedAct = await askPage<{
        ok: boolean;
        message?: string;
        refusal?: { code?: string } | null;
      }>("probeDeniedAct");
      expect(deniedAct.ok).toBe(false);
      expect(deniedAct.message).toMatch(/Missing key/);
      expect(countDoor("/pe/do")).toBe(1);
      expect(countDoor("/call")).toBe(0);

      wireRequests.length = 0;
      const deniedCall = await askPage<{
        ok: boolean;
        message?: string;
        status?: number | null;
      }>("probeDeniedCallMutation");
      expect(deniedCall.ok).toBe(false);
      expect(deniedCall.status).toBe(409);
      expect(countDoor("/pe/reads/value")).toBe(1);
      expect(countDoor("/call")).toBe(0);
      expect(countDoor("/pe/do")).toBe(0);
      expect(dispatchedOps.filter((d) => d.key === "scripting.execute")).toHaveLength(3);

      await askPage("focus");
      const focus = async (count: number, state: Record<string, unknown> = {}) => {
        expect(await askPage("focus")).toMatchObject({
          ...state,
          returns: Array.from({ length: count }, () => ({ origin: baseUrl, mounted: true })),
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
      await focus(2);

      await page.evaluate(
        (src: string) => {
          const frame = document.createElement("iframe");
          frame.id = "hydronic-frame";
          frame.src = src;
          frame.style.width = "900px";
          frame.style.height = "700px";
          document.body.replaceChildren(frame);
          return true;
        },
        `/pages/hydronic--sizing/?target=${encodeURIComponent(DOC_KEY)}`,
      );
      const hydronicText = () =>
        page.evaluate(
          () =>
            document.querySelector("iframe")!.contentDocument?.getElementById("app")?.innerText ??
            "",
        );
      const useControl = async (label: string, value?: string) => {
        const { x, y, steps } = await vi.waitFor(
          () =>
            page.evaluate(
              ({ label, value }) => {
                const frame = document.querySelector("iframe")!;
                const doc = frame.contentDocument!;
                const control = value
                  ? doc.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)
                  : Array.from(doc.querySelectorAll("button")).find(
                      (b) => b.textContent?.trim() === label,
                    );
                if (!control || control.disabled) throw Error(`Unavailable control: ${label}`);
                control.scrollIntoView({ block: "center" });
                const box = control.getBoundingClientRect();
                const outer = frame.getBoundingClientRect();
                const steps = value
                  ? Array.from((control as HTMLSelectElement).options).findIndex(
                      (o) => o.value === value,
                    )
                  : 0;
                return {
                  x: outer.x + frame.clientLeft + box.x + box.width / 2,
                  y: outer.y + frame.clientTop + box.y + box.height / 2,
                  steps,
                };
              },
              { label, value: value ?? null },
            ),
          { timeout: 10000 },
        );
        expect(steps).toBeGreaterThanOrEqual(0);
        for (const type of ["mousePressed", "mouseReleased"] as const)
          await page.send("Input.dispatchMouseEvent", {
            type,
            x,
            y,
            button: "left",
            clickCount: 1,
          });
        if (value) {
          await press("Home");
          for (let i = 0; i < steps; i++) await press("ArrowDown");
          await press("Enter");
        }
      };
      const chooseDiameter = async (value: string) => {
        await useControl("Diameter for Pipe 101", value);
        await expect
          .poll(() =>
            page.evaluate(() =>
              Array.from(
                document.querySelector("iframe")!.contentDocument!.querySelectorAll("button"),
              ).some(
                (b) =>
                  b.textContent?.trim() === "Apply chosen diameters" &&
                  b.getAttribute("aria-disabled") !== "true",
              ),
            ),
          )
          .toBe(true);
      };
      await useControl("Read system");
      await chooseDiameter("32");
      const hydronicMemberReadsBeforeApply = dispatchedOps.filter(
        (d) => d.key === "mep.system.members",
      ).length;
      const scriptsBeforeFirstApply = dispatchedOps.filter(
        (d) => d.key === "scripting.execute",
      ).length;
      await useControl("Apply chosen diameters");
      await expect.poll(hydronicText).toContain('"after": 32');
      await expect
        .poll(() =>
          page.evaluate(() =>
            Array.from(
              document.querySelector("iframe")!.contentDocument!.querySelectorAll("tbody tr td"),
            ).map((td) => td.textContent?.trim()),
          ),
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

      await chooseDiameter("25");
      const typedLimit = () =>
        page.evaluate(
          () =>
            document
              .querySelector("iframe")!
              .contentDocument?.querySelector<HTMLInputElement>('input[type="number"]')?.value ??
            null,
        );
      await page.evaluate(() => {
        const box = document
          .querySelector("iframe")!
          .contentDocument!.querySelector<HTMLInputElement>('input[type="number"]')!;
        box.focus();
        box.select();
        return true;
      });
      await press("2");
      await press("Enter");
      await expect
        .poll(
          async () =>
            (
              await rawHttp(`${baseUrl}/pe/route-state/settings?file=user/Settings/hydronic.json`, {
                headers: { [HOST_CONTEXT_HEADER]: reveal(humanCtx) },
              })
            ).text,
          { timeout: 10_000 },
        )
        .toContain('"value":2');
      await page.evaluate(() => {
        document.querySelector("iframe")!.contentWindow!.location.reload();
        return true;
      });
      await expect.poll(hydronicText, { timeout: 10_000 }).toContain("No reading.");
      expect(await typedLimit()).toBe("2");
      await useControl("Read system");
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              document
                .querySelector("iframe")!
                .contentDocument!.querySelector<HTMLSelectElement>(
                  'select[aria-label="Diameter for Pipe 101"]',
                )?.value ?? null,
          ),
        )
        .toBe("25");
      await host.reopenDocument("open-page-do-2", 2, 2);

      const hydronicActsBefore = wireRequests.filter(
        (r) => r.method === "POST" && r.path === "/pe/do" && r.page === "hydronic--sizing",
      ).length;
      const scriptsBeforeHydronicApply = dispatchedOps.filter(
        (d) => d.key === "scripting.execute",
      ).length;
      await useControl("Apply chosen diameters");
      await expect.poll(hydronicText).toContain("The document changed");
      expect(
        wireRequests.filter(
          (r) => r.method === "POST" && r.path === "/pe/do" && r.page === "hydronic--sizing",
        ),
      ).toHaveLength(hydronicActsBefore);
      expect(dispatchedOps.filter((d) => d.key === "scripting.execute")).toHaveLength(
        scriptsBeforeHydronicApply,
      );
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  } finally {
    retireContext(humanCtx);
    await host.close();
  }
}, 60_000);
