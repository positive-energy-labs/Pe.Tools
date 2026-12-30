import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import {
  bindFile,
  bindWork,
  ADMISSION_RESEND_HEADER,
  personKeySchema,
} from "@pe/host-contracts/agent";

import { randomUUID } from "node:crypto";

import { mkdirSync, rmSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { reveal } from "@pe/host-contracts/credential-read";

import { workAuthor } from "@pe/host-core";
import { peDbFencePath } from "@pe/host-internal/sqlite";

import { describe, expect, test } from "vite-plus/test";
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
  rawHttp,
  jsonReply,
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
  test("revit:<id> posts one ribbon command for a person and a Page, and the raw leaf stays refused on both doors", async () => {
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

      for (const caller of ["human", "page"] as const) {
        posted.length = 0;
        const commandId = `ID_FILE_SAVE_${caller.toUpperCase()}`;
        const key = `revit:${commandId}`;
        {
          const said = await post("/pe/pages/launch", caller === "page" ? page : human, {
            key,
            target,
          });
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

      const mismatch = await post("/pe/pages/launch", human, { key: "revit:ID_MISMATCH", target });
      expect(mismatch.body).toMatchObject({ kind: "refused", code: "capability.post-unconfirmed" });

      posted.length = 0;
      const input = { commandId: "ID_FILE_SAVE" };
      const claims = { owner: "revit.post", route: "revit.post" };
      for (const headers of [human, page]) {
        expect(
          (await post("/pe/pages/launch", headers, { key: `op:${leaf}`, target, input })).status,
        ).toBe(400);
        const raw = { id: randomUUID(), key: leaf, target, input };
        const direct = await post("/actions", headers, raw);
        expect(direct.status).toBe(409);
        expect(JSON.stringify(direct.body)).toContain(`does not declare Internal leaf '${leaf}'`);
        const claimed = await post(
          "/actions",
          { ...headers, "x-pe-route": "revit.post" },
          { ...raw, ...claims },
        );
        expect(claimed.status).toBeGreaterThanOrEqual(400);
      }
      expect(posted).toEqual([]);
    } finally {
      retireContext(humanCtx);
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

  test("B1-08: raw admission survives SQLite reopen and remains readable by ID, but cannot replay different input", async () => {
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
        const incompatible = await rawHttp(second.baseUrl + "/actions", {
          method: "POST",
          headers,
          body: JSON.stringify({ ...admission, input: { scriptContent: "different" } }),
        });
        expect(incompatible.text).toContain("action.id-reused");
        expect(dispatched.filter((d) => d.key === "scripting.execute")).toHaveLength(1);
      } finally {
        await second.close();
      }
    } finally {
      retireContext(cliCtx);
    }
  });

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
        const answer = await rawHttp(`${host.baseUrl}/actions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HOST_CONTEXT_HEADER]: reveal(cliCtx),
            ...(sentAt ? { [ADMISSION_RESEND_HEADER]: sentAt } : {}),
          },
          body: JSON.stringify({
            id,
            key: "scripting.execute",
            target: { kind: "document", key: DOC_KEY, fence: host.currentFence() },
            input: { scriptContent: 'WriteLine("once");' },
          }),
        });
        if (answer.status >= 400)
          return { kind: "refused", code: JSON.parse(answer.text).error.code };
        expect((await settle(host.journal.wait(id))).state).toBe("succeeded");
        return { kind: "executed" };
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
