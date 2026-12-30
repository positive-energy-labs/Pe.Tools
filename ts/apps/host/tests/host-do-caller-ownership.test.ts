import { HOST_CONTEXT_HEADER, HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import {
  actionReceiptSchema,
  bindFile,
  bindWork,
  capabilityCatalogSchema,
  ADMISSION_RESEND_HEADER,
  type CapabilityActOutcome,
  personKeySchema,
  uniqueIdSchema,
  workQuery,
} from "@pe/host-contracts/agent";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { reveal } from "@pe/host-contracts/credential-read";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { parseProcessStartUtcToTicks } from "@positive-energy/sdk-client/pe-service";
import { workAuthor } from "@pe/host-core";
import { peDbFencePath } from "@pe/host-internal/sqlite";
import { PeaCliCommands, peDo, processToolHost, ScriptingTools } from "@pe/mcps";
import { Deferred, Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { cliDo } from "../../../packages/mcps/src/shared/scripting.ts";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import type { T3McpSession } from "../src/local/plugin-types.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { settle } from "./effect-test.ts";
import { wrote } from "./write-record.ts";
import {
  bootHost,
  DOC_KEY,
  SESSION_ID,
  SDK_SESSION_ID,
  makeSessionRef,
  rawHttp,
  jsonReply,
  openMcpSession,
  type TestWireReply,
  type TestWireRequest,
} from "./action-host.ts";
function defaultScriptExchange(
  dispatched: Array<{ key: string; requestId: string; body: unknown }>,
) {
  return (_sessionId: string, request: TestWireRequest): TestWireReply => {
    const body = request.body ? JSON.parse(request.body) : {};
    const opKey = String(body.key ?? body.operationKey ?? "");
    const requestId = String(body.requestId ?? randomUUID());
    dispatched.push({ key: opKey, requestId, body: body.body ?? body.request });
    if (opKey === "host.ops.catalog") {
      return jsonReply({
        requestId,
        key: opKey,
        verdict: "ok",
        result: {
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: [
            "host.ops.catalog",
            "scripting.execute",
            "revit.context.summary",
            "revit.apply.command.execute",
          ],
        },
      });
    }
    if (opKey === "scripting.execute") {
      return jsonReply({
        requestId,
        key: opKey,
        verdict: "ok",
        touched: wrote(["Edit"], { modified: [1] }),
        result: {
          status: "Succeeded",
          output: `ran:${requestId}`,
          diagnostics: [],
          revitVersion: "2026",
          targetFramework: "net8.0-windows",
          executionId: requestId,
        },
      });
    }
    if (opKey === "revit.context.summary") {
      return jsonReply({
        requestId,
        key: opKey,
        verdict: "ok",
        result: { documentTitle: "Hospital.rvt", activeViewName: "Level 1" },
      });
    }
    return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
  };
}

describe("Host action ownership", () => {
  test("CLI and MCP actions resolve in-process, stamp the Pea turn and refuse read-only clients", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const owner = {
      thread: "thr-d005",
      turn: "turn-d005-1",
      stopRequested: false,
      ancestors: [],
      initiatingRole: "owner",
    } as const;
    const host = await bootHost({
      exchange: defaultScriptExchange(dispatched),
      mcpSessions: new Map<string, T3McpSession>([
        ["pea-owner-bearer", owner],
        [
          "pea-client-bearer",
          { ...owner, thread: "client", turn: "client-turn", initiatingRole: "client" },
        ],
      ]),
    });
    const loopbackFetches: string[] = [];
    const requests = channel("undici:request:create");
    const observe = (msg: unknown) => {
      const { request } = msg as { request: { origin: string; path: string } };
      const url = new URL(request.path, request.origin);
      if (
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
        url.hostname.endsWith(".pe.invalid")
      )
        loopbackFetches.push(`${url.origin}${url.pathname}`);
    };
    requests.subscribe(observe);
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    try {
      const actRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliCtx),
        },
        body: JSON.stringify({
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: {
            scriptContent: 'WriteLine("no-enrichment");',
          },
        }),
      });
      expect(actRes.status, actRes.text).toBe(200);
      const outcome = JSON.parse(actRes.text) as CapabilityActOutcome;
      expect(outcome.kind).toBe("executed");
      if (outcome.kind === "executed" && outcome.result.kind === "receipt") {
        expect(outcome.result.receipt.state).toBe("succeeded");
      }

      expect(loopbackFetches).toEqual([]);
      expect(dispatched.some((d) => d.key === "revit.commands.list")).toBe(false);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);

      const recent = {
        title: "Hospital",
        path: join(host.isolatedRoot, "Hospital.rvt"),
        year: 2026,
        isCloud: false,
        projectGuid: null,
        modelGuid: null,
        region: null,
        savedYear: 2026,
        rank: 1,
      };
      mkdirSync(join(host.userHome, "Revit"), { recursive: true });
      writeFileSync(join(host.userHome, "Revit", "recents.json"), JSON.stringify([recent]));
      const response = await rawHttp(
        `${host.baseUrl}/pe/capabilities?${new URLSearchParams({ session: SESSION_ID, target: DOC_KEY })}`,
        {
          headers: { [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        },
      );
      expect(response.status).toBe(200);
      const catalog = capabilityCatalogSchema.parse(JSON.parse(response.text));
      expect.soft(loopbackFetches).toEqual([]);
      expect(catalog).toMatchObject({
        bridgeSessionId: SESSION_ID,
        sources: { catalog: { state: "ready" }, recents: { state: "ready" } },
        recents: [recent],
      });

      const invoke = async (bearer: string, client: string) => {
        const session = await openMcpSession(
          host.baseUrl,
          { authorization: "Bearer " + bearer },
          client,
        );
        return session.callTool("pe_do", {
          key: "op:scripting.execute",
          documentKey: DOC_KEY,
          input: { scriptContent: "return 42;" },
        });
      };
      const accepted = await invoke("pea-owner-bearer", "t3-pea");
      expect(accepted.parsed, accepted.text).toMatchObject({ ok: true });
      const denied = await invoke("pea-client-bearer", "t3-client");
      expect(denied.isError || denied.parsed.ok === false, denied.text).toBe(true);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);
      expect(loopbackFetches).toEqual([]);

      const db = new DatabaseSync(host.dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare(
            "SELECT state, run_ref, receipt_json FROM command WHERE key = ? AND run_ref IS NOT NULL",
          )
          .all("scripting.execute");
        expect(rows).toMatchObject([{ state: "succeeded", run_ref: "thr-d005:turn-d005-1" }]);
        const receipt = actionReceiptSchema.parse(JSON.parse(String(rows[0]!.receipt_json)));
        expect(receipt.caller).toMatchObject({
          kind: "pea",
          thread: owner.thread,
          run: { thread: owner.thread, turn: owner.turn },
        });
      } finally {
        db.close();
      }
    } finally {
      requests.unsubscribe(observe);
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("Trap 3: a Page cannot act on an internal operation, runs other ops, and /call refuses mutations", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
    const humanCtx = mintContext({ kind: "human", via: "local" });
    try {
      const pubId = randomUUID();
      const pubRes = await rawHttp(`${host.baseUrl}/actions`, {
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
            slug: "door-witness",
            title: "Door Witness",
            html: "<!doctype html><html><body>ok</body></html>",
          },
        }),
      });
      expect([200, 202], pubRes.text).toContain(pubRes.status);
      const pubReceipt = await settle(host.journal.wait(pubId));
      expect(pubReceipt.state).toBe("succeeded");

      const pageHeaders = {
        "content-type": "application/json",
        "x-pe-page": "door-witness",
        [HOST_CONTEXT_HEADER]: reveal(humanCtx),
      };
      const post = (path: string, body: unknown, headers: Record<string, string> = pageHeaders) =>
        rawHttp(host.baseUrl + path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
      const internal = await post("/pe/do", { key: "op:instances.inspect-copy" });
      expect(JSON.parse(internal.text)).toMatchObject({
        kind: "refused",
        code: "capability.not-actionable",
      });
      expect((await post("/call", { key: "pod.runs", request: 42 })).status).toBe(400);
      for (const slug of ["", "bad/slug", "door-witness, other", "a--b--c"]) {
        const bad = await post(
          "/call",
          { key: "host.status" },
          { ...pageHeaders, "x-pe-page": slug },
        );
        expect(bad.status, bad.text).toBe(400);
      }
      const anon = await post("/call", { key: "host.status" }, { "x-pe-page": "door-witness" });
      expect(anon.status, anon.text).toBe(401);
      const opaque = await post(
        "/call",
        { key: "host.status" },
        { origin: "null", "x-pe-page": "door-witness" },
      );
      expect(opaque.status).toBe(403);
      for (const [opKey, input] of [
        ["op:pointers.list", { thread: "t" }],
        ["op:settings.tiers.read", { owner: "toolbar" }],
      ] as const) {
        const res = await rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: pageHeaders,
          body: JSON.stringify({ key: opKey, input }),
        });
        expect(res.status, `${opKey}: ${res.text}`).toBe(200);
        expect((JSON.parse(res.text) as CapabilityActOutcome).kind, opKey).toBe("executed");
      }

      const statusActRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: pageHeaders,
        body: JSON.stringify({ key: "op:host.status", input: {} }),
      });
      expect(statusActRes.status, statusActRes.text).toBe(200);
      const statusOutcome = JSON.parse(statusActRes.text) as CapabilityActOutcome;
      expect(statusOutcome.kind).toBe("executed");

      const callMutRes = await rawHttp(`${host.baseUrl}/call`, {
        method: "POST",
        headers: pageHeaders,
        body: JSON.stringify({
          key: "scripting.execute",
          request: { scriptContent: 'WriteLine("nope");' },
        }),
      });
      expect(callMutRes.status, callMutRes.text).toBe(409);
      expect(callMutRes.text).toContain("operation.mutation");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
    } finally {
      retireContext(humanCtx);
      await host.close();
    }
  });

  test("revit:<id> posts one ribbon command for a person, a Page and Pea, and the raw leaf stays refused on both doors", async () => {
    const leaf = "revit.apply.command.execute";
    const posted: Array<{ commandId: unknown; target: unknown }> = [];
    const fallback = defaultScriptExchange([]);
    const host = await bootHost({
      mcpSessions: new Map<string, T3McpSession>([
        [
          "pea-ribbon-bearer",
          {
            thread: "thr-ribbon",
            turn: "turn-ribbon",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner",
          },
        ],
      ]),
      exchange: (sessionId, request) => {
        const wire = request.body ? JSON.parse(request.body) : {};
        if (wire.key !== leaf) return fallback(sessionId, request);
        const { requestId, key, via, body, target } = wire;
        if (!via?.trim())
          return jsonReply(
            {
              requestId,
              key,
              verdict: "failed",
              code: "BadRequest",
              detail: `'${key}' is internal; invoke its derived command.`,
            },
            400,
          );
        posted.push({ commandId: body.commandId, target });
        const commandId = body.commandId === "ID_MISMATCH" ? "ID_OTHER" : body.commandId;
        return jsonReply({ requestId, key, verdict: "ok", ranOn: target, result: { commandId } });
      },
    });
    const humanCtx = mintContext({ kind: "human", via: "local" });
    try {
      const human = {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(humanCtx),
      };
      const page = { ...human, "x-pe-page": "ribbon-buttons" };
      const target = {
        kind: "document",
        key: DOC_KEY,
        session: SESSION_ID,
        fence: host.currentFence(),
      };
      const post = async (path: string, headers: Record<string, string>, body: object) => {
        const res = await rawHttp(host.baseUrl + path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        return { status: res.status, body: JSON.parse(res.text) };
      };
      const published = await post("/actions", human, {
        id: randomUUID(),
        key: "page.publish",
        target: { kind: "host" },
        input: {
          kind: "page",
          slug: "ribbon-buttons",
          title: "Ribbon buttons",
          html: "<!doctype html><html><body>ok</body></html>",
        },
      });
      await settle(host.journal.wait(published.body.id));

      const { callTool } = await openMcpSession(
        host.baseUrl,
        { authorization: "Bearer pea-ribbon-bearer" },
        "t3-pea",
      );
      for (const caller of ["human", "page", "pea"] as const) {
        posted.length = 0;
        const commandId = `ID_FILE_SAVE_${caller.toUpperCase()}`;
        const key = `revit:${commandId}`;
        if (caller === "pea") {
          const said = await callTool("pe_do", { key, documentKey: DOC_KEY });
          expect(said.parsed, said.text).toMatchObject({ ok: true });
        } else {
          const said = await post("/pe/do", caller === "page" ? page : human, { key, target });
          expect(said, caller).toEqual({ status: 200, body: { kind: "posted", commandId } });
        }
        expect(posted, caller).toEqual([
          { commandId, target: { key: DOC_KEY, fence: host.currentFence() } },
        ]);
        const [receipt] = await settle(host.journal.read({ document: DOC_KEY }));
        expect(receipt, caller).toMatchObject({
          key: leaf,
          state: "succeeded",
          caller: { kind: caller },
          input: { commandId },
          result: { commandId },
        });
      }

      const mismatch = await post("/pe/do", human, { key: "revit:ID_MISMATCH", target });
      expect(mismatch.body).toMatchObject({ kind: "refused", code: "capability.post-unconfirmed" });

      posted.length = 0;
      const input = { commandId: "ID_FILE_SAVE" };
      const claims = { owner: "capabilities.act", route: "capabilities.act" };
      for (const headers of [human, page]) {
        expect((await post("/pe/do", headers, { key: `op:${leaf}`, target, input })).body).toEqual({
          kind: "refused",
          refused: true,
          code: "capability.not-actionable",
          reason: expect.stringContaining(leaf),
        });
        const raw = { id: randomUUID(), key: leaf, target, input };
        const direct = await post("/actions", headers, raw);
        expect(direct.status).toBe(409);
        expect(JSON.stringify(direct.body)).toContain(`does not declare Internal leaf '${leaf}'`);
        const claimed = await post(
          "/actions",
          { ...headers, "x-pe-route": "capabilities.act" },
          { ...raw, ...claims },
        );
        expect(claimed.status).toBeGreaterThanOrEqual(400);
      }
      const peaRaw = await callTool("pe_do", { key: `op:${leaf}`, documentKey: DOC_KEY, input });
      expect(peaRaw.isError || peaRaw.parsed.ok === false, peaRaw.text).toBe(true);
      expect(posted).toEqual([]);
    } finally {
      retireContext(humanCtx);
      await host.close();
    }
  });

  test("unpaired localhost external MCP client gets full read/write access on pe_do and pe_read", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
    try {
      const mcp = await openMcpSession(host.baseUrl, {}, "custom-local-agent");

      const doRes = await mcp.callTool("pe_do", {
        key: "op:scripting.execute",
        documentKey: DOC_KEY,
        input: { scriptContent: 'WriteLine("local-rw");' },
      });
      expect(doRes.isError, doRes.text).toBe(false);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);

      const readRes = await mcp.callTool("pe_read", { key: "op:host.status" });
      expect(readRes.isError, readRes.text).toBe(false);
      expect(readRes.parsed.ok).toBe(true);
    } finally {
      await host.close();
    }
  });

  test("edits from two Pages and the shell belong to the signed-in person, each with its surface, after SQLite reopens", async () => {
    const start = (isolatedRoot?: string) =>
      bootHost({ isolatedRoot, exchange: defaultScriptExchange([]) });
    let host = await start();
    const context = mintContext({ kind: "human", via: "cli" });
    const route = (suffix = "") => `/pe/route-state/takeoffs${suffix}?target=${DOC_KEY}`;
    const call = async (slug: string, path: string, body?: unknown) => {
      const result = await rawHttp(host.baseUrl + path, {
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(context),
          ...(slug && { "x-pe-page": slug }),
        },
        ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
      });
      expect(result.status, result.text).toBe(200);
      return JSON.parse(result.text);
    };
    try {
      sawPerson(lastPersonState(resolveDesktopHostConfig()), "alex");
      for (const [expectedRevision, slug] of ["first", "kit--second", ""].entries())
        await call(slug, route("/apply"), {
          expectedRevision,
          press: randomUUID(),
          patches: [
            { path: ["edits", slug || "person", "edit"], value: { value: slug || "person" } },
          ],
        });
      await host.close();
      host = await start(host.isolatedRoot);
      const db = new DatabaseSync(host.dbPath, { readOnly: true });
      const alex = {
        kind: "human",
        via: "cli",
        person: personKeySchema.parse("alex"),
        ownsUnnamed: true,
      } as const;
      try {
        expect(
          db
            .prepare("SELECT by, record_json AS record FROM work_edit ORDER BY ord")
            .all()
            .map((row) => {
              const { actor, surface } = JSON.parse(String(row.record));
              return [row.by, actor, surface?.id];
            }),
        ).toEqual(
          ["page:@pages/first", "page:@kit/pages/second", undefined].map((page) => [
            workAuthor(alex)!.key,
            alex,
            page,
          ]),
        );
      } finally {
        db.close();
      }
      const restored = await call("first", route());
      expect(restored.doc.edits.first.edit.value).toBe("first");
      const works = [restored.handle.key];
      const timeline = await call("first", "/pe/reads/value", {
        read: "work.timeline",
        args: { works },
      });
      await call("first", route("/history"), {
        direction: "undo",
        works,
        expected: timeline.value.undo,
      });
      const { doc } = await call("first", route());
      expect(doc.edits.person?.edit).toBeUndefined();
      expect(doc.edits.first.edit.value).toBe("first");
      expect(doc.edits["kit--second"].edit.value).toBe("kit--second");
    } finally {
      retireContext(context);
      await host.close();
    }
  });

  test("Pea edits cells with pe_do edits as the web does, and an unread, stale or patched cell is refused by name", async () => {
    const host = await bootHost({
      exchange: defaultScriptExchange([]),
      mcpSessions: new Map<string, T3McpSession>([
        [
          "pea-cells-bearer",
          {
            thread: "thr-cells",
            turn: "turn-cells",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner",
          },
        ],
      ]),
    });
    const human = mintContext({ kind: "human", via: "cli" });
    const headers = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(human) };
    const rooms = bindWork("rooms", DOC_KEY);
    const firm = bindFile({ home: "firm", path: "Settings/ducts.json" });
    const room = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse("room-a") });
    const people = { at: "cell", product: "rooms", cell: "people", subject: room };
    const friction = { at: "setting", tier: "firm", owner: "ducts", path: ["designFriction"] };
    const view = async (route: string, key: typeof rooms | typeof firm) =>
      JSON.parse(
        (
          await rawHttp(
            `${host.baseUrl}/pe/route-state/${route}?${new URLSearchParams(workQuery(key))}`,
            {
              headers,
            },
          )
        ).text,
      );
    const staged = async () => {
      const [sheet, file] = [await view("rooms", rooms), await view("settings", firm)];
      return {
        revisions: [sheet.revision, file.revision],
        cells: [sheet.doc.people?.[room]?.edit, file.doc.fields?.["/designFriction"]?.edit],
      };
    };
    const web = async (edits: object[], revisions: number[]) => {
      const response = await rawHttp(host.baseUrl + "/pe/cells/edit", {
        headers,
        method: "POST",
        body: JSON.stringify({
          product: "rooms",
          edits,
          seen: [rooms, firm].map((key, i) => ({ key, revision: revisions[i] })),
          meta: { surface: { kind: "route", id: "rooms" }, gestureId: randomUUID() },
        }),
      });
      expect(JSON.parse(response.text), response.text).toMatchObject({ ok: true });
    };
    const text = [
      { target: people, text: "12" },
      { target: friction, text: "0.12" },
    ];
    try {
      await web(text, [0, 0]);
      const byWeb = await staged();
      expect(byWeb).toMatchObject({
        revisions: [1, 1],
        cells: [
          { value: 12, by: "human" },
          { value: 0.12, by: "human" },
        ],
      });
      await web(
        text.map(({ target }) => ({ target, drop: true })),
        byWeb.revisions,
      );
      expect((await staged()).cells).toEqual([null, null]);

      const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-cells-bearer" });
      const target = { documentKey: DOC_KEY, session: SESSION_ID };
      const sheet = await pea.callTool("pe_read", { key: "route:rooms", ...target });
      expect(sheet.parsed, sheet.text).toMatchObject({
        ok: true,
        result: { revision: 2, peaMay: "stage" },
      });
      expect(sheet.text.length).toBeLessThan(13_500);
      const file = await pea.callTool("pe_read", {
        key: "route:settings",
        file: "firm/Settings/ducts.json",
      });
      expect(file.parsed, file.text).toMatchObject({ ok: true, result: { revision: 2 } });
      const edit = (input: object, expectedRevision = 2) =>
        pea.callTool("pe_do", { key: "route:rooms.edit", ...target, expectedRevision, input });

      const unread = await edit({ edits: text });
      expect(unread.parsed, unread.text).toMatchObject({
        ok: false,
        result: {
          cells: [
            {
              target: friction,
              reason: "Read the firm ducts settings Work first and send the revision you saw",
            },
          ],
        },
      });
      const patched = await edit({
        patches: [{ path: ["people", room, "edit"], value: { value: 12 } }],
      });
      expect(patched.isError, patched.text).toBe(true);
      expect(patched.text).toContain("send payload {edits:");
      expect((await staged()).revisions).toEqual([2, 2]);

      const done = await edit({ asked: true, edits: text, seen: [{ key: firm, revision: 2 }] });
      expect(done.parsed, done.text).toMatchObject({ ok: true, result: { ok: true } });
      const byPea = await staged();
      expect(byPea.cells.map((cell) => cell.value)).toEqual(byWeb.cells.map((cell) => cell.value));
      expect(byPea).toMatchObject({ revisions: [3, 3], cells: [{ by: "pea" }, { by: "pea" }] });

      const stale = await edit({ edits: [{ target: people, text: "14" }] });
      expect(stale.parsed, stale.text).toMatchObject({
        ok: false,
        result: {
          code: "stale_revision",
          hint: "Read route:rooms (now revision 3) again and resend your edits with that revision as expectedRevision.",
          cells: [{ target: people, reason: "Its draft moved to r3 after you read r2" }],
        },
      });
      expect((await staged()).cells[0]).toMatchObject({ value: 12 });
    } finally {
      retireContext(human);
      await host.close();
    }
  });

  test("the first person seen on a machine owns its unnamed edits, and nobody else gains them", async () => {
    const host = await bootHost({ exchange: defaultScriptExchange([]) });
    const human = mintContext({ kind: "human", via: "cli" });
    const run = { thread: "one", turn: "first" };
    await settle(host.runs.open(run, [], false));
    const pea = mintContext({ kind: "pea", context: "t3:one:first", thread: "one", run });
    const post = (path: string, body: unknown, context = human) =>
      rawHttp(host.baseUrl + path, {
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(context) },
        method: "POST",
        body: JSON.stringify(body),
      });
    const works = [
      bindWork("takeoffs", DOC_KEY),
      bindFile({ home: "user", path: "Settings/toolbar.json" }),
    ];
    const route = (suffix: string) => `/pe/route-state/takeoffs${suffix}?target=${DOC_KEY}`;
    const edit = async (id: string, expectedRevision: number, context = human) => {
      const result = await post(
        route("/apply"),
        {
          expectedRevision,
          press: randomUUID(),
          patches: [{ path: ["edits", id, "edit"], value: { value: id } }],
        },
        context,
      );
      expect(result.status, result.text).toBe(200);
    };
    const save = async (value: string, expectedSha256: string | null) => {
      const id = randomUUID();
      await post("/actions", {
        id,
        key: "settings.tiers.write",
        target: { kind: "host" },
        input: { owner: "toolbar", tier: "user", path: ["ribbon"], value, expectedSha256 },
      });
      expect(await settle(host.journal.wait(id))).toMatchObject({ state: "succeeded" });
    };
    const timeline = async () => {
      const result = await post("/pe/reads/value", { read: "work.timeline", args: { works } });
      return JSON.parse(result.text).value;
    };
    const undo = async () => {
      const { undo: expected } = await timeline();
      const result = await post(route("/history"), { direction: "undo", works, expected });
      expect(result.status, result.text).toBe(200);
      return expected;
    };
    const signIn = (name: string) => sawPerson(lastPersonState(resolveDesktopHostConfig()), name);
    const homeWrites = async () =>
      (await timeline()).rows.filter((row: { kind: string }) => row.kind === "home-write");
    try {
      await edit("unnamed", 0);
      await edit("agent", 1, pea);
      await save("page:@pages/unnamed", null);

      signIn("alex");
      expect(await homeWrites()).toMatchObject([{ undoable: true }]);
      signIn("blair");
      expect(await homeWrites()).toMatchObject([{ undoable: false }]);
      expect((await timeline()).undo).toBeNull();
      await edit("blair", 2);

      signIn("alex");
      expect(await undo()).toMatchObject({ homeWrite: expect.any(Number) });
      expect(await undo()).toMatchObject({ label: expect.any(String) });
      expect((await timeline()).undo).toBeNull();
      const read = await rawHttp(host.baseUrl + route(""), {
        headers: { [HOST_CONTEXT_HEADER]: reveal(human) },
      });
      const { doc } = JSON.parse(read.text);
      expect(
        Object.keys(doc.edits).filter((id) => doc.edits[id].edit || doc.edits[id].suggestion),
      ).toEqual(["agent", "blair"]);
      signIn("blair");
      expect(await undo()).toMatchObject({ label: expect.any(String) });
      expect((await timeline()).undo).toBeNull();
    } finally {
      retireContext(human);
      retireContext(pea);
      await host.close();
    }
  });

  test("a person says and rules on a finding from a Page and the app, and undoes both from either", async () => {
    const host = await bootHost({
      exchange: defaultScriptExchange([]),
      authenticateRequest: async () => ({
        kind: "authenticated",
        role: "owner",
        sessionKind: "dpop-access-token",
        pairingId: "a".repeat(64),
      }),
    });
    const call = async (author: "page" | "device", path: string, body?: unknown) => {
      const response = await rawHttp(host.baseUrl + path, {
        headers: {
          "content-type": "application/json",
          ...(author === "page" && { "x-pe-page": "review" }),
        },
        ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
      });
      expect([200, 202], response.text).toContain(response.status);
      return JSON.parse(response.text);
    };
    const target = { kind: "document", key: DOC_KEY, fence: host.currentFence() };
    const act = async (author: "page" | "device", key: string, input: unknown) => {
      const id = randomUUID();
      await call(author, "/actions", { id, key, target, input });
      return settle(host.journal.wait(id));
    };
    const read = () => call("device", `/pe/route-state/findings?target=${DOC_KEY}`);
    const works = [bindWork("fans", DOC_KEY)];
    const undoStep = async (author: "page" | "device") =>
      (await call(author, "/pe/reads/value", { read: "work.timeline", args: { works } })).value
        .undo;
    try {
      const claim = { subject: "UniqueId:elem-42", kind: "claim", text: "Check diffuser CFM" };
      expect(await act("page", "findings.say", claim)).toMatchObject({ state: "succeeded" });
      const { handle, doc } = await read();
      const [id] = Object.keys(doc.findings);
      expect(
        await act("device", "findings.rule", { id, value: "yes", work: handle }),
      ).toMatchObject({ state: "succeeded" });
      expect(await act("page", "findings.retract", { id, work: handle })).toMatchObject({
        state: "failed",
        error: expect.stringContaining(
          "Work moved to revision 2 since you read it. Read op:findings.list again, then resend without input.work.",
        ),
      });
      expect(Object.values((await read()).doc.findings)).toMatchObject([
        { id, said: { by: "human" }, verdict: { by: "human", value: "yes" } },
      ]);
      for (const author of ["device", "page"] as const) {
        const expected = await undoStep(author);
        expect(expected).not.toBeNull();
        await call(author, `/pe/route-state/fans/history?target=${DOC_KEY}`, {
          works,
          direction: "undo",
          expected,
        });
        expect((await read()).doc.findings).toEqual(author === "device" ? doc.findings : {});
      }
    } finally {
      await host.close();
    }
  });

  test("paired owners discover Work, read its graph and undo and redo their own edits across HTTP, MCP and SQLite reopen", async () => {
    const target = { documentKey: DOC_KEY, session: SESSION_ID };
    const devices = { first: "a".repeat(64), second: "b".repeat(64) };
    const start = (isolatedRoot?: string) =>
      bootHost({
        isolatedRoot,
        exchange: defaultScriptExchange([]),
        mcpSessions: new Map<string, T3McpSession>([
          [
            "reader",
            {
              thread: "client",
              turn: "read",
              stopRequested: false,
              ancestors: [],
              initiatingRole: "client",
            },
          ],
        ]),
        authenticateRequest: async (req) => {
          const profile = req.headers["x-test-auth"];
          const sessionKind = "dpop-access-token";
          if (profile === "first" || profile === "second")
            return {
              kind: "authenticated",
              role: "owner",
              sessionKind,
              pairingId: devices[profile],
            };
          if (profile === "guest" || profile === "client")
            return { kind: "authenticated", role: profile, sessionKind, pairingId: "c".repeat(64) };
          return { kind: "absent" };
        },
      });
    let host = await start();
    const headers = (profile: string) => ({
      "x-test-auth": profile,
      "content-type": "application/json",
    });
    const route = (suffix = "") => `/pe/route-state/takeoffs${suffix}?target=${DOC_KEY}`;
    const direct = (profile: string, path: string, body?: unknown) =>
      rawHttp(host.baseUrl + path, {
        headers: headers(profile),
        ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
      });
    const patches = (room: string) => [{ path: ["edits", room, "edit"], value: { value: room } }];
    const read = async () => {
      const result = await direct("second", route());
      expect(result.status, result.text).toBe(200);
      return JSON.parse(result.text);
    };
    const edit = (room: string, expectedRevision: number) => ({
      patches: patches(room),
      expectedRevision,
      press: randomUUID(),
    });
    const viaMcp = (
      owner: Awaited<ReturnType<typeof openMcpSession>>,
      room: string,
      expectedRevision: number,
    ) =>
      owner.callTool("pe_do", {
        key: "route:takeoffs.edit",
        ...target,
        expectedRevision,
        input: { patches: patches(room) },
      });
    const workRows = (route: string) =>
      expect.arrayContaining(
        ["", ".edit", ".history"].map((suffix) =>
          expect.objectContaining({ key: "route:" + route + suffix }),
        ),
      );
    try {
      expect((await direct("guest", route())).status).toBe(403);
      expect((await direct("client", route())).status).toBe(200);
      expect((await direct("client", route("/apply"), edit("one", 0))).status).toBe(403);
      const reader = await openMcpSession(host.baseUrl, { authorization: "Bearer reader" });
      const denied = await viaMcp(reader, "one", 0);
      expect(denied.parsed, denied.text).toMatchObject({
        ok: false,
        result: { isError: true, refusal: { code: "auth.read-only" } },
      });
      expect((await read()).revision).toBe(0);
      const first = await openMcpSession(host.baseUrl, headers("first"));
      const second = await openMcpSession(host.baseUrl, headers("second"));
      for (const owner of [first, second]) {
        const found = await owner.callTool("pe_find", { query: "settings", kind: "route-doc" });
        expect(found.parsed.matches, found.text).toEqual(workRows("settings"));
      }
      const catalog = await direct(
        "first",
        `/pe/capabilities?target=${DOC_KEY}&session=${SESSION_ID}`,
      );
      expect(catalog.status).toBe(200);
      expect(JSON.parse(catalog.text).capabilities).toEqual(workRows("takeoffs"));
      const applied = await direct("first", route("/apply"), edit("one", 0));
      expect(applied.status, applied.text).toBe(200);
      expect(await read()).toMatchObject({
        revision: 1,
        doc: { edits: { one: { edit: { by: "human", value: "one" } } } },
      });
      const view = await second.callTool("pe_read", { key: "route:takeoffs", ...target });
      expect(view.parsed, view.text).toMatchObject({
        ok: true,
        result: {
          revision: 1,
          doc: { edits: { one: { edit: { value: "one" } } } },
          graph: {
            key: "takeoffs",
            fields: { views: { schema: { type: "array", items: { type: "string" } } } },
            verbs: { "takeoffs.adopt": { key: "op:takeoffs.adopt", input: { type: "object" } } },
          },
        },
      });
      const adopt = (view.parsed as any).result.graph.verbs["takeoffs.adopt"].input;
      expect(adopt.required).toContain("work");
      expect(adopt.properties.work).toEqual({
        type: "object",
        description:
          "The route:takeoffs Work handle { key, revision }. Copy handle from that route's pe_read.",
      });
      const written = await viaMcp(second, "two", 1);
      expect(written.parsed, written.text).toMatchObject({ ok: true });
      const third = await viaMcp(first, "three", 2);
      expect(third.parsed, third.text).toMatchObject({ ok: true });
    } finally {
      await host.close();
    }
    const db = new DatabaseSync(host.dbPath, { readOnly: true });
    try {
      const by = db
        .prepare("SELECT by FROM work_edit ORDER BY ord")
        .all()
        .map((row) => row.by);
      expect(new Set(by).size).toBe(3);
      expect(by).toEqual(
        [
          { kind: "human", via: "tailnet", device: devices.first } as const,
          ...[devices.second, devices.first].map((device) => ({
            kind: "external-mcp" as const,
            label: "client",
            device,
          })),
        ].map((actor) => workAuthor(actor)!.key),
      );
    } finally {
      db.close();
    }
    host = await start(host.isolatedRoot);
    try {
      const restored = await read();
      expect(restored).toMatchObject({
        revision: 3,
        doc: {
          edits: {
            one: { edit: { by: "human", value: "one" } },
            two: { edit: { by: "device", value: "two" } },
            three: { edit: { by: "device", value: "three" } },
          },
        },
      });
      const works = [restored.handle.key];
      const first = await openMcpSession(host.baseUrl, headers("first"));
      const second = await openMcpSession(host.baseUrl, headers("second"));
      const reopened = await first.callTool("pe_read", { key: "route:takeoffs", ...target });
      expect(reopened.parsed, reopened.text).toMatchObject({
        ok: true,
        result: { revision: 3, doc: restored.doc, graph: { key: "takeoffs" } },
      });
      const history = async (
        owner: typeof first,
        direction: "undo" | "redo",
        expectedRevision: number,
      ) => {
        const response = await owner.callTool("pe_do", {
          key: "route:takeoffs.history",
          ...target,
          expectedRevision,
          input: { direction },
        });
        expect(response.parsed, response.text).toMatchObject({ ok: true });
        const current = await read();
        expect(current.revision).toBe(expectedRevision + 1);
        return current.doc.edits;
      };
      const undone = await history(second, "undo", 3);
      expect(undone.two?.edit).toBeUndefined();
      expect(undone.one.edit.value).toBe("one");
      expect(undone.three.edit.value).toBe("three");
      const next = await history(first, "undo", 4);
      expect(next.three?.edit).toBeUndefined();
      expect(next.one.edit.value).toBe("one");
      const redone = await history(second, "redo", 5);
      expect(redone.two.edit.value).toBe("two");
      expect(redone.three?.edit).toBeUndefined();
      expect(await history(first, "redo", 6)).toEqual(restored.doc.edits);

      const step = async (profile: string) => {
        const timeline = await direct(profile, "/pe/reads/value", {
          read: "work.timeline",
          args: { works },
        });
        expect(timeline.status, timeline.text).toBe(200);
        const undo = await direct(profile, route("/history"), {
          direction: "undo",
          works,
          expected: JSON.parse(timeline.text).value.undo,
        });
        expect(undo.status, undo.text).toBe(200);
        return read();
      };
      const final = await step("second");
      expect(final.revision).toBe(8);
      expect(final.doc.edits.one?.edit).toBeUndefined();
    } finally {
      await host.close();
    }
  });

  test("Trap 5: Pea Stop preserves runRef across Host Do for BOTH op:scripting.execute AND named script:@<pod>/...", async () => {
    let holdGate: Deferred.Deferred<void> | null = null;
    let inFlightSeen: Deferred.Deferred<string> | null = null;
    const cancelledRequestIds: string[] = [];
    const scriptDispatches: string[] = [];

    const mcpSessions = new Map([
      [
        "pea-stop-turn-1",
        {
          thread: "thr-stop-op",
          turn: "turn-stop-1",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
      [
        "pea-stop-turn-2",
        {
          thread: "thr-stop-script",
          turn: "turn-stop-2",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]);

    const host = await bootHost({
      mcpSessions,
      setupHomes: ({ userHome }) => {
        const podDir = join(userHome, "Pods", "stop-pod");
        mkdirSync(join(podDir, "src"), { recursive: true });
        writeFileSync(
          join(podDir, "pod.json"),
          JSON.stringify({
            id: "stop-pod",
            title: "Stop Pod",
            entrypoints: [{ sourcePath: "src/Mutate.cs", name: "Mutate" }],
          }),
        );
        writeFileSync(join(podDir, "src", "Mutate.cs"), 'WriteLine("named-pod-script");\n');
      },
      exchange: (_sessionId, request) => {
        if (request.path.endsWith("/cancel")) {
          const match = /\/op\/([^/]+)\/cancel$/.exec(request.path);
          if (match?.[1]) cancelledRequestIds.push(match[1]);
          if (holdGate) Deferred.doneUnsafe(holdGate, Effect.void);
          return jsonReply({ requestId: match?.[1], verdict: "cancelled" });
        }
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "host.ops.catalog") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              hostContractVersion: HOST_CONTRACT_VERSION,
              keys: ["host.ops.catalog", "scripting.execute"],
            },
          });
        }
        if (opKey === "scripting.execute") {
          scriptDispatches.push(requestId);
          if (holdGate && inFlightSeen) {
            const gate = holdGate;
            Deferred.doneUnsafe(inFlightSeen, Effect.succeed(requestId));
            return Effect.gen(function* () {
              yield* Deferred.await(gate);
              return jsonReply(
                {
                  requestId,
                  key: opKey,
                  verdict: "cancelled",
                  error: "Cancelled by Stop",
                },
                200,
              );
            });
          }
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { status: "Succeeded", output: "ok", diagnostics: [], executionId: requestId },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    try {
      for (const [bearer, { thread, turn }] of mcpSessions) {
        const run = { thread, turn };
        await settle(host.runs.open(run, [], false));
        const mcp = await openMcpSession(host.baseUrl, { authorization: `Bearer ${bearer}` });
        const action =
          thread === "thr-stop-op"
            ? {
                key: "op:scripting.execute",
                documentKey: DOC_KEY,
                input: { scriptContent: 'WriteLine("in-flight-op");' },
              }
            : { key: "script:@stop-pod/src/Mutate.cs", documentKey: DOC_KEY };
        holdGate = Deferred.makeUnsafe<void>();
        inFlightSeen = Deferred.makeUnsafe<string>();
        const pending = mcp.callTool("pe_do", action);
        const requestId = await settle(Deferred.await(inFlightSeen));
        await settle(host.runs.apply({ type: "stop-requested", ...run }));
        expect((await pending).parsed.ok).toBe(false);
        expect(cancelledRequestIds).toContain(requestId);
        holdGate = null;
        inFlightSeen = null;
        const before = scriptDispatches.length;
        const next = await mcp.callTool("pe_do", action);
        expect(next.isError || next.parsed.ok === false).toBe(true);
        expect(scriptDispatches).toHaveLength(before);
      }
    } finally {
      await host.close();
    }
  });

  test("Trap 6: CLI retry-by-id (pea host call + pea script execute) recovers original receipt across document reopen, refuses foreign caller, and honors resend fence", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({ exchange: defaultScriptExchange(dispatched) });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const cliToken = reveal(cliCtx);
    let localCtx: ReturnType<typeof mintContext> | undefined;
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = cliToken;

    try {
      const callActionId = randomUUID();
      const cli = new PeaCliCommands({ hostBaseUrl: host.baseUrl });
      const callCmd = cli.hostCommand().subCommands!.call!;
      const capturedLogs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));
      try {
        await callCmd.run!({
          values: {
            host: host.baseUrl,
            key: "scripting.execute",
            documentKey: DOC_KEY,
            actionId: callActionId,
            request: JSON.stringify({
              scriptContent: 'WriteLine("cli-call-retry");',
            }),
          },
        } as never);
      } finally {
        console.log = origLog;
      }
      const firstCallOutcome = JSON.parse(capturedLogs.at(-1)!) as CapabilityActOutcome;
      expect(firstCallOutcome.kind).toBe("executed");
      const firstReceipt =
        firstCallOutcome.kind === "executed" && firstCallOutcome.result.kind === "receipt"
          ? firstCallOutcome.result.receipt
          : null;
      expect(firstReceipt?.id).toBe(callActionId);
      expect(firstReceipt?.state).toBe("succeeded");
      const dispatchesAfterCall1 = dispatched.filter((d) => d.key === "scripting.execute").length;
      expect(dispatchesAfterCall1).toBe(1);

      await host.reopenDocument("open-b1-reopened-2", 2);

      capturedLogs.length = 0;
      console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));
      try {
        await callCmd.run!({
          values: {
            host: host.baseUrl,
            key: "scripting.execute",
            documentKey: DOC_KEY,
            actionId: callActionId,
            request: JSON.stringify({
              scriptContent: 'WriteLine("cli-call-retry");',
            }),
          },
        } as never);
      } finally {
        console.log = origLog;
      }
      const recoveredCallOutcome = JSON.parse(capturedLogs.at(-1)!) as CapabilityActOutcome;
      expect(recoveredCallOutcome.kind).toBe("executed");
      const recoveredReceipt =
        recoveredCallOutcome.kind === "executed" && recoveredCallOutcome.result.kind === "receipt"
          ? recoveredCallOutcome.result.receipt
          : null;
      expect(recoveredReceipt?.id).toBe(callActionId);
      expect(recoveredReceipt?.state).toBe("succeeded");
      if (recoveredReceipt?.state === "succeeded" && firstReceipt?.state === "succeeded") {
        expect(recoveredReceipt.result).toEqual(firstReceipt.result);
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(
        dispatchesAfterCall1,
      );

      const scriptActionId = randomUUID();
      const firstScriptResult = await new ScriptingTools({
        hostBaseUrl: host.baseUrl,
        workspaceKey: "default",
        documentKey: DOC_KEY,
        actionId: scriptActionId,
      }).execute({
        scriptContent: 'WriteLine("cli-script-retry");',
      });
      const dispatchesAfterScript1 = dispatched.filter((d) => d.key === "scripting.execute").length;
      expect(dispatchesAfterScript1).toBe(2);

      await host.reopenDocument("open-b1-reopened-3", 3);

      const recoveredScriptResult = await new ScriptingTools({
        hostBaseUrl: host.baseUrl,
        workspaceKey: "default",
        documentKey: DOC_KEY,
        actionId: scriptActionId,
      }).execute({
        scriptContent: 'WriteLine("cli-script-retry");',
      });
      expect(recoveredScriptResult).toEqual(firstScriptResult);
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(
        dispatchesAfterScript1,
      );

      const resendId = randomUUID();
      const sentAt = new Date().toISOString();
      const resend1 = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: cliToken,
          [ADMISSION_RESEND_HEADER]: sentAt,
        },
        body: JSON.stringify({
          id: resendId,
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: { scriptContent: 'WriteLine("resend-once");' },
        }),
      });
      expect(resend1.status, resend1.text).toBe(200);
      expect((JSON.parse(resend1.text) as CapabilityActOutcome).kind).toBe("executed");
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(3);

      const resend2 = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: cliToken,
          [ADMISSION_RESEND_HEADER]: sentAt,
        },
        body: JSON.stringify({
          id: resendId,
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: { scriptContent: 'WriteLine("resend-once");' },
        }),
      });
      expect(resend2.status, resend2.text).toBe(200);
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(3);

      const futureRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: cliToken,
          [ADMISSION_RESEND_HEADER]: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
        body: JSON.stringify({
          id: randomUUID(),
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: {
            scriptContent: 'WriteLine("future-resend");',
          },
        }),
      });
      expect(futureRes.status).toBe(200);
      const futureOutcome = JSON.parse(futureRes.text) as CapabilityActOutcome;
      expect(futureOutcome.kind).toBe("refused");
      if (futureOutcome.kind === "refused") {
        expect(futureOutcome.code).toBe("journal.future-send");
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute").length).toBe(3);

      localCtx = mintContext({ kind: "human", via: "local" });
      const foreignRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(localCtx),
        },
        body: JSON.stringify({
          id: callActionId,
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: {
            scriptContent: 'WriteLine("cli-call-retry");',
          },
        }),
      });
      expect(foreignRes.status, foreignRes.text).toBe(200);
      const foreignOutcome = JSON.parse(foreignRes.text) as CapabilityActOutcome;
      expect(foreignOutcome.kind).toBe("refused");
      if (foreignOutcome.kind === "refused") {
        expect(foreignOutcome.code).toBe("action.id-reused");
      }
    } finally {
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      if (localCtx) retireContext(localCtx);
      await host.close();
    }
  });

  test("Pea lifecycle actions use the selected process and refuse missing openings before dispatch", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const processStartUtc = new Date(1_700_000_000_000).toISOString();
    const peaBearer = "b1-06-pea-held-token";
    let sdkMutationLog = "";
    let docListLog = "";
    let receiptPath = "";
    const host = await bootHost({
      exchange: defaultScriptExchange(dispatched),
      mcpSessions: new Map<string, T3McpSession>([
        [
          peaBearer,
          {
            thread: "thr-b1-06-held",
            turn: "turn-b1-06-held",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner" as const,
          },
        ],
      ]),
      revitState: ({ isolatedRoot }) => {
        const fakeBin = join(isolatedRoot, "fake-bin");
        mkdirSync(fakeBin, { recursive: true });
        sdkMutationLog = join(isolatedRoot, "sdk-mutations.log");
        writeFileSync(sdkMutationLog, "");
        docListLog = join(isolatedRoot, "sdk-doc-list.log");
        writeFileSync(docListLog, "");
        receiptPath = join(isolatedRoot, "receipt.json");
        const fakeDotnet = join(fakeBin, "dotnet");
        writeFileSync(
          fakeDotnet,
          `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const pid = ${process.pid};
const startTicks = ${JSON.stringify(parseProcessStartUtcToTicks(processStartUtc) ?? "639022536000000000")};
const docSummary = {
  key: {
    id: ${JSON.stringify(DOC_KEY)},
    kind: "project",
    modelPath: "/models/Hospital.rvt",
    centralPath: "\\\\server\\central\\Hospital.rvt",
    cloudProjectGuid: null,
    cloudModelGuid: null,
    title: "Hospital.rvt",
    isDetached: false,
    isWorkshared: true,
    cloudRegion: null,
    isCentral: false,
  },
  fence: {
    documentKeyId: ${JSON.stringify(DOC_KEY)},
    openIncarnationId: "inc-b1",
    openSequence: 1,
    revisionSequence: 1,
  },
  isActive: true,
  openedAtUtc: ${JSON.stringify(processStartUtc)},
  basis: null,
};
const sessionRow = {
  launchId: ${JSON.stringify(SDK_SESSION_ID)},
  revitMajorYear: 2026,
  revitProductVersion: "2026.0",
  runtimeTfm: "net8.0-windows",
  shape: "isolated",
  process: { pid, startTimeUtcTicks: startTicks, executablePath: "Revit.exe" },
  state: "ready",
  custody: "operator",
  disposable: false,
  products: [{ productId: "Pe.Tools", productSlug: "PeTools", agentId: "agent-b1", pipeName: "pipe-b1" }],
  createdAtUtc: ${JSON.stringify(processStartUtc)},
  lane: "dev",
  sourceRoot: null,
  installedRoot: null,
  buildStamp: "b1-test",
};
const { computeOpRequestDigest } = require(${JSON.stringify(fileURLToPath(import.meta.resolve("@positive-energy/sdk-client/canonical-json")))});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  if (method === "serve.ping") return reply({ ok: true, protocolMajor: 1 });
  if (method === "sessions.list") return reply([sessionRow]);
  if (method === "docs.list") {
    fs.appendFileSync(${JSON.stringify(docListLog)}, JSON.stringify([method, params]) + "\\n");
    return reply({ documents: fs.existsSync(${JSON.stringify(join(isolatedRoot, "closed"))}) ? [] : [docSummary] });
  }
  if (method === "seat.dialogs") return reply({ pid, dialogs: [] });
  if (method === "session.stop" || method === "session.reset" || method === "ops.invoke") {
    const opName = params && params.opName;
    if (method !== "ops.invoke" || opName === "docs.save" || opName === "docs.close") {
      fs.appendFileSync(${JSON.stringify(sdkMutationLog)}, JSON.stringify({ method, params }) + "\\n");
    }
    if (method === "ops.invoke") {
      const resolvedOp = opName || "docs.save";
      return reply({
        requestId: (params && params.requestId) || "req-1",
        requestDigest: computeOpRequestDigest(resolvedOp, (params && params.input) ?? null, (params && params.expectedFence) ?? null, (params && params.constraints) ?? null),
        opName: resolvedOp,
        productId: "Pe.Tools",
        effectClass: "sessionMutating",
        verdict: "committed",
        effectKnowledge: "confirmed",
        responseAvailability: "available",
        admittedAtUtc: ${JSON.stringify(processStartUtc)},
        settledAtUtc: ${JSON.stringify(processStartUtc)},
        result: { ok: true },
      });
    }
    const stopped = {
      launchId: ${JSON.stringify(SDK_SESSION_ID)},
      processStop: { wasAlive: true, exitedCleanly: true, killed: false, confirmedDead: true },
      shutdownRequestedProducts: ["Pe.Tools"],
      reconciledClaimCount: 0,
      startupDirectoryRetired: true,
      journalPath: "/tmp/j",
      unsavedPolicy: "discard",
      seatReleased: true,
    };
    if (method === "session.reset") {
      return reply({
        session: {
          launchId: ${JSON.stringify(SDK_SESSION_ID)},
          revitMajorYear: 2026,
          revitProductVersion: "2026.0",
          runtimeTfm: "net8.0-windows",
          shape: "isolated",
          process: { pid, startTimeUtcTicks: startTicks, executablePath: "Revit.exe" },
          state: "ready",
          custody: "operator",
          products: [{ productId: "Pe.Tools", productSlug: "PeTools", agentId: "agent-b1", pipeName: "pipe-b1" }],
          createdAtUtc: ${JSON.stringify(processStartUtc)},
        },
        readyReceipts: [],
        statuses: [],
        stopped,
        reopenedDocuments: [],
        documentsNotReopened: [],
      });
    }
    return reply(stopped);
  }
  reply({});
});
`,
        );
        chmodSync(fakeDotnet, 0o755);
        const stateRoot = join(isolatedRoot, "sdk");
        const sessionFilesRoot = join(stateRoot, "sessions");
        const sdkEnv = {
          PE_SDK_STATE_ROOT: stateRoot,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        };
        return {
          kind: "isolated" as const,
          recentsFile: join(isolatedRoot, "recents.json"),
          stateRoot,
          sessionFilesRoot,
          sdkEnv,
        };
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    try {
      const missingTargetRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliCtx),
        },
        body: JSON.stringify({
          key: "op:scripting.execute",
          input: { scriptContent: 'WriteLine("no-target");' },
        }),
      });
      expect(missingTargetRes.status).toBe(200);
      const missingOutcome = JSON.parse(missingTargetRes.text) as CapabilityActOutcome;
      expect(missingOutcome.kind).toBe("refused");
      if (missingOutcome.kind === "refused") {
        expect(missingOutcome.code).toBe("target.missing");
        expect(missingOutcome.reason).toBe(
          "'op:scripting.execute' acts on one open document and none was named. Pass its documentKey from pe_find.",
        );
      }
      const doAs = async (body: object) => {
        const answer = await rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(cliCtx),
          },
          body: JSON.stringify(body),
        });
        return JSON.parse(answer.text) as CapabilityActOutcome;
      };
      expect(
        await doAs({
          key: "op:scripting.execute",
          target: { kind: "document", key: "doc:not-open" },
          input: { scriptContent: 'WriteLine("closed");' },
        }),
      ).toMatchObject({
        kind: "refused",
        code: "target.closed",
        reason:
          "Document 'doc:not-open' is not open in Revit. Call pe_find for the documents open now, or open it with op:instances.open and use its new documentKey.",
      });
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);

      const sdkRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliCtx),
        },
        body: JSON.stringify({
          key: "op:bridge.sessions.summary",
          target: { kind: "sdk-session", selection: { id: SDK_SESSION_ID } },
          input: {},
        }),
      });
      expect(sdkRes.status, sdkRes.text).toBe(200);
      expect((JSON.parse(sdkRes.text) as CapabilityActOutcome).kind).toBe("executed");

      const dbRead = new DatabaseSync(host.dbPath, { readOnly: true });
      const countRows = () => ({
        cmds: (dbRead.prepare("SELECT COUNT(*) AS n FROM command").get() as { n: number }).n,
        attempts: (dbRead.prepare("SELECT COUNT(*) AS n FROM op_attempt").get() as { n: number }).n,
      });
      const readSelectionDocListCalls = () =>
        readFileSync(docListLog, "utf8").trim().split("\n").filter(Boolean).length;
      await expect
        .poll(
          () =>
            host.machine
              .current()
              .revit.sessions?.some(
                (s) =>
                  s.attachment !== null &&
                  s.documents !== null &&
                  s.holdingsLeg.attemptedAtUtc !== null,
              ) ?? false,
          { timeout: 25_000 },
        )
        .toBe(true);
      let settledDocListCalls = -1;
      await expect
        .poll(() => settledDocListCalls === (settledDocListCalls = readSelectionDocListCalls()), {
          interval: 200,
          timeout: 10_000,
        })
        .toBe(true);
      const beforeCounts = countRows();
      writeFileSync(docListLog, "");
      writeFileSync(sdkMutationLog, "");
      const readSdkCalls = () =>
        readFileSync(sdkMutationLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
      try {
        const mcp = await openMcpSession(host.baseUrl, { authorization: `Bearer ${peaBearer}` });
        const sessionPayload = {
          selection: { id: SDK_SESSION_ID },
          process: { pid: process.pid, processStartUtc, executable: "Revit.exe" },
        };
        const docPayload = { key: DOC_KEY, fence: host.currentFence() };

        for (const bad of [
          { label: "instances.restart missing unsaved", input: { session: sessionPayload } },
          {
            label: "instances.restart invalid unsaved",
            input: { session: sessionPayload, unsaved: "drop" },
          },
        ]) {
          const badRes = await mcp.callTool("pe_do", {
            key: "op:instances.restart",
            target: { id: SDK_SESSION_ID },
            input: bad.input,
          });
          expect(badRes.isError, `${bad.label}: ${badRes.text}`).toBe(true);
        }
        expect(countRows()).toEqual(beforeCounts);
        expect(readSdkCalls()).toHaveLength(0);
        expect(readSelectionDocListCalls()).toBe(0);

        const document = { session: sessionPayload, document: docPayload };
        const cases: Array<{
          verb: string;
          input: Record<string, unknown>;
          expectedMethod: string;
          expectedOp?: string;
          reopens?: true;
        }> = [
          {
            verb: "save",
            input: { ...document, to: { kind: "central", comment: "pea sync" } },
            expectedMethod: "ops.invoke",
            expectedOp: "docs.save",
          },
          {
            verb: "save",
            input: { ...document, to: { kind: "self" } },
            expectedMethod: "ops.invoke",
            expectedOp: "docs.save",
          },
          {
            verb: "close",
            input: { ...document, unsaved: "discard" },
            expectedMethod: "ops.invoke",
            expectedOp: "docs.close",
          },
          {
            verb: "stop",
            input: { session: sessionPayload, unsaved: "discard", force: false },
            expectedMethod: "session.stop",
          },
          {
            verb: "reset",
            input: { session: sessionPayload, unsaved: "discard", restart: false },
            expectedMethod: "session.reset",
          },
          ...["keep", "discard"].map((unsaved) => ({
            verb: "restart",
            input: { session: sessionPayload, unsaved },
            expectedMethod: "session.reset",
            reopens: true as const,
          })),
        ];
        for (const [idx, { verb, input, expectedMethod, expectedOp, reopens }] of cases.entries()) {
          const forDocument = "document" in input;
          const res = await mcp.callTool("pe_do", {
            key: "op:instances." + verb,
            input,
            ...(forDocument ? { documentKey: DOC_KEY } : { target: sessionPayload.selection }),
          });
          expect(res.isError, res.text).toBe(false);
          expect(res.parsed.refusal, res.text).toBeUndefined();
          const calls = readSdkCalls();
          expect(calls, verb).toHaveLength(idx + 1);
          const call = calls[idx]!;
          expect(call.method, verb).toBe(expectedMethod);
          if (expectedOp) {
            expect(call.params?.opName, verb).toBe(expectedOp);
          } else {
            expect(call.params?.launchId, verb).toBe(SDK_SESSION_ID);
            expect(call.params?.reopenDocuments, verb).toBe(reopens);
            expect(call.params?.unsavedPolicy, verb).toBe(input.unsaved);
          }
        }
        const afterCounts = countRows();
        expect(afterCounts.cmds).toBe(beforeCounts.cmds + cases.length);
        expect(afterCounts.attempts).toBe(beforeCounts.attempts + cases.length);

        writeFileSync(join(host.isolatedRoot, "closed"), "");
        const missing = await mcp.callTool("pe_do", {
          key: "op:instances.close",
          documentKey: DOC_KEY,
          input: { ...document, unsaved: "discard" },
        });
        expect(missing.text).toMatch(/not open in the original process/);
        expect(readSdkCalls()).toHaveLength(cases.length);

        expect(dispatched.filter((d) => d.key !== "project.home.get")).toHaveLength(0);
      } finally {
        dbRead.close();
      }
    } finally {
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-01 (Falsifier a): lost TCP ack + restart + journal discard resends persisted firstSentAt from do-outbox for pea host call (incl. named script:@ in full mode & legacy non-UUID) and pea script execute, keeping outbox intact across 3rd retry", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    let dropDoRequests = true;
    const seenHeaders: Array<{ url: string; resend?: string; actionId?: string }> = [];
    const host = await bootHost({
      setupHomes: ({ userHome }) => {
        const podDir = join(userHome, "Pods", "b1-01-named-pod");
        mkdirSync(join(podDir, "src"), { recursive: true });
        writeFileSync(
          join(podDir, "pod.json"),
          JSON.stringify({
            id: "b1-01-named-pod",
            name: "B1-01 Named Pod",
            version: "1.0.0",
            entrypoints: [{ sourcePath: "src/Fix.cs", name: "Fix" }],
          }),
        );
        writeFileSync(join(podDir, "src", "Fix.cs"), 'WriteLine("named-full");');
      },
      exchange: defaultScriptExchange(dispatched),
      onRequest: (req) => {
        if (req.method === "POST" && req.url?.startsWith("/pe/do")) {
          const resend = req.headers[ADMISSION_RESEND_HEADER];
          const aid = req.headers["x-pe-action-id"];
          seenHeaders.push({
            url: req.url,
            resend: Array.isArray(resend) ? resend[0] : resend,
            actionId: Array.isArray(aid) ? aid[0] : aid,
          });
          if (dropDoRequests) {
            req.socket.destroy();
            return true;
          }
        }
        return false;
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    const logs: string[] = [];
    const origLog = console.log;
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const stdoutChunks: string[] = [];
    try {
      const discardJournal = (afterIso: string) => {
        const db = new DatabaseSync(host.dbPath);
        try {
          db.prepare("DELETE FROM command").run();
          db.prepare("DELETE FROM op_attempt").run();
          db.prepare(
            "INSERT OR REPLACE INTO kv (ns, key, value) VALUES ('meta', 'discarded_at', ?)",
          ).run(afterIso);
        } finally {
          db.close();
        }
      };
      const countCommands = () => {
        const db = new DatabaseSync(host.dbPath, { readOnly: true });
        try {
          return (db.prepare("SELECT COUNT(*) AS n FROM command").get() as { n: number }).n;
        } finally {
          db.close();
        }
      };
      const outboxDir = join(stateTree(host.stateDir).state, host.serviceName, "do-outbox");
      const listOutboxFiles = () => (existsSync(outboxDir) ? readdirSync(outboxDir) : []);

      const namedId = randomUUID();
      await expect(
        new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 350 })
          .hostCommand()
          .subCommands.call.run({
            values: {
              host: host.baseUrl,
              key: "script:@b1-01-named-pod/src/Fix.cs",
              actionId: namedId,
              documentKey: DOC_KEY,
            },
            explicit: {},
            positionals: [],
            commandPath: ["host", "call"],
          } as never),
      ).rejects.toThrow();

      const namedFiles = listOutboxFiles();
      expect(namedFiles.length).toBeGreaterThanOrEqual(1);
      const savedNamed = namedFiles
        .map((f) => JSON.parse(readFileSync(join(outboxDir, f), "utf8")) as Record<string, unknown>)
        .find((r) => r.actionId === namedId);
      expect(savedNamed).toBeTruthy();
      expect((savedNamed?.request as { key?: string })?.key).toBe(
        "script:@b1-01-named-pod/src/Fix.cs",
      );

      await new Promise((r) => setTimeout(r, 20));
      const discardAtNamed = new Date().toISOString();
      discardJournal(discardAtNamed);
      await host.reopenDocument("open-b1-01-reopened", 2);
      dropDoRequests = false;

      for (const attempt of [2, 3]) {
        const before = seenHeaders.length;
        console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
        await new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 5_000 })
          .hostCommand()
          .subCommands.call.run({
            values: {
              host: host.baseUrl,
              key: "script:@b1-01-named-pod/src/Fix.cs",
              actionId: namedId,
              documentKey: DOC_KEY,
            },
            explicit: {},
            positionals: [],
            commandPath: ["host", "call"],
          } as never);
        console.log = origLog;
        const outcome = JSON.parse(logs.at(-1) ?? "{}") as CapabilityActOutcome;
        expect(outcome.kind, `attempt ${attempt}: ${logs.at(-1)}`).toBe("refused");
        if (outcome.kind === "refused") expect(outcome.code).toBe("journal.discarded");
        const sent = seenHeaders.slice(before).find((h) => h.resend);
        expect(sent?.resend, `attempt ${attempt} resend header`).toBe(savedNamed?.firstSentAt);
        expect(Date.parse(sent!.resend!)).toBeLessThanOrEqual(Date.parse(discardAtNamed));
      }
      expect(countCommands()).toBe(0);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);

      dropDoRequests = true;
      const legacyScriptId = "legacy-script-01";
      await expect(
        new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 350 })
          .scriptCommand()
          .subCommands.execute.run({
            values: {
              host: host.baseUrl,
              actionId: legacyScriptId,
              documentKey: DOC_KEY,
              workspace: "default",
              scriptContent: 'WriteLine("lost-ack-legacy-script");',
              json: false,
              stdin: false,
            },
            explicit: { workspace: true },
            positionals: [],
            commandPath: ["script", "execute"],
          } as never),
      ).rejects.toThrow();

      await new Promise((r) => setTimeout(r, 20));
      const discardAtScript = new Date().toISOString();
      discardJournal(discardAtScript);
      dropDoRequests = false;

      for (const attempt of [2, 3]) {
        const before = seenHeaders.length;
        stdoutChunks.length = 0;
        process.stdout.write = ((chunk: string | Uint8Array) => {
          stdoutChunks.push(String(chunk));
          return true;
        }) as typeof process.stdout.write;
        process.exitCode = undefined;
        await new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 5_000 })
          .scriptCommand()
          .subCommands.execute.run({
            values: {
              host: host.baseUrl,
              actionId: legacyScriptId,
              documentKey: DOC_KEY,
              workspace: "default",
              scriptContent: 'WriteLine("lost-ack-legacy-script");',
              json: true,
              stdin: false,
            },
            explicit: { workspace: true },
            positionals: [],
            commandPath: ["script", "execute"],
          } as never);
        process.stdout.write = origStdoutWrite;
        process.exitCode = undefined;
        const scriptRetryJson = JSON.parse(stdoutChunks.join("").trim()) as {
          refusal?: { code?: string };
        };
        expect(scriptRetryJson.refusal?.code, `attempt ${attempt}: ${stdoutChunks.join("")}`).toBe(
          "journal.discarded",
        );
        const sent = seenHeaders.slice(before).find((h) => h.resend);
        expect(sent?.actionId, `attempt ${attempt} legacy x-pe-action-id`).toBe(legacyScriptId);
        expect(sent?.resend).toBeTruthy();
        expect(Date.parse(sent!.resend!)).toBeLessThanOrEqual(Date.parse(discardAtScript));
      }
      expect(countCommands()).toBe(0);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
    } finally {
      console.log = origLog;
      process.stdout.write = origStdoutWrite;
      process.exitCode = undefined;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-02: Do replays the original session after disconnect and refuses a different selector or author", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const peaBearerA = "b1-02-pea-thread-a";
    const peaBearerB = "b1-02-pea-thread-b";
    let scriptPath = "";
    const host = await bootHost({
      setupHomes: ({ userHome }) => {
        const podDir = join(userHome, "Pods", "b1-02-foreign-pod");
        mkdirSync(join(podDir, "src"), { recursive: true });
        writeFileSync(
          join(podDir, "pod.json"),
          JSON.stringify({
            id: "b1-02-foreign-pod",
            name: "B1-02 Foreign Pod",
            version: "1.0.0",
            entrypoints: [{ sourcePath: "src/Run.cs", name: "Run" }],
          }),
        );
        scriptPath = join(podDir, "src", "Run.cs");
        writeFileSync(scriptPath, 'WriteLine("foreign-script");');
      },
      mcpSessions: new Map<string, T3McpSession>([
        [
          peaBearerA,
          {
            thread: "thr-b1-02-a",
            turn: "t1",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner" as const,
          },
        ],
        [
          peaBearerB,
          {
            thread: "thr-b1-02-b",
            turn: "t1",
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner" as const,
          },
        ],
      ]),
      exchange: defaultScriptExchange(dispatched),
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    const logs: string[] = [];
    const origLog = console.log;
    try {
      const sdkActionId = randomUUID();
      const sdkReqBody = JSON.stringify({
        id: sdkActionId,
        key: "op:revit.apply.parameters-service-cache.refresh",
        target: { kind: "sdk-session", selection: { id: SDK_SESSION_ID } },
        input: {},
      });
      const first = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: sdkReqBody,
      });
      expect(first.status, first.text).toBe(200);
      expect((JSON.parse(first.text) as CapabilityActOutcome).kind).toBe("executed");
      expect(
        dispatched.filter((d) => d.key === "revit.apply.parameters-service-cache.refresh"),
      ).toHaveLength(1);

      await host.setSessions([
        {
          ...makeSessionRef(),
          sessionId: "revit-b1-replaced-session",
          sdkSessionId: "sdk-b1-replaced",
        },
      ]);

      const replay = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: sdkReqBody,
      });
      expect(replay.status, replay.text).toBe(200);
      const replayOutcome = JSON.parse(replay.text) as CapabilityActOutcome;
      expect(replayOutcome.kind, replay.text).toBe("executed");
      if (replayOutcome.kind === "executed" && replayOutcome.result.kind === "receipt") {
        expect(replayOutcome.result.receipt.id).toBe(sdkActionId);
        expect(replayOutcome.result.receipt.state).toBe("succeeded");
        expect(replayOutcome.result.receipt.target).toEqual({
          kind: "session",
          session: SESSION_ID,
        });
      }
      expect(
        dispatched.filter((d) => d.key === "revit.apply.parameters-service-cache.refresh"),
      ).toHaveLength(1);

      const conflictSel = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          id: sdkActionId,
          key: "op:revit.apply.parameters-service-cache.refresh",
          target: { kind: "sdk-session", selection: { id: "sdk-other" } },
          input: {},
        }),
      });
      expect(conflictSel.status, conflictSel.text).toBe(200);
      const conflictOutcome = JSON.parse(conflictSel.text) as CapabilityActOutcome;
      expect(conflictOutcome.kind).toBe("refused");
      if (conflictOutcome.kind === "refused") expect(conflictOutcome.code).toBe("action.id-reused");

      await host.setSessions([makeSessionRef()]);
      await host.reopenDocument("open-b1-02-restored", 2);

      const foreignActionId = randomUUID();
      const mcpA = await openMcpSession(host.baseUrl, { authorization: `Bearer ${peaBearerA}` });
      const runA = await mcpA.callTool("pe_do", {
        actionId: foreignActionId,
        key: "script:@b1-02-foreign-pod/src/Run.cs",
        documentKey: DOC_KEY,
      });
      expect(runA.isError, runA.text).toBe(false);

      await host.closeDocuments();
      rmSync(scriptPath);

      const mcpB = await openMcpSession(host.baseUrl, { authorization: `Bearer ${peaBearerB}` });
      const shared = await mcpB.callTool("pe_do", {
        key: "op:action.read",
        input: { id: foreignActionId },
      });
      expect(shared.isError, shared.text).toBe(false);
      expect(shared.parsed).toMatchObject({
        result: { action: { id: foreignActionId, state: "succeeded" } },
      });
      const full = await rawHttp(`${host.baseUrl}/actions?id=${foreignActionId}`, {
        headers: { [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
      });
      expect(JSON.parse(full.text)).toMatchObject([
        { id: foreignActionId, caller: { kind: "pea", thread: "thr-b1-02-a" } },
      ]);
      const retryB = await mcpB.callTool("pe_do", {
        actionId: foreignActionId,
        key: "script:@b1-02-foreign-pod/src/Run.cs",
        documentKey: DOC_KEY,
      });
      expect(retryB.isError, retryB.text).toBe(true);
      const refusalB = (retryB.parsed as { refusal?: { code?: string } }).refusal;
      expect(refusalB?.code, retryB.text).toBe("action.id-reused");

      const humanDirect = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          id: foreignActionId,
          key: "script:@b1-02-foreign-pod/src/Run.cs",
          target: { kind: "document", key: DOC_KEY },
        }),
      });
      expect(humanDirect.status).toBe(200);
      const humanDirectOutcome = JSON.parse(humanDirect.text) as CapabilityActOutcome;
      expect(humanDirectOutcome.kind).toBe("refused");
      if (humanDirectOutcome.kind === "refused")
        expect(humanDirectOutcome.code).toBe("action.id-reused");

      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      await new PeaCliCommands({ hostBaseUrl: host.baseUrl }).hostCommand().subCommands.call.run({
        values: {
          host: host.baseUrl,
          key: "script:@b1-02-foreign-pod/src/Run.cs",
          actionId: foreignActionId,
          documentKey: DOC_KEY,
        },
        explicit: {},
        positionals: [],
        commandPath: ["host", "call"],
      } as never);
      console.log = origLog;
      const humanCliOutcome = JSON.parse(logs.at(-1) ?? "{}") as CapabilityActOutcome;
      expect(humanCliOutcome.kind, logs.at(-1)).toBe("refused");
      if (humanCliOutcome.kind === "refused") expect(humanCliOutcome.code).toBe("action.id-reused");

      const retryA = await mcpA.callTool("pe_do", {
        actionId: foreignActionId,
        key: "script:@b1-02-foreign-pod/src/Run.cs",
        documentKey: DOC_KEY,
      });
      expect(retryA.isError, retryA.text).toBe(false);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
    } finally {
      console.log = origLog;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-03: exact shared Page library allowlist rejects scratch Page 'ui' bypass and POST /pages/pe.js while allowing same-origin GETs of /pages/pe.js and /pages/ui/pe-ui.js", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const host = await bootHost({
      exchange: defaultScriptExchange(dispatched),
      setupHomes: ({ userHome }) => {
        const uiPageDir = join(userHome, "Pages", "ui");
        mkdirSync(uiPageDir, { recursive: true });
        writeFileSync(join(uiPageDir, "index.html"), "<!doctype html><p>scratch page ui</p>");
      },
    });
    try {
      const uiEvents = await rawHttp(`${host.baseUrl}/pages/ui/events`, {
        method: "GET",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(uiEvents.status, uiEvents.text).toBe(403);

      const uiAct = await rawHttp(`${host.baseUrl}/pages/ui/act`, {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ key: "op:host.status" }),
      });
      expect(uiAct.status, uiAct.text).toBe(403);

      const postPeJs = await rawHttp(`${host.baseUrl}/pages/pe.js`, {
        method: "POST",
        headers: {
          "sec-fetch-site": "cross-site",
          cookie: "pe_browser=forged-invalid-cookie",
        },
        body: "{}",
      });
      expect(postPeJs.status, postPeJs.text).toBe(403);

      const getPeJs = await rawHttp(`${host.baseUrl}/pages/pe.js`, {
        method: "GET",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(getPeJs.status, getPeJs.text).toBe(200);
      expect(getPeJs.headers["content-type"]).toContain("javascript");

      const getPeUiJs = await rawHttp(`${host.baseUrl}/pages/ui/pe-ui.js`, {
        method: "GET",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(getPeUiJs.status, getPeUiJs.text).toBe(200);
      expect(getPeUiJs.headers["content-type"]).toContain("javascript");
    } finally {
      await host.close();
    }
  });

  test("B1-04: Page act separates inherited read scope from mutation write fences (doc-bound pod.list inherits projectHome, documentless native session read uses sole session, direct doc query needs no fence while mutation requires exact fence)", async () => {
    const dispatched: Array<{ sessionId: string; key: string; body: unknown }> = [];
    const host = await bootHost({
      authenticateRequest: async (req) =>
        req.headers["x-test-auth"] === "client"
          ? { kind: "authenticated", role: "client", sessionKind: "paired" }
          : { kind: "absent" },
      projectHome: "Projects/Hospital",
      setupHomes: ({ isolatedRoot }) => {
        const projPodDir = join(
          isolatedRoot,
          "shared-drive",
          "Projects",
          "Hospital",
          "Pe.Tools",
          "Pods",
          "project-scoped-pod",
        );
        mkdirSync(join(projPodDir, "src"), { recursive: true });
        writeFileSync(
          join(projPodDir, "pod.json"),
          JSON.stringify({
            id: "project-scoped-pod",
            name: "Project Scoped Pod",
            version: "1.0.0",
            entrypoints: [{ sourcePath: "src/Inspect.cs", name: "Inspect" }],
          }),
        );
        writeFileSync(join(projPodDir, "src", "Inspect.cs"), 'WriteLine("proj");');
      },
      exchange: (sessionId, req) => {
        const parsed = req.body
          ? (JSON.parse(req.body) as {
              key?: string;
              operationKey?: string;
              request?: unknown;
              body?: unknown;
            })
          : {};
        const opKey = String(parsed.key ?? parsed.operationKey ?? "");
        dispatched.push({ sessionId, key: opKey, body: parsed.body ?? parsed.request });
        return defaultScriptExchange([])(sessionId, req);
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    try {
      const slug = "b1-04-scope-page";
      const pubRes = await rawHttp(`${host.baseUrl}/pe/pages/publish`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          kind: "page",
          slug,
          title: "B1-04 Scope Page",
          html: "<!doctype html><html><body><p>scope</p></body></html>",
        }),
      });
      expect(pubRes.status, pubRes.text).toBe(201);

      const docPageHeaders = {
        "content-type": "application/json",
        "x-pe-page": slug,
        [HOST_CONTEXT_HEADER]: reveal(cliCtx),
      };
      const documentTarget = { kind: "document", key: DOC_KEY };
      const podListRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({ target: documentTarget, key: "op:pod.list", input: {} }),
      });
      expect(podListRes.status, podListRes.text).toBe(200);
      const podListOutcome = JSON.parse(podListRes.text) as CapabilityActOutcome;
      expect(podListOutcome.kind, podListRes.text).toBe("executed");
      if (podListOutcome.kind === "executed" && podListOutcome.result.kind === "immediate") {
        const pods = (podListOutcome.result.data as { pods?: Array<{ id: string }> }).pods ?? [];
        expect(
          pods.some((p) => p.id === "project-scoped-pod"),
          podListRes.text,
        ).toBe(true);
      }

      const docQueryRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({
          target: documentTarget,
          key: "op:revit.context.summary",
          input: {},
        }),
      });
      expect(docQueryRes.status, docQueryRes.text).toBe(200);
      expect((JSON.parse(docQueryRes.text) as CapabilityActOutcome).kind).toBe("executed");

      const missingFenceMut = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({
          key: "op:scripting.execute",
          target: documentTarget,
          input: { scriptContent: 'WriteLine("no-fence");' },
        }),
      });
      expect(missingFenceMut.status, missingFenceMut.text).toBe(200);
      expect(missingFenceMut.text).toContain("stale-fence");

      const staleFenceMut = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({
          key: "op:scripting.execute",
          target: {
            kind: "document",
            key: DOC_KEY,
            fence: { incarnationId: "inc-b1", openId: "stale-open-999", keyEpoch: 99 },
          },
          input: {
            scriptContent: 'WriteLine("stale-fence");',
          },
        }),
      });
      expect(staleFenceMut.status, staleFenceMut.text).toBe(200);
      expect(staleFenceMut.text).toContain("stale-fence");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);

      const sessionReadRes = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: docPageHeaders,
        body: JSON.stringify({ key: "op:ducts.tables", input: {} }),
      });
      expect(sessionReadRes.status, sessionReadRes.text).toBe(200);
      const sessionReadOutcome = JSON.parse(sessionReadRes.text) as CapabilityActOutcome;
      expect(sessionReadOutcome.kind, sessionReadRes.text).toBe("executed");
      expect(dispatched.some((d) => d.key === "ducts.tables" && d.sessionId === SESSION_ID)).toBe(
        true,
      );

      const sessionB = "revit-b1-session-b";
      await host.setSessions([
        makeSessionRef(),
        { ...makeSessionRef(), sessionId: sessionB, sdkSessionId: "sdk-b1-session-b" },
      ]);
      const strip = (key: string) =>
        rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: {
            "x-pe-page": slug,
            "x-test-auth": "client",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            key,
            surface: "revit-strip",
            target: { kind: "session", session: sessionB },
            input: {},
          }),
        });
      const stripReadRes = await strip("op:ducts.tables");
      expect(stripReadRes.status, stripReadRes.text).toBe(200);
      expect((JSON.parse(stripReadRes.text) as CapabilityActOutcome).kind).toBe("executed");
      expect(dispatched.some((d) => d.key === "ducts.tables" && d.sessionId === sessionB)).toBe(
        true,
      );

      const stripMutRes = await strip("op:revit.apply.parameters-service-cache.refresh");
      expect(stripMutRes.status, stripMutRes.text).toBe(200);
      const stripMutOutcome = JSON.parse(stripMutRes.text) as CapabilityActOutcome;
      expect(stripMutOutcome.kind, stripMutRes.text).toBe("refused");
      if (stripMutOutcome.kind === "refused") expect(stripMutOutcome.code).toBe("auth.read-only");
    } finally {
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-05 (Falsifiers d & e): pending outbox tolerates deleted --file/omitted --stdin & refuses modified file; legacy non-UUID via x-pe-action-id & conflict 400; address-only reopen replay vs fresh stale-fence refusal", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    let dropNextDoResponse = false;
    const host = await bootHost({
      exchange: (sessionId, req) => {
        const reply = defaultScriptExchange(dispatched)(sessionId, req);
        return reply;
      },
      onRequest: (req, res) => {
        if (dropNextDoResponse && req.method === "POST" && req.url?.startsWith("/pe/do")) {
          const origEnd = res.end.bind(res);
          res.end = ((..._args: unknown[]) => {
            req.socket.destroy();
            return res;
          }) as typeof res.end;
          void origEnd;
        }
        return false;
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    const logs: string[] = [];
    const stdoutChunks: string[] = [];
    const origLog = console.log;
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    try {
      const outboxDir = join(stateTree(host.stateDir).state, host.serviceName, "do-outbox");
      const hasOutboxFor = (id: string) =>
        existsSync(outboxDir) &&
        readdirSync(outboxDir).some(
          (f) =>
            (JSON.parse(readFileSync(join(outboxDir, f), "utf8")) as { actionId?: string })
              .actionId === id,
        );

      const legacyScriptId = "legacy-script-act-1";
      const tmpScriptFile = join(host.isolatedRoot, "Ephemeral.cs");
      writeFileSync(tmpScriptFile, 'WriteLine("legacy-script-ok");');
      dropNextDoResponse = true;
      await expect(
        new PeaCliCommands({ hostBaseUrl: host.baseUrl, timeoutMs: 450 })
          .scriptCommand()
          .subCommands.execute.run({
            values: {
              host: host.baseUrl,
              actionId: legacyScriptId,
              documentKey: DOC_KEY,
              workspace: "default",
              file: tmpScriptFile,
              json: false,
              stdin: false,
            },
            explicit: { workspace: true },
            positionals: [],
            commandPath: ["script", "execute"],
          } as never),
      ).rejects.toThrow();
      dropNextDoResponse = false;
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
      expect(hasOutboxFor(legacyScriptId)).toBe(true);

      const beforeModifiedHttp = dispatched.length;
      writeFileSync(tmpScriptFile, 'WriteLine("TAMPERED");');
      await expect(
        new PeaCliCommands({ hostBaseUrl: host.baseUrl }).scriptCommand().subCommands.execute.run({
          values: {
            host: host.baseUrl,
            actionId: legacyScriptId,
            documentKey: DOC_KEY,
            workspace: "default",
            file: tmpScriptFile,
            json: false,
            stdin: false,
          },
          explicit: { workspace: true },
          positionals: [],
          commandPath: ["script", "execute"],
        } as never),
      ).rejects.toThrow(/unacknowledged immutable request/i);
      expect(dispatched.length).toBe(beforeModifiedHttp);
      expect(hasOutboxFor(legacyScriptId)).toBe(true);

      rmSync(tmpScriptFile);
      const oldFence = host.currentFence();
      await host.reopenDocument("open-b1-05-reopened", 2);
      stdoutChunks.length = 0;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdoutChunks.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      await new PeaCliCommands({ hostBaseUrl: host.baseUrl })
        .scriptCommand()
        .subCommands.execute.run({
          values: {
            host: host.baseUrl,
            actionId: legacyScriptId,
            documentKey: DOC_KEY,
            workspace: "default",
            file: tmpScriptFile,
            json: true,
            stdin: false,
          },
          explicit: { workspace: true },
          positionals: [],
          commandPath: ["script", "execute"],
        } as never);
      process.stdout.write = origStdoutWrite;
      const recoveredScript = JSON.parse(stdoutChunks.join("").trim()) as {
        status?: string;
        output?: string;
      };
      expect(recoveredScript.status, stdoutChunks.join("")).toBe("Succeeded");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
      expect(hasOutboxFor(legacyScriptId)).toBe(false);

      const legacyCallId = "legacy-call-act-1";
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      await new PeaCliCommands({ hostBaseUrl: host.baseUrl }).hostCommand().subCommands.call.run({
        values: {
          host: host.baseUrl,
          key: "scripting.execute",
          actionId: legacyCallId,
          documentKey: DOC_KEY,
          request: JSON.stringify({
            scriptContent: 'WriteLine("legacy-call-ok");',
          }),
        },
        explicit: {},
        positionals: [],
        commandPath: ["host", "call"],
      } as never);
      console.log = origLog;
      const callRun1 = JSON.parse(logs.at(-1) ?? "{}") as CapabilityActOutcome;
      expect(callRun1.kind, logs.at(-1)).toBe("executed");
      if (callRun1.kind === "executed" && callRun1.result.kind === "receipt") {
        expect(callRun1.result.receipt.id).toBe(legacyCallId);
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);

      const conflictHeader = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_CONTEXT_HEADER]: reveal(cliCtx),
          "x-pe-action-id": "different-legacy-id",
        },
        body: JSON.stringify({
          id: randomUUID(),
          key: "op:host.status",
          input: {},
        }),
      });
      expect(conflictHeader.status, conflictHeader.text).toBe(400);

      const staleFresh = await rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          id: randomUUID(),
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY, fence: oldFence },
          input: { scriptContent: 'WriteLine("stale");' },
        }),
      });
      expect(staleFresh.status, staleFresh.text).toBe(200);
      const staleFreshOutcome = JSON.parse(staleFresh.text) as CapabilityActOutcome;
      expect(staleFreshOutcome.kind, staleFresh.text).toBe("refused");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);
    } finally {
      console.log = origLog;
      process.stdout.write = origStdoutWrite;
      process.exitCode = undefined;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-01-r2: concurrent cliDo race on empty outbox slot dispatches only winner without overwrite, and ambiguous refusal (no x-pe-not-dispatched) retains outbox while explicit notDispatched clears it", async () => {
    const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-b1-01-r2-"));
    const prevRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT;
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    process.env.PE_HOST_RUNTIME_ROOT = isolatedRoot;
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    const seenBodies: Array<Record<string, unknown>> = [];
    let mode: "drop" | "ambiguous-refusal" | "clean-refusal" = "drop";
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        seenBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (mode === "drop") {
          setTimeout(() => req.socket.destroy(), 50);
          return;
        }
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (mode === "clean-refusal") headers["x-pe-not-dispatched"] = "1";
        res.writeHead(200, headers);
        res.end(
          JSON.stringify({
            kind: "refused",
            refused: true,
            code: mode === "clean-refusal" ? "target.missing" : "capability.failed",
            reason: mode === "clean-refusal" ? "missing target" : "ambiguous failure",
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    const findOutbox = (id: string) => {
      const stateRoot = stateTree(isolatedRoot).state;
      if (!existsSync(stateRoot)) return undefined;
      for (const svc of readdirSync(stateRoot)) {
        const dir = join(stateRoot, svc, "do-outbox");
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir)) {
          const rec = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
          if (rec.actionId === id) return rec;
        }
      }
      return undefined;
    };
    try {
      const raceId = randomUUID();
      const [first, second] = await Promise.allSettled([
        cliDo({
          hostBaseUrl: baseUrl,
          actionId: raceId,
          timeoutMs: 120,
          resolve: async () => ({
            key: "op:scripting.execute",
            input: { scriptContent: 'WriteLine("winner-A");' },
          }),
        }),
        cliDo({
          hostBaseUrl: baseUrl,
          actionId: raceId,
          timeoutMs: 120,
          resolve: async () => ({
            key: "op:scripting.execute",
            input: { scriptContent: 'WriteLine("loser-B");' },
          }),
        }),
      ]);
      expect(first.status).toBe("rejected");
      expect(second.status).toBe("rejected");
      if (second.status === "rejected")
        expect(String(second.reason)).toContain("unacknowledged immutable request");
      expect(seenBodies.length).toBeGreaterThanOrEqual(1);
      expect(
        seenBodies.every(
          (b) =>
            (b.input as { scriptContent?: string })?.scriptContent === 'WriteLine("winner-A");',
        ),
      ).toBe(true);
      const savedWinner = findOutbox(raceId);
      expect(savedWinner).toBeTruthy();
      expect(
        ((savedWinner?.request as { input?: { scriptContent?: string } })?.input ?? {})
          .scriptContent,
      ).toBe('WriteLine("winner-A");');
      const winnerFirstSentAt = savedWinner?.firstSentAt;
      expect(typeof winnerFirstSentAt).toBe("string");

      mode = "ambiguous-refusal";
      const ambigId = randomUUID();
      const ambigOut = await cliDo({
        hostBaseUrl: baseUrl,
        actionId: ambigId,
        timeoutMs: 5_000,
        resolve: async () => ({ key: "op:scripting.execute", input: { scriptContent: "ambig" } }),
      });
      expect(ambigOut.kind).toBe("refused");
      expect(findOutbox(ambigId)).toBeTruthy();

      mode = "clean-refusal";
      const cleanId = randomUUID();
      const cleanOut = await cliDo({
        hostBaseUrl: baseUrl,
        actionId: cleanId,
        timeoutMs: 5_000,
        resolve: async () => ({ key: "op:scripting.execute", input: { scriptContent: "clean" } }),
      });
      expect(cleanOut.kind).toBe("refused");
      expect(findOutbox(cleanId)).toBeUndefined();
    } finally {
      server.close();
      if (prevRuntimeRoot === undefined) delete process.env.PE_HOST_RUNTIME_ROOT;
      else process.env.PE_HOST_RUNTIME_ROOT = prevRuntimeRoot;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      rmSync(isolatedRoot, { recursive: true, force: true });
    }
  });

  test("B1-07: standalone out-of-process HTTP pe_do persists do-outbox and sends ADMISSION_RESEND_HEADER after lost ack + journal discard", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    let dropDo = true;
    const seenResends: string[] = [];
    const host = await bootHost({
      exchange: defaultScriptExchange(dispatched),
      onRequest: (req) => {
        if (req.method === "POST" && req.url?.startsWith("/pe/do")) {
          const r = req.headers[ADMISSION_RESEND_HEADER];
          if (typeof r === "string") seenResends.push(r);
          if (dropDo) {
            req.socket.destroy();
            return true;
          }
        }
        return false;
      },
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    try {
      const actionId = randomUUID();
      const standaloneCtx = {
        host: processToolHost(host.baseUrl),
        agent: { toolCallId: actionId },
        mcp: { extra: { requestId: actionId } },
      };
      const firstRes = (await peDo.execute(
        {
          actionId,
          key: "op:scripting.execute",
          documentKey: DOC_KEY,
          input: {
            scriptContent: 'WriteLine("b1-07-standalone");',
          },
          timeoutSeconds: 5,
        } as never,
        standaloneCtx as never,
      )) as { isError?: boolean; content?: string };
      expect(firstRes.isError).toBe(true);
      const outboxDir = join(stateTree(host.stateDir).state, host.serviceName, "do-outbox");
      const saved = readdirSync(outboxDir)
        .map((f) => JSON.parse(readFileSync(join(outboxDir, f), "utf8")) as Record<string, unknown>)
        .find((r) => r.actionId === actionId);
      expect(saved).toBeTruthy();

      await new Promise((r) => setTimeout(r, 20));
      const db = new DatabaseSync(host.dbPath);
      try {
        db.prepare("DELETE FROM command").run();
        db.prepare(
          "INSERT OR REPLACE INTO kv (ns, key, value) VALUES ('meta', 'discarded_at', ?)",
        ).run(new Date().toISOString());
      } finally {
        db.close();
      }
      dropDo = false;
      seenResends.length = 0;

      const retryRes = (await peDo.execute(
        {
          actionId,
          key: "op:scripting.execute",
          documentKey: DOC_KEY,
          input: {
            scriptContent: 'WriteLine("b1-07-standalone");',
          },
          timeoutSeconds: 5,
        } as never,
        standaloneCtx as never,
      )) as { isError?: boolean; refusal?: { code?: string } };
      expect(retryRes.isError).toBe(true);
      expect(retryRes.refusal?.code).toBe("journal.discarded");
      expect(seenResends).toEqual([saved?.firstSentAt]);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
    } finally {
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("B1-08: raw admission survives SQLite reopen and remains readable by ID, but cannot replay as Do", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const exchange = defaultScriptExchange(dispatched);
    const first = await bootHost({ exchange });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const headers = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) };
    const id = randomUUID();
    const input = { scriptContent: 'WriteLine("raw-admission");' };
    const admission = {
      id,
      key: "scripting.execute",
      target: { kind: "document", key: DOC_KEY, fence: first.currentFence() },
      input,
    };
    try {
      try {
        const admitted = await rawHttp(`${first.baseUrl}/actions`, {
          method: "POST",
          headers,
          body: JSON.stringify(admission),
        });
        expect(admitted.status, admitted.text).toBe(202);
        expect((await settle(first.journal.wait(id))).state).toBe("succeeded");
      } finally {
        await first.close();
      }
      const second = await bootHost({ exchange, isolatedRoot: first.isolatedRoot });
      try {
        const read = await rawHttp(`${second.baseUrl}/actions?id=${id}`, { headers });
        const [row] = JSON.parse(read.text);
        expect(row).toMatchObject({
          id,
          state: "succeeded",
          caller: { kind: "human", via: "cli" },
          input,
        });
        const exact = await rawHttp(`${second.baseUrl}/actions`, {
          method: "POST",
          headers,
          body: JSON.stringify(admission),
        });
        expect(exact.status, exact.text).toBe(200);
        expect(JSON.parse(exact.text)).toEqual(row);
        const incompatible = await rawHttp(`${second.baseUrl}/pe/do`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id,
            key: "op:scripting.execute",
            target: { kind: "document", key: DOC_KEY },
            input,
          }),
        });
        expect(JSON.parse(incompatible.text)).toMatchObject({
          kind: "refused",
          code: "action.id-reused",
        });
        expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
      } finally {
        await second.close();
      }
    } finally {
      retireContext(cliCtx);
    }
  });

  test("B1-09: invalid typed reply throws on attempt 1 without retry loop while retaining outbox, and reading a running action writes zero ownerless outbox files", async () => {
    const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-b1-09-"));
    const prevRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT;
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    process.env.PE_HOST_RUNTIME_ROOT = isolatedRoot;
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    let hits = 0;
    const badServer = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ kind: "bogus-unrecognized-outcome" }));
    });
    await new Promise<void>((resolve) => badServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = badServer.address();
    const badUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      const badId = randomUUID();
      const started = Date.now();
      await expect(
        cliDo({
          hostBaseUrl: badUrl,
          actionId: badId,
          timeoutMs: 4_000,
          resolve: async () => ({ key: "op:scripting.execute", input: { scriptContent: "x" } }),
        }),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(hits).toBe(1);
      const stateRoot = stateTree(isolatedRoot).state;
      const outboxFiles = readdirSync(stateRoot).flatMap((svc) => {
        const d = join(stateRoot, svc, "do-outbox");
        return existsSync(d) ? readdirSync(d) : [];
      });
      expect(outboxFiles.length).toBe(1);
    } finally {
      badServer.close();
      if (prevRuntimeRoot === undefined) delete process.env.PE_HOST_RUNTIME_ROOT;
      else process.env.PE_HOST_RUNTIME_ROOT = prevRuntimeRoot;
      rmSync(isolatedRoot, { recursive: true, force: true });
    }

    let releaseRunning!: () => void;
    const runningGate = new Promise<void>((r) => {
      releaseRunning = r;
    });
    let startedRunning!: () => void;
    const runningStarted = new Promise<void>((r) => {
      startedRunning = r;
    });
    const host = await bootHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "host.ops.catalog") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              hostContractVersion: HOST_CONTRACT_VERSION,
              keys: ["host.ops.catalog", "scripting.execute"],
            },
          });
        }
        if (opKey === "scripting.execute") {
          return Effect.promise(async () => {
            startedRunning();
            await runningGate;
            return jsonReply({
              requestId,
              key: opKey,
              verdict: "ok",
              touched: wrote(["Edit"], { modified: [1] }),
              result: {
                status: "Succeeded",
                executionId: "b1-09-done",
                revitVersion: "2026",
                targetFramework: "net8.0-windows",
                output: "done",
                diagnostics: [],
              },
            });
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });
    const origLog = console.log;
    const logs: string[] = [];
    try {
      const runningId = randomUUID();
      const inFlight = rawHttp(`${host.baseUrl}/pe/do`, {
        method: "POST",
        headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(cliCtx) },
        body: JSON.stringify({
          id: runningId,
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: { scriptContent: 'WriteLine("slow");' },
        }),
      });
      await runningStarted;

      const outboxDir = join(stateTree(host.stateDir).state, host.serviceName, "do-outbox");
      const countOutbox = () => (existsSync(outboxDir) ? readdirSync(outboxDir).length : 0);
      expect(countOutbox()).toBe(0);

      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      await new PeaCliCommands({ hostBaseUrl: host.baseUrl }).hostCommand().subCommands.call.run({
        values: {
          host: host.baseUrl,
          key: "op:action.read",
          request: JSON.stringify({ id: runningId }),
        },
        explicit: {},
        positionals: [],
        commandPath: ["host", "call"],
      } as never);
      console.log = origLog;
      const cliRead = JSON.parse(logs.at(-1) ?? "{}") as CapabilityActOutcome;
      expect(cliRead.kind).toBe("executed");
      if (cliRead.kind === "executed" && cliRead.result.kind === "receipt")
        expect(cliRead.result.receipt.state).toBe("running");
      expect(countOutbox()).toBe(0);

      const mcpRead = (await peDo.execute(
        { key: "op:action.read", input: { id: runningId }, timeoutSeconds: 5 } as never,
        {
          host: processToolHost(host.baseUrl),
          agent: { toolCallId: randomUUID() },
          mcp: { extra: { requestId: randomUUID() } },
        } as never,
      )) as { ok?: boolean; result?: { state?: string } };
      expect(mcpRead.ok).toBe(true);
      expect(mcpRead.result?.state).toBe("running");
      expect(countOutbox()).toBe(0);

      releaseRunning();
      await inFlight;
    } finally {
      releaseRunning();
      console.log = origLog;
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      retireContext(cliCtx);
      await host.close();
    }
  });

  test("W1-SCRIPT-INTENT: real gunshi CLI parser and MCP refuse unsupported preview/mode flags and inputs with 0 dispatches while normal and rollback previews succeed", async () => {
    const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
    const peaBearer = "pea-w1-script-intent";
    const mcpSessions = new Map([
      [
        peaBearer,
        {
          thread: "thr-w1-intent",
          turn: "turn-w1-intent",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]);
    const host = await bootHost({
      mcpSessions,
      setupHomes: ({ userHome }) => {
        const podDir = join(userHome, "Pods", "intent-pod");
        mkdirSync(join(podDir, "src"), { recursive: true });
        writeFileSync(
          join(podDir, "pod.json"),
          JSON.stringify({
            id: "intent-pod",
            title: "Intent Pod",
            entrypoints: [{ sourcePath: "src/Run.cs", name: "Run" }],
          }),
        );
        writeFileSync(join(podDir, "src", "Run.cs"), 'WriteLine("intent-pod-ok");\n');
      },
      exchange: defaultScriptExchange(dispatched),
    });
    const cliCtx = mintContext({ kind: "human", via: "cli" });
    const prevHostCtx = process.env[HOST_CONTEXT_VARIABLE];
    const prevRuntimeRoot = process.env.PE_HOST_RUNTIME_ROOT;
    const isolatedOutbox = makeIsolatedTempDir(join(tmpdir(), "pe-w1-intent-outbox-"));
    process.env[HOST_CONTEXT_VARIABLE] = reveal(cliCtx);
    process.env.PE_HOST_RUNTIME_ROOT = isolatedOutbox;
    const outboxDir = join(stateTree(isolatedOutbox).state, host.serviceName, "do-outbox");
    const countOutbox = () => (existsSync(outboxDir) ? readdirSync(outboxDir).length : 0);
    const tsRoot = resolve(import.meta.dirname, "../../..");
    const peaMainPath = join(tsRoot, "apps", "pea", "src", "main.ts");
    const execFileAsync = promisify(execFileCb);
    const runRealPeaCli = async (argv: string[]) => {
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [peaMainPath, ...argv], {
          env: process.env,
          timeout: 20_000,
        });
        return { code: 0, stdout, stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return {
          code: typeof e.code === "number" ? e.code : 1,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? "",
        };
      }
    };
    try {
      const callArgs = [
        "host",
        "call",
        "--host",
        host.baseUrl,
        "--key",
        "op:scripting.execute",
        "--document-key",
        DOC_KEY,
        "--request",
        JSON.stringify({ scriptContent: 'WriteLine("cli-call-ok");' }),
      ];
      const badCases: Array<[string[], RegExp]> = [
        [[...callArgs, "--json=false"], /Boolean option '--json' does not accept an inline value/],
        [[...callArgs, "--json", "--typo"], /Unknown option '--typo' for 'host call'/],
        [[...callArgs, "--mode=safe"], /Unknown option '--mode'/],
        [
          [
            "host",
            "call",
            "--host",
            host.baseUrl,
            "--key",
            "script:@intent-pod/src/Run.cs",
            "--document-key",
            DOC_KEY,
            "--request",
            JSON.stringify({ mode: "safe" }),
          ],
          /unrecognized_keys[\s\S]*"mode"/,
        ],
      ];
      for (const [argv, pattern] of badCases) {
        const res = await runRealPeaCli(argv);
        expect(res.code, `expected non-zero for ${argv.join(" ")}: ${res.stderr}`).not.toBe(0);
        expect(res.stderr, `stderr for ${argv.join(" ")}`).toMatch(pattern);
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(0);
      expect(countOutbox()).toBe(0);
      const previewCli = await runRealPeaCli([
        "script",
        "execute",
        "--host",
        host.baseUrl,
        "--document-key",
        DOC_KEY,
        "--script-content",
        'WriteLine("cli-preview");',
        "--rollback",
        "--json",
      ]);
      expect(previewCli.code, previewCli.stderr).toBe(0);
      expect(JSON.parse(previewCli.stdout.trim())).toMatchObject({ status: "Succeeded" });
      const scriptCallsAfterPreview = dispatched.filter((d) => d.key === "scripting.execute");
      expect(scriptCallsAfterPreview).toHaveLength(1);
      expect((scriptCallsAfterPreview[0]!.body as Record<string, unknown>).rollback).toBe(true);

      const callCli = await runRealPeaCli([...callArgs, "--json"]);
      expect(callCli.code, callCli.stderr).toBe(0);
      expect(JSON.parse(callCli.stdout)).toMatchObject({ kind: "executed" });
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);

      await settle(host.runs.open({ thread: "thr-w1-intent", turn: "turn-w1-intent" }, [], false));
      const mcp = await openMcpSession(host.baseUrl, { authorization: `Bearer ${peaBearer}` });
      const readScript = await mcp.callTool("pe_read", {
        key: "script:@intent-pod/src/Run.cs",
        documentKey: DOC_KEY,
      });
      expect(readScript.isError || readScript.parsed.ok === false).toBe(true);

      const badMcpInput = await mcp.callTool("pe_do", {
        key: "script:@intent-pod/src/Run.cs",
        documentKey: DOC_KEY,
        input: { mode: "safe" },
      });
      expect(badMcpInput.isError || badMcpInput.parsed.ok === false).toBe(true);
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(2);

      const okMcpPreview = await mcp.callTool("pe_do", {
        key: "script:@intent-pod/src/Run.cs",
        documentKey: DOC_KEY,
        input: { rollback: true },
      });
      expect(okMcpPreview.isError, okMcpPreview.text).toBe(false);
      const scriptCallsAfterMcp = dispatched.filter((d) => d.key === "scripting.execute");
      expect(scriptCallsAfterMcp).toHaveLength(3);
      expect((scriptCallsAfterMcp[2]!.body as Record<string, unknown>).rollback).toBe(true);

      const countDbCommands = () => {
        const db = new DatabaseSync(host.dbPath, { readOnly: true });
        try {
          return (db.prepare("SELECT COUNT(*) AS n FROM command").get() as { n: number }).n;
        } finally {
          db.close();
        }
      };
      const postRawDo = (body: Record<string, unknown>) =>
        rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(cliCtx),
          },
          body: JSON.stringify(body),
        });
      const dispatchesBeforeRaw = dispatched.filter((d) => d.key === "scripting.execute").length;
      const cmdsBeforeRaw = countDbCommands();
      for (const badInput of [
        { mode: "safe" },
        { permissionMode: "ReadOnly" },
        { rollback: "false" },
      ]) {
        const res = await postRawDo({
          id: randomUUID(),
          key: "script:@intent-pod/src/Run.cs",
          target: { kind: "document", key: DOC_KEY },
          input: badInput,
        });
        expect(res.status, `named script ${JSON.stringify(badInput)} -> ${res.text}`).toBe(400);
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(
        dispatchesBeforeRaw,
      );
      expect(countDbCommands()).toBe(cmdsBeforeRaw);

      for (const badOpInput of [
        { scriptContent: 'WriteLine("no");', permissionMode: "ReadOnly" },
        { scriptContent: 'WriteLine("no");', mode: "safe" },
      ]) {
        const res = await postRawDo({
          id: randomUUID(),
          key: "op:scripting.execute",
          target: { kind: "document", key: DOC_KEY },
          input: badOpInput,
        });
        expect(res.status, res.text).toBe(200);
        const outcome = JSON.parse(res.text) as CapabilityActOutcome;
        expect(outcome.kind, res.text).toBe("refused");
        if (outcome.kind === "refused") expect(outcome.code).toBe("native.input");
      }
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(
        dispatchesBeforeRaw,
      );

      const nestedId = randomUUID();
      const nestedPayload = {
        id: nestedId,
        key: "script:@intent-pod/src/Run.cs",
        target: { kind: "document", key: DOC_KEY },
        input: {
          input: { mode: "safe", permissionMode: "ReadOnly" },
          rollback: true,
          timeoutSeconds: 30,
        },
      };
      const nestedRes = await postRawDo(nestedPayload);
      expect(nestedRes.status, nestedRes.text).toBe(200);
      expect((JSON.parse(nestedRes.text) as CapabilityActOutcome).kind).toBe("executed");
      const callsAfterNested = dispatched.filter((d) => d.key === "scripting.execute");
      expect(callsAfterNested).toHaveLength(dispatchesBeforeRaw + 1);
      expect(callsAfterNested.at(-1)!.body).toMatchObject({
        input: { mode: "safe", permissionMode: "ReadOnly" },
        rollback: true,
        timeoutSeconds: 30,
      });

      writeFileSync(
        join(host.userHome, "Pods", "intent-pod", "src", "Run.cs"),
        'WriteLine("changed-on-disk");\n',
      );
      const replayRes = await postRawDo(nestedPayload);
      expect(replayRes.status, replayRes.text).toBe(200);
      expect((JSON.parse(replayRes.text) as CapabilityActOutcome).kind).toBe("executed");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(
        dispatchesBeforeRaw + 1,
      );

      const reusedDiffRes = await postRawDo({
        ...nestedPayload,
        input: {
          input: { mode: "different" },
          rollback: true,
          timeoutSeconds: 30,
        },
      });
      expect(reusedDiffRes.status, reusedDiffRes.text).toBe(200);
      const reusedOutcome = JSON.parse(reusedDiffRes.text) as CapabilityActOutcome;
      expect(reusedOutcome.kind).toBe("refused");
      if (reusedOutcome.kind === "refused") expect(reusedOutcome.code).toBe("action.id-reused");
      expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(
        dispatchesBeforeRaw + 1,
      );
    } finally {
      if (prevHostCtx === undefined) delete process.env[HOST_CONTEXT_VARIABLE];
      else process.env[HOST_CONTEXT_VARIABLE] = prevHostCtx;
      if (prevRuntimeRoot === undefined) delete process.env.PE_HOST_RUNTIME_ROOT;
      else process.env.PE_HOST_RUNTIME_ROOT = prevRuntimeRoot;
      retireContext(cliCtx);
      rmSync(isolatedOutbox, { recursive: true, force: true });
      await host.close();
    }
  }, 60_000);

  for (const [state, lose, resent] of [
    [
      "its database folder was deleted",
      (dbPath: string) => rmSync(dirname(dbPath), { recursive: true }),
      { kind: "refused", code: "journal.discarded" },
    ],
    [
      "its fence file was deleted",
      (dbPath: string) => rmSync(peDbFencePath(dbPath)),
      { kind: "executed" },
    ],
  ] as const)
    test(`a host restarted after ${state} runs new work and never repeats earlier work`, async () => {
      const dispatched: Array<{ key: string; requestId: string; body: unknown }> = [];
      const ran = () => dispatched.filter((d) => d.key === "scripting.execute").length;
      const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-fence-restart-"));
      const boot = () => bootHost({ isolatedRoot, exchange: defaultScriptExchange(dispatched) });
      const cliCtx = mintContext({ kind: "human", via: "cli" });
      let host = await boot();
      const send = async (id: string, sentAt?: string) => {
        const answer = await rawHttp(`${host.baseUrl}/pe/do`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(cliCtx),
            ...(sentAt ? { [ADMISSION_RESEND_HEADER]: sentAt } : {}),
          },
          body: JSON.stringify({
            id,
            key: "op:scripting.execute",
            target: { kind: "document", key: DOC_KEY },
            input: { scriptContent: 'WriteLine("once");' },
          }),
        });
        return JSON.parse(answer.text) as CapabilityActOutcome;
      };
      try {
        const id = randomUUID();
        const sentAt = new Date().toISOString();
        expect((await send(id)).kind).toBe("executed");
        expect(ran()).toBe(1);
        await host.close();
        lose(host.dbPath);
        host = await boot();

        expect(await send(id, sentAt)).toMatchObject(resent);
        expect(await send(randomUUID(), sentAt)).toMatchObject({
          kind: "refused",
          code: "journal.discarded",
        });
        expect(ran()).toBe(1);
        expect((await send(randomUUID())).kind).toBe("executed");
        expect(ran()).toBe(2);
      } finally {
        retireContext(cliCtx);
        await host.close();
      }
    });
});
