import { request as nodeHttpRequest } from "node:http";
import {
  bootHost,
  DOC_KEY,
  DOC_FENCE,
  SESSION_ID,
  jsonReply,
  rawHttp,
  type ExchangeFn,
} from "./action-host.ts";

import {
  HOST_CONTEXT_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  HOST_RUNTIME_SERVICE_QUERY,
} from "@pe/host-contracts/contracts";
import {
  workTimelineSchema,
  bindWork,
  capabilityCatalogSchema,
  documentKeySchema,
  subjectCode,
  uniqueIdSchema,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { workAuthor } from "@pe/host-core/identity";
import { feedDep, feedFactSchema, staleUnder } from "@pe/host-contracts/agent/feed";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { snapshot as ductSliceSnapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { readFeedUntil } from "./feed-test.ts";

import { reveal } from "@pe/host-contracts/credential-read";
import { bridgeSessionsListSchema } from "@pe/host-contracts/operation-types";
import { IN_PROC_BASE_URL, RunRegistry, writer } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { SaveAsOccupied } from "@pe/runtime";
import { Deferred, Effect, Queue, Schema } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { settle } from "./effect-test.ts";

/** A local person's admitted identity, as the door mints it per request. */
const localWriter = (runs: RunRegistry["Service"]) =>
  settle(
    writer({
      requestId: randomUUID(),
      caller: { kind: "human" as const, via: "local" as const },
      readOnly: false,
    }).pipe(Effect.provideService(RunRegistry, runs)),
  );

const encoder = new TextEncoder();
/** Open an SSE stream via raw Node HTTP, resolve on headers + first data/comment chunk, then abort cleanly. */
function probeSse(
  url: string,
  headers: Record<string, string>,
): Promise<{ readonly status: number; readonly contentType: string; readonly firstChunk: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = nodeHttpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "");
        let buf = "";
        const done = () => {
          req.destroy();
          resolve({ status, contentType, firstChunk: buf });
        };
        res.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (status !== 200 || buf.includes("\n")) done();
        });
        res.on("end", done);
        res.on("error", () => done());
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function bootLiveHost(options: {
  readonly exchange: ExchangeFn;
  readonly settingsFixture?: "readable-user" | "denied-user";
}) {
  const projectPointer = "Hospital";
  let projectHome = "";
  const host = await bootHost({
    exchange: options.exchange,
    projectHome: options.settingsFixture ? projectPointer : null,
    setupHomes({ isolatedRoot, firmHome, userHome }) {
      projectHome = join(isolatedRoot, "shared-drive", projectPointer, "Pe.Tools");
      if (options.settingsFixture) {
        for (const [home, settings] of [
          [firmHome, { designFriction: 0.08 }],
          [projectHome, {}],
          [userHome, options.settingsFixture === "denied-user" ? { designFriction: 0.23 } : {}],
        ] as const) {
          mkdirSync(join(home, "Settings"), { recursive: true });
          writeFileSync(join(home, "Settings", "ducts.json"), JSON.stringify(settings));
        }
        if (options.settingsFixture === "denied-user")
          chmodSync(join(userHome, "Settings", "ducts.json"), 0o000);
      }
    },
  });
  return { ...host, projectHome };
}
/**
 * What a real `ducts.snapshot.roster` answers for a walk-shaped snapshot (`DuctSnapshots` roster branch): units and
 * terminals, no segments, and evidence that measured no element (its opening only).
 */
const rosterOf = <T extends typeof ductSliceSnapshot>(walk: T) => ({
  ...walk,
  nodes: walk.nodes.filter((node) => node.kind === "equipment" || node.kind === "terminal"),
  segments: [],
  evidence: walk.evidence && { ...walk.evidence, facts: [] },
});

describe("Desktop actions and reads", () => {
  test("D-006: Stop from live, another author in History and RunRegistry targets the dispatched request, and only successful writes create checkpoints", async () => {
    const inFlight = new Map<string, Deferred.Deferred<void>>();
    const cancelledRequestIds: string[] = [];
    const dispatched = await settle(Queue.unbounded<string>());

    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        // Handle POST /op/<requestId>/cancel immediately!
        const cancelMatch = /^\/op\/([^/]+)\/cancel$/.exec(request.path);
        if (cancelMatch) {
          const id = decodeURIComponent(cancelMatch[1]!);
          cancelledRequestIds.push(id);
          const entry = inFlight.get(id);
          if (entry) Deferred.doneUnsafe(entry, Effect.void);
          // A missing verdict requests another cancel delivery from the fleet.
          return jsonReply({ verdict: "cancelled", requestId: id });
        }

        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        const scriptContent = String((body.body ?? body.request)?.scriptContent ?? "");

        if (opKey === "scripting.execute" && scriptContent.includes("STOP_SHOULD_NOT_LAND")) {
          const deferred = Deferred.makeUnsafe<void>();
          inFlight.set(requestId, deferred);
          return Effect.gen(function* () {
            yield* Queue.offer(dispatched, requestId);
            yield* Deferred.await(deferred);
            inFlight.delete(requestId);
            return jsonReply({
              requestId,
              key: opKey,
              verdict: "cancelled",
              touched: { kind: "none" },
            });
          });
        }

        if (opKey === "scripting.execute") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            touched: { kind: "wrote", transactions: ["Edit"], added: 1, modified: 0, deleted: 0 },
            result: {
              status: "Succeeded",
              output: "checkpoint-write-ok",
              diagnostics: [],
              revitVersion: "2026",
              targetFramework: "net8.0-windows",
              executionId: requestId,
            },
          });
        }

        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    const peaRun = { thread: "thr-stop-d006", turn: "turn-stop-1" };
    const pea = {
      kind: "pea",
      context: `t3:${peaRun.thread}:${peaRun.turn}`,
      thread: peaRun.thread,
      run: peaRun,
    } as const;
    const peaContext = mintContext(pea);
    try {
      await settle(host.runs.open(peaRun, [], false));
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      const point = await settle(host.history.record(DOC_KEY, { kind: "captured" }));
      const snapshot = await settle(host.history.at(point.id));
      expect(snapshot._tag).toBe("Some");
      const held = {
        ...apiHeaders,
        [HOST_CONTEXT_HEADER]: reveal(peaContext),
        "x-pe-history-point": point.id,
      };
      const post = (path: string, body: unknown, headers: Record<string, string> = held) =>
        rawHttp(host.baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) });
      const script = {
        key: "scripting.execute",
        target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
        input: { scriptContent: "// STOP_SHOULD_NOT_LAND" },
      };
      for (const blocked of [
        await post("/actions", { ...script, id: randomUUID() }),
        await post("/pe/do", { ...script, key: "op:scripting.execute" }),
      ]) {
        expect(blocked.status).toBe(409);
        expect(blocked.text).toContain("history.read-only");
      }

      for (const mode of ["live", "history", "history-do"]) {
        const id = randomUUID();
        expect((await post("/actions", { ...script, id }, apiHeaders)).status).toBe(202);
        const requestId = await settle(Queue.take(dispatched));
        const db = new DatabaseSync(host.dbPath, { readOnly: true });
        try {
          expect(db.prepare("SELECT * FROM op_attempt WHERE id = ?").get(requestId)).toMatchObject({
            command_id: id,
            kind: "native",
            op_key: script.key,
            state: "dispatched",
            dispatched_ms: expect.any(Number),
          });
        } finally {
          db.close();
        }

        const denied = await host.inProc.handle(
          new Request(`${IN_PROC_BASE_URL}/actions/cancel`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-pe-history-point": point.id },
            body: JSON.stringify({ id }),
          }),
          { requestId: randomUUID(), caller: { kind: "human", via: "local" }, readOnly: true },
        );
        expect(denied.status).toBe(403);
        expect(cancelledRequestIds).toEqual([]);

        if (mode === "history-do") {
          for (const key of ["op:action.read", "op:action.cancel"]) {
            const response = await post("/pe/do", { key, input: { id } });
            expect(response.status).toBe(200);
            expect(JSON.parse(response.text).result.receipt).toMatchObject({
              id,
              state: "running",
            });
          }
        } else {
          const headers = mode === "live" ? apiHeaders : held;
          const rows = await rawHttp(host.baseUrl + "/actions?id=" + id, { headers });
          expect(JSON.parse(rows.text)).toMatchObject([{ id, state: "running" }]);
          expect((await post("/actions/cancel", { id }, headers)).status).toBe(202);
        }
        expect(await settle(host.journal.wait(id))).toMatchObject({
          state: "cancelled",
          caller: { kind: "human", via: "local" },
          steps: [{ id: requestId, state: "cancelled" }],
        });
        expect((await post("/actions/cancel", { id })).status).toBe(200);
        expect(cancelledRequestIds.splice(0)).toEqual([requestId]);
        expect(inFlight.size).toBe(0);
      }
      expect(await settle(host.history.at(point.id))).toEqual(snapshot);
      expect(await settle(host.history.list(DOC_KEY))).toEqual([point]);

      // ── Witness 6A-2: RunRegistry.stop for a Pea turn aborts in-flight Revit mutation ──
      const peaActionId = randomUUID();
      const peaInProcRes = await host.inProc.handle(
        new Request(`${IN_PROC_BASE_URL}/actions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...script, id: peaActionId }),
        }),
        {
          requestId: randomUUID(),
          caller: pea,
          readOnly: false,
        },
      );
      expect(peaInProcRes.status).toBe(202);

      const peaRequestId = await settle(Queue.take(dispatched));
      await settle(host.runs.apply({ type: "stop-requested", ...peaRun }));

      expect(await settle(host.journal.wait(peaActionId))).toMatchObject({
        state: "cancelled",
        caller: { kind: "pea", run: peaRun },
        steps: [{ id: peaRequestId, state: "cancelled" }],
      });
      expect(cancelledRequestIds).toEqual([peaRequestId]);
      expect(inFlight.size).toBe(0);

      // ── Witness 6B: Succeeded document write triggers automatic afterWrite CheckpointHistory ──
      expect(await settle(host.history.list(DOC_KEY))).toEqual([point]);
      const writeActionId = randomUUID();
      const writeRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: writeActionId,
          key: "scripting.execute",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: { scriptContent: "return 'ok';" },
        }),
      });
      expect(writeRes.status).toBe(202);
      const settledWrite = await settle(host.journal.wait(writeActionId));
      expect(settledWrite.state).toBe("succeeded");
      expect(settledWrite.steps.length).toBeGreaterThanOrEqual(1);
      expect(settledWrite.steps[0]!.kind).toBe("native");
      expect(settledWrite.steps[0]!.state).toBe("succeeded");

      await expect
        .poll(() => settle(host.history.list(DOC_KEY)))
        .toContainEqual(
          expect.objectContaining({
            reason: expect.objectContaining({ kind: "write", receipt: writeActionId }),
          }),
        );
    } finally {
      retireContext(peaContext);
      retireContext(humanContext);
      await host.close();
    }
  });

  test("D-008: host.resource { kind: 'inventory' } decodes through bridgeSessionsListSchema with connected session and exact openDocuments", async () => {
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        return jsonReply({
          requestId: String(body.requestId ?? randomUUID()),
          key: body.key,
          verdict: "ok",
          result: {},
        });
      },
    });

    try {
      const res = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        },
        body: JSON.stringify({
          read: "host.resource",
          args: { kind: "inventory" },
        }),
      });
      expect(res.status).toBe(200);
      const envelope = JSON.parse(res.text) as { value: unknown };

      // Decode directly through the EXACT schema `web/src/host/environment-state.ts:42` uses!
      const decoded = Schema.decodeUnknownSync(bridgeSessionsListSchema)(envelope.value);
      expect(decoded.sessions.length).toBe(1);
      expect(decoded.sessions[0]!.connected).toBe(true);
      expect(decoded.sessions[0]!.sessionId).toBe(SESSION_ID);
      expect(decoded.sessions[0]!.openDocumentCount).toBe(1);
      expect(decoded.sessions[0]!.openDocuments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: DOC_KEY,
            title: "Hospital.rvt",
            fence: DOC_FENCE,
          }),
        ]),
      );
    } finally {
      await host.close();
    }
  });

  test("D-009: browser EventSource GET /feed?peRuntimeService=<service> returns 200 text/event-stream, while missing or wrong peRuntimeService refuses 403", async () => {
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        return jsonReply({
          requestId: String(body.requestId ?? randomUUID()),
          key: body.key,
          verdict: "ok",
          result: {},
        });
      },
    });

    try {
      const browserHeaders = {
        origin: host.baseUrl,
        "sec-fetch-site": "same-origin",
        accept: "text/event-stream",
      };

      // 1. Valid browser EventSource request with `?peRuntimeService=<serviceName>` and NO header -> 200 SSE!
      const okSse = await probeSse(
        `${host.baseUrl}/feed?${HOST_RUNTIME_SERVICE_QUERY}=${encodeURIComponent(host.serviceName)}`,
        browserHeaders,
      );
      expect(okSse.status).toBe(200);
      expect(okSse.contentType).toContain("text/event-stream");
      expect(okSse.firstChunk.length).toBeGreaterThan(0);

      // 2. Missing `?peRuntimeService=` and no header with browser Origin -> 403 runtime.owner-missing!
      const missingRes = await rawHttp(`${host.baseUrl}/feed`, {
        method: "GET",
        headers: browserHeaders,
      });
      expect(missingRes.status).toBe(403);
      expect((JSON.parse(missingRes.text) as { refusal?: { code?: string } }).refusal?.code).toBe(
        "runtime.owner-missing",
      );

      // 3. Wrong `?peRuntimeService=wrong` with browser Origin -> 403 runtime.owner-mismatch!
      const wrongRes = await rawHttp(
        `${host.baseUrl}/feed?${HOST_RUNTIME_SERVICE_QUERY}=wrong-service`,
        {
          method: "GET",
          headers: browserHeaders,
        },
      );
      expect(wrongRes.status).toBe(403);
      expect((JSON.parse(wrongRes.text) as { refusal?: { code?: string } }).refusal?.code).toBe(
        "runtime.owner-mismatch",
      );
    } finally {
      await host.close();
    }
  });

  test("Fan details survive volatile walks, expire on document change and refuse incomplete claims", async () => {
    const baseSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    let walkCalls = 0;
    let tableCalls = 0;

    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());

        if (opKey === "ducts.snapshot.walk" || opKey === "ducts.snapshot.roster") {
          walkCalls += 1;
          // Mirror real Revit 2026: every live walk carries a fresh wall-clock `document.readAt`,
          // varying `document.elapsedMs` / `walk.elapsedMs`, AND unstable `segments`/`nodes`/`issues` order!
          const volatileSnapshot = structuredClone(baseSnapshot);
          volatileSnapshot.document.readAt = new Date(
            1_765_500_000_000 + walkCalls * 1_337,
          ).toISOString();
          volatileSnapshot.document.elapsedMs = 40 + walkCalls * 19;
          if (volatileSnapshot.walk) {
            volatileSnapshot.walk.elapsedMs = 12 + walkCalls * 7;
          }
          if (walkCalls % 2 === 0) {
            volatileSnapshot.segments.reverse();
            volatileSnapshot.nodes.reverse();
            volatileSnapshot.issues.reverse();
          }
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: volatileSnapshot,
          });
        }
        if (opKey === "ducts.tables") {
          tableCalls++;
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    try {
      const { RequestIdentity: CoreRequestIdentity } = await import("@pe/host-core");
      const readWalkDirect = () =>
        settle(
          host.revitRead
            .native("ducts.snapshot.walk", {
              via: null,
              request: { selector: { kind: "roster" } } as never,
              target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
            })
            .pipe(
              Effect.provide(FeedDepsNoopLayer),
              Effect.provideService(CoreRequestIdentity, {
                requestId: randomUUID(),
                caller: { kind: "human", via: "local" },
                readOnly: true,
              }),
            ),
        );

      // ── Witness 10A: Volatile-field stability (kills naive body-hashing) ──
      const w1 = await readWalkDirect();
      const w2 = await readWalkDirect();
      expect(w1.body.document.readAt).not.toBe(w2.body.document.readAt);
      expect(w1.body.document.elapsedMs).not.toBe(w2.body.document.elapsedMs);
      expect(w1.version).toBe(
        `doc:${DOC_FENCE.incarnationId}:${DOC_FENCE.openId}:${DOC_FENCE.keyEpoch}:1`,
      );
      expect(w2.version).toBe(w1.version);

      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      // Fetch roster to pick a real fan subject.
      const rosterRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({ read: "fans.calc", args: { target: DOC_KEY, fan: "all" } }),
      });
      expect(rosterRes.status).toBe(200);
      const rosterJson = JSON.parse(rosterRes.text) as {
        value: { rows: Array<{ unitId: number; uniqueId: string; portIndex: number }> };
      };
      const fanRow = rosterJson.value.rows[0]!;
      const fanSubject = subjectCode({
        keyKind: "UniqueId",
        key: uniqueIdSchema.parse(fanRow.uniqueId),
        sub: { port: fanRow.portIndex },
      });

      // Drive real single-fan `fans.calc` (openFan -> fanOverview + fanInputs + fanElements + fanCalcBreakdown)
      // while EVERY consecutive `ducts.snapshot.walk` mutates readAt/elapsedMs/array order!
      const walksBefore = walkCalls;
      const tablesBefore = tableCalls;
      const openRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "fans.calc",
          args: { target: DOC_KEY, fan: [fanSubject] },
        }),
      });
      expect(openRes.status).toBe(200);
      expect(openRes.text).not.toContain("Stale sheet basis");
      // Prove multiple volatile `ducts.snapshot.walk` calls actually ran inside openFan!
      expect(tableCalls).toBeGreaterThan(tablesBefore);
      expect(walkCalls - walksBefore).toBeGreaterThanOrEqual(4);

      const openJson = JSON.parse(openRes.text) as {
        value: {
          open: {
            overview: { basis: string };
            inputs: { basis: string };
            elements: { basis: string };
            calcBreakdown: { basis: string };
          } | null;
        };
      };
      expect(openJson.value.open).not.toBeNull();
      const overviewBasis = openJson.value.open!.overview.basis;
      expect(overviewBasis.length).toBeGreaterThan(0);
      expect(openJson.value.open!.inputs.basis).toBe(overviewBasis);
      expect(openJson.value.open!.elements.basis).toBe(overviewBasis);
      expect(openJson.value.open!.calcBreakdown.basis).toBe(overviewBasis);

      // A separate detail read carrying `overviewBasis` on the SAME unchanged document (despite new readAt/order) succeeds 200!
      const detail = () =>
        rawHttp(`${host.baseUrl}/pe/reads/value`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            read: "fans.calc-detail",
            args: {
              target: DOC_KEY,
              mode: "fan",
              unitId: fanRow.unitId,
              portIndex: fanRow.portIndex,
              basis: overviewBasis,
              detail: { kind: "inputs" },
            },
          }),
        });
      expect((await detail()).status).toBe(200);

      // ── Witness 10B: Document-change invalidation (kills constant/static version) ──
      await host.emitDocumentChanged(2);
      const w3 = await readWalkDirect();
      expect(w3.version).toBe(
        `doc:${DOC_FENCE.incarnationId}:${DOC_FENCE.openId}:${DOC_FENCE.keyEpoch}:2`,
      );
      expect(w3.version).not.toBe(w1.version);

      // A detail read carrying the pre-change `overviewBasis` MUST now honestly fail "Stale sheet basis"!
      const staleDetailRes = await detail();
      expect(staleDetailRes.status).toBe(500);
      expect(staleDetailRes.text).toContain("Stale sheet basis");

      // A fan selected without complete native evidence cannot authorize a plan.
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      const workKey = bindWork("fans", DOC_KEY);
      const started = await ws.start(workKey, {}, by, randomUUID());
      expect(started.ok).toBe(true);
      const viewed = await ws.view(workKey, "fans");
      expect(viewed).not.toBeNull();

      const staged = await ws.write(workKey, "fans", by, {
        kind: "apply",
        expectedRevision: viewed!.revision,
        press: randomUUID(),
        label: "Stage a fan port for an incomplete claim",
        patches: [
          {
            path: ["writeIntent", "edit"],
            value: { value: { walk: { unitId: fanRow.unitId, portIndex: fanRow.portIndex } } },
          },
        ],
      });
      expect(staged.ok).toBe(true);
      const invalid = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: randomUUID(),
          key: "sheet.plan",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: { work: { key: workKey, revision: (await ws.view(workKey, "fans"))!.revision } },
        }),
      });
      expect(invalid.status, invalid.text).toBe(409);
      expect(JSON.parse(invalid.text)).toMatchObject({ error: { code: "ducts.claim-incomplete" } });
    } finally {
      retireContext(humanContext);
      await host.close();
    }
  });

  test("Sheet plan sends the reviewed opening, revision and evidence. Only sheet.apply supplies its native via", async () => {
    const ductsSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    const planDispatches: unknown[] = [];
    const planExpects: unknown[] = [];
    const internalDispatches: Array<{
      readonly key: string;
      readonly hasViaKey: boolean;
      readonly via: unknown;
    }> = [];

    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());

        const hasViaKey = Object.hasOwn(body, "via");
        const via = body.via;

        // Mirror Revit's `OpCallGate.Require(op.Definition, via, body)` for Internal == true ops!
        if (opKey === "ducts.apply" || opKey === "revit.detail.parameter-values") {
          internalDispatches.push({ key: opKey, hasViaKey, via });
          if (typeof via !== "string" || via.trim().length === 0) {
            return jsonReply(
              {
                requestId,
                key: opKey,
                verdict: "failed",
                code: "BadRequest",
                detail: `'${opKey}' is internal; invoke its derived command.`,
              },
              400,
            );
          }
        }

        if (opKey === "ducts.snapshot.walk" || opKey === "ducts.snapshot.roster") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: opKey === "ducts.snapshot.roster" ? rosterOf(ductsSnapshot) : ductsSnapshot,
          });
        }
        if (opKey === "ducts.tables") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        }
        if (opKey === "ducts.apply.plan") {
          planDispatches.push({ key: opKey, target: body.target ?? null });
          planExpects.push((body.body ?? body.request)?.expect);
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            result: {
              previewOnly: true,
              writes: [
                {
                  kind: "store",
                  id: 0,
                  outcome: "planned",
                },
              ],
              counts: { planned: 1, written: 0, refused: 0, unchanged: 0 },
              storeRevision: 1,
            },
          });
        }
        if (opKey === "ducts.apply") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            touched: { kind: "wrote", transactions: ["Edit"], added: 0, modified: 1, deleted: 0 },
            result: {
              previewOnly: false,
              writes: [{ kind: "store", id: 0, outcome: "written" }],
              counts: { planned: 0, written: 1, refused: 0, unchanged: 0 },
              storeRevision: 2,
            },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    try {
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      // Seed both sibling Work docs and stage one rule table edit on `duct-systems` so `sheet.plan`
      // has real work to plan (`nothingToWrite: false`) and MUST dispatch `ducts.apply.plan`!
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      const fansWorkKey = bindWork("fans", DOC_KEY);
      const ductsWorkKey = bindWork("duct-systems", DOC_KEY);
      expect((await ws.start(fansWorkKey, {}, by, randomUUID())).ok).toBe(true);
      expect((await ws.start(ductsWorkKey, {}, by, randomUUID())).ok).toBe(true);
      const ductsInitial = await ws.view(ductsWorkKey, "duct-systems");
      expect(ductsInitial).not.toBeNull();
      const stagedRule = await ws.write(ductsWorkKey, "duct-systems", by, {
        kind: "apply",
        expectedRevision: ductsInitial!.revision,
        press: "press-d011-plan",
        label: "Stage round elbow rule table for D-011 witness",
        patches: [
          {
            path: ["rules", "elbow-round-smooth", "edit"],
            value: { value: { table: "CD3-21" } },
          },
        ],
      });
      expect(stagedRule.ok).toBe(true);
      const ductsViewed = await ws.view(ductsWorkKey, "duct-systems");
      expect(ductsViewed).not.toBeNull();

      const planId = randomUUID();
      const planRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: planId,
          key: "sheet.plan",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: {
            work: {
              key: ductsWorkKey,
              revision: ductsViewed!.revision,
            },
          },
        }),
      });
      expect(planRes.status).toBe(202);
      const settled = await settle(host.journal.wait(planId));
      expect(settled.state).toBe("succeeded");
      expect(settled.steps.length).toBeGreaterThanOrEqual(1);
      expect(settled.steps[0]!.key).toBe("ducts.apply.plan");

      // This read seals the plan, so it must target the basis (revision and source) used for review.
      expect(planDispatches).toEqual([
        {
          key: "ducts.apply.plan",
          target: { key: DOC_KEY, fence: DOC_FENCE, changeRevision: 1, source: DOC_KEY },
        },
      ]);
      // The write carries the native evidence of every read its proposal decided from, verbatim. This store-only
      // ruling decides from the slot roster and the roster snapshot, so the one roster answer is sent for each read.
      // Native code, not the host, judges it; this witnesses forwarding only.
      const roster = rosterOf(ductsSnapshot).evidence;
      expect(planExpects).toEqual([{ reads: [roster, roster] }]);
      const applyId = randomUUID();
      const applyRes = await rawHttp(`${host.baseUrl}/actions`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          id: applyId,
          key: "sheet.apply",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: {
            work: { key: ductsWorkKey, revision: ductsViewed!.revision },
          },
        }),
      });
      expect(applyRes.status, `sheet.apply response: ${applyRes.text}`).toBe(202);
      const settledApply = await settle(host.journal.wait(applyId));
      expect(settledApply.state).toBe("succeeded");
      expect(
        settledApply.steps.some((s) => s.key === "ducts.apply" && s.state === "succeeded"),
      ).toBe(true);
      expect(internalDispatches).toEqual([
        { key: "ducts.apply", hasViaKey: true, via: "sheet.apply" },
      ]);

      // 2. Direct `POST /call` for `ducts.apply` MUST be refused (raw mutation retired on `/call`, never forges `via`).
      const directApplyCall = await rawHttp(`${host.baseUrl}/call`, {
        method: "POST",
        headers: {
          ...apiHeaders,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: DOC_KEY,
          [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
        },
        body: JSON.stringify({ key: "ducts.apply", request: {} }),
      });
      expect(directApplyCall.status).toBe(409);
      expect(internalDispatches).toHaveLength(1);

      // 3. Direct `POST /call` for an Internal == true Read op (`revit.detail.parameter-values`) MUST
      //    omit `via` on the wire so Revit's `OpCallGate.Require` refuses it with 400!
      const directInternalRead = await rawHttp(`${host.baseUrl}/call`, {
        method: "POST",
        headers: {
          ...apiHeaders,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: DOC_KEY,
          [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
        },
        body: JSON.stringify({
          key: "revit.detail.parameter-values",
          request: { edits: [{ elementId: 101, parameterName: "Mark", value: "M1" }] },
        }),
      });
      expect(directInternalRead.status).toBe(400);
      expect(directInternalRead.text).toContain(
        "'revit.detail.parameter-values' is internal; invoke its derived command.",
      );
      expect(internalDispatches).toEqual([
        { key: "ducts.apply", hasViaKey: true, via: "sheet.apply" },
        { key: "revit.detail.parameter-values", hasViaKey: false, via: undefined },
      ]);
    } finally {
      retireContext(humanContext);
      await host.close();
    }
  });

  async function checkStagedFans(denyUserTier: boolean) {
    const ductsSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    const seenRosterLabelParams: Array<string | undefined> = [];

    const host = await bootLiveHost({
      settingsFixture: denyUserTier ? "denied-user" : "readable-user",
      exchange: (_sessionId, request) => {
        const body = request.body ? JSON.parse(request.body) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "ducts.snapshot.roster" || opKey === "ducts.snapshot.walk") {
          if (opKey === "ducts.snapshot.roster") {
            seenRosterLabelParams.push(
              (body.body as { labelParameter?: string } | undefined)?.labelParameter,
            );
          }
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: ductsSnapshot,
          });
        }
        if (opKey === "ducts.tables") {
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const humanContext = mintContext({ kind: "human", via: "local" });
    const userSettings = join(host.userHome, "Settings", "ducts.json");
    try {
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      const readTiers = () =>
        settle(host.homeRead.tiers("ducts", DOC_KEY).pipe(Effect.provide(FeedDepsNoopLayer)));
      const writeFirmSetting = async (designFriction: number) => {
        const tier = (await readTiers()).find(({ home }) => home.tier === "firm");
        if (!tier?.sha256) throw new Error("Expected existing firm ducts settings");
        const by = await localWriter(host.runs);
        const receipt = await settle(
          host.homesService.apply(
            [
              {
                at: tier.at,
                bytes: encoder.encode(JSON.stringify({ designFriction })),
                expect: { priorSha256: tier.sha256 },
              },
            ],
            by,
          ),
        );
        expect(receipt).toMatchObject([{ priorSha256: tier.sha256 }]);
      };

      // 1. Read initial revisions for `duct-systems` and `fans` Work via HTTP.
      const getDucts0 = await rawHttp(
        `${host.baseUrl}/pe/route-state/duct-systems?target=${encodeURIComponent(DOC_KEY)}`,
        { method: "GET", headers: apiHeaders },
      );
      expect(getDucts0.status).toBe(200);
      const initialDucts = JSON.parse(getDucts0.text) as { revision: number };

      const getFans0 = await rawHttp(
        `${host.baseUrl}/pe/route-state/fans?target=${encodeURIComponent(DOC_KEY)}`,
        { method: "GET", headers: apiHeaders },
      );
      expect(getFans0.status).toBe(200);
      const initialFans = JSON.parse(getFans0.text) as { revision: number };

      // 2. Stage real Work via `POST /pe/route-state/duct-systems/apply?target=<DOC_KEY>` and
      //    `POST /pe/route-state/fans/apply?target=<DOC_KEY>` (writes the bare docs into pe.db).
      const applyDuctsRes = await rawHttp(
        `${host.baseUrl}/pe/route-state/duct-systems/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            expectedRevision: initialDucts.revision,
            press: "press-d013-stage-ducts",
            label: "Stage rule table and labelParameter for D-013 witness",
            patches: [
              {
                path: ["rules", "elbow-round-smooth", "edit"],
                value: { value: { table: "CD3-21" } },
              },
              {
                path: ["labelParameter", "edit"],
                value: { value: "PE_Equipment_Mark" },
              },
            ],
          }),
        },
      );
      expect(applyDuctsRes.status).toBe(200);
      const stagedDucts = JSON.parse(applyDuctsRes.text) as { ok?: boolean; revision: number };
      expect(stagedDucts.ok).toBe(true);
      expect(stagedDucts.revision).toBe(initialDucts.revision + 1);

      const fanSubjectCode = subjectCode({
        keyKind: "UniqueId",
        key: uniqueIdSchema.parse("fixture:100"),
      });
      const applyFansRes = await rawHttp(
        `${host.baseUrl}/pe/route-state/fans/apply?target=${encodeURIComponent(DOC_KEY)}`,
        {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            expectedRevision: initialFans.revision,
            press: "press-d013-stage-fans",
            label: "Stage ratedEsp for D-013 witness",
            patches: [
              {
                path: ["ratedEsp", fanSubjectCode, "edit"],
                value: { value: { inWg: 1.75 } },
              },
            ],
          }),
        },
      );
      expect(applyFansRes.status).toBe(200);
      const stagedFans = JSON.parse(applyFansRes.text) as { ok?: boolean; revision: number };
      expect(stagedFans.ok).toBe(true);
      expect(stagedFans.revision).toBe(initialFans.revision + 1);

      // Prove pe.db stores the bare route doc, with the route's schema stamp in its own column.
      const inspectDb = new DatabaseSync(host.dbPath, { readOnly: true });
      try {
        for (const [kind, expectedRev] of [
          ["duct-systems", stagedDucts.revision],
          ["fans", stagedFans.revision],
        ] as const) {
          const row = inspectDb
            .prepare("SELECT revision, schema_version, doc_json FROM subject WHERE kind = ?")
            .get(kind) as
            | { revision: number; schema_version: number; doc_json: string }
            | undefined;
          expect(row).toBeDefined();
          expect(row!.revision).toBe(expectedRev);
          expect(row!.schema_version).toBeGreaterThanOrEqual(1);
          const stored = JSON.parse(row!.doc_json) as Record<string, unknown>;
          for (const envelopeKey of ["version", "schemaVersion", "revision", "doc"])
            expect(stored).not.toHaveProperty(envelopeKey);
        }
      } finally {
        inspectDb.close();
      }

      seenRosterLabelParams.length = 0;
      const pressures = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({ read: "fans.pressures", args: { target: DOC_KEY } }),
      });
      expect(pressures.status, pressures.text).toBe(200);
      expect(
        JSON.parse(pressures.text).value.rows.find((row: { unitId: number }) => row.unitId === 100)
          ?.ratedEspInWg,
      ).toBe(1.75);
      expect(seenRosterLabelParams.length).toBeGreaterThan(0);
      expect(new Set(seenRosterLabelParams)).toEqual(new Set(["PE_Equipment_Mark"]));
      const held = JSON.parse(pressures.text) as { seq: number; deps: string[] };
      const expectStaleAfterSettingChange = async (
        answer: typeof held,
        tier: "firm" | "project" | "user",
      ) => {
        const dep = feedDep.settings(tier, "ducts");
        const fact = await readFeedUntil(
          `${host.baseUrl}/feed?after=${answer.seq}`,
          apiHeaders,
          (raw) => feedFactSchema.safeParse(raw).data?.event.dep === dep,
        );
        expect(staleUnder(answer, feedFactSchema.parse(fact))).toBe(true);
      };
      expect(held.deps).toEqual(
        expect.arrayContaining([
          feedDep.settings("firm", "ducts"),
          feedDep.settings("user", "ducts"),
          feedDep.settings("project", "ducts"),
        ]),
      );
      await writeFirmSetting(0.11);
      await expectStaleAfterSettingChange(held, "firm");

      // Edit existing files on disk to exercise the project and user directory watchers.
      writeFileSync(
        join(host.projectHome, "Settings", "ducts.json"),
        JSON.stringify({ designFriction: 0.21 }),
      );
      await expectStaleAfterSettingChange(held, "project");
      if (!denyUserTier) {
        writeFileSync(userSettings, JSON.stringify({ designFriction: 0.24 }));
        await expectStaleAfterSettingChange(held, "user");
      }

      if (denyUserTier) {
        const tiers = await readTiers();
        const user = tiers.find((tier) => tier.home.tier === "user")!;
        expect(user).toMatchObject({
          value: null,
          sha256: null,
          problem: expect.stringContaining("refused access"),
        });
        expect(tiers.find((tier) => tier.home.tier === "firm")).toMatchObject({
          value: { designFriction: 0.11 },
          problem: null,
        });
        const direct = await settle(
          host.homeRead.file(user.at).pipe(Effect.result, Effect.provide(FeedDepsNoopLayer)),
        );
        expect(direct).toMatchObject({
          _tag: "Failure",
          failure: { problem: "home.denied", status: 403 },
        });

        // The Settings screen needs the first Machine census frame from this host.
        await expect
          .poll(
            async () =>
              (
                await rawHttp(`${host.baseUrl}/pe/reads/value`, {
                  method: "POST",
                  headers: apiHeaders,
                  body: JSON.stringify({ read: "host.resource", args: { kind: "machine" } }),
                })
              ).status,
          )
          .toBe(200);
        const settings = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({ read: "settings.machine", args: {} }),
        });
        expect(settings.status, settings.text).toBe(200);
        const screen = JSON.parse(settings.text);
        expect(screen.value.settings.ducts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ tier: "user", sha256: null, error: expect.any(String) }),
            expect.objectContaining({ tier: "firm", json: { designFriction: 0.11 } }),
          ]),
        );
        await writeFirmSetting(0.12);
        await expectStaleAfterSettingChange(screen, "firm");
      }
      seenRosterLabelParams.length = 0;
      // 3. Call real `POST /pe/reads/value` `fans.roster` (invokes `ductsCoreReads.designLayers` -> `WorkRead` -> `ductsDocumentSchema.parse`).
      //    MUST return HTTP 200 (zero 500 `Unrecognized keys: "version", "schemaVersion", "revision", "doc"`)
      //    AND reflect the staged `ratedEsp` (1.75 in-wg) in the returned roster!
      const rosterRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "fans.roster",
          args: { target: DOC_KEY },
        }),
      });
      expect(rosterRes.status).toBe(200);
      expect(rosterRes.text).not.toContain("Unrecognized keys");
      const rosterJson = JSON.parse(rosterRes.text) as {
        value: {
          rows: Array<{ unitId: number; ratedEspInWg: number | null }>;
        };
      };
      const fanRow = rosterJson.value.rows.find((r) => r.unitId === 100);
      expect(fanRow).toBeDefined();
      expect(fanRow!.ratedEspInWg).toBe(1.75);

      expect(seenRosterLabelParams).toEqual(["PE_Equipment_Mark"]);
      // 4. Also call `ducts.overview` to verify `ductsCoreReads.designLayers` feeds staged `labelParameter`!
      seenRosterLabelParams.length = 0;
      const overviewRes = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "ducts.overview",
          args: { target: DOC_KEY },
        }),
      });
      expect(overviewRes.status).toBe(200);
      expect(seenRosterLabelParams).toContain("PE_Equipment_Mark");
    } finally {
      if (denyUserTier && existsSync(userSettings)) chmodSync(userSettings, 0o600);
      retireContext(humanContext);
      await host.close();
    }
  }
  test("D-013: Staging Work via POST /pe/route-state/duct-systems/apply keeps POST /pe/reads/value fans.roster 200 and reflects staged Work", () =>
    checkStagedFans(false));
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "PUR-017: fans.pressures uses permitted settings tiers when the user file denies access",
    () => checkStagedFans(true),
  );
  test("D-015: the capability catalogue reads Revit's internal command list with via='route:capabilities.find' through OpCallGate, while direct POST /call cannot", async () => {
    const commandListDispatches: Array<{ readonly hasViaKey: boolean; readonly via: unknown }> = [];
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "revit.read.commands.list") {
          commandListDispatches.push({ hasViaKey: Object.hasOwn(body, "via"), via: body.via });
          // Mirror Revit's `OpCallGate.Require`: `Internal = true` (RevitDataRequestService.cs).
          if (typeof body.via !== "string" || body.via.trim().length === 0)
            return jsonReply(
              {
                requestId,
                key: opKey,
                verdict: "failed",
                code: "BadRequest",
                detail: `'${opKey}' is internal; invoke its derived command.`,
              },
              400,
            );
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: {
              rows: [
                {
                  id: "ID_OBJECTS_WALL",
                  title: "Wall",
                  path: "Architecture > Build > Wall",
                  shortcut: "WA",
                  canPost: true,
                  iconPngBase64: null,
                },
                { id: "ID_FILE_SAVE", title: "Save", path: null, shortcut: null, canPost: false },
              ],
              page: { totalCount: 2, returnedCount: 2, isTruncated: false },
            },
          });
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });
    const humanContext = mintContext({ kind: "human", via: "local" });
    try {
      const apiHeaders = {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(humanContext),
      };

      // (a) Direct `POST /call` names no derived command: `via` never crosses the wire, so the gate
      //     refuses it. No browser or Pea caller can reach the internal list around the catalogue.
      const direct = await rawHttp(`${host.baseUrl}/call`, {
        method: "POST",
        headers: {
          ...apiHeaders,
          [HOST_RPC_DOCUMENT_KEY_HEADER]: DOC_KEY,
          [HOST_RPC_BRIDGE_SESSION_HEADER]: SESSION_ID,
        },
        body: JSON.stringify({ key: "revit.read.commands.list", request: {} }),
      });
      expect(direct.status).toBe(400);
      expect(direct.text).toContain(
        "'revit.read.commands.list' is internal; invoke its derived command.",
      );
      expect(commandListDispatches).toEqual([{ hasViaKey: false, via: undefined }]);

      // (b) The catalogue door One Find and Pea's find read (`host.resource` `capabilities` for one
      //     open document) sends the route's provenance, passes the gate, and projects the rows.
      const res = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          read: "host.resource",
          args: { kind: "capabilities", doc: DOC_KEY, session: SESSION_ID },
        }),
      });
      expect(res.status, res.text).toBe(200);
      const catalog = capabilityCatalogSchema.parse(
        (JSON.parse(res.text) as { value: unknown }).value,
      );
      expect(catalog.sources["Revit commands"]).toEqual({ state: "ready" });
      expect(
        catalog.capabilities
          .filter((row) => row.kind === "revit")
          .map(({ key, title, description, finds, availability }) => ({
            key,
            title,
            description,
            finds,
            availability: availability?.state,
          })),
      ).toEqual([
        {
          key: "revit:ID_OBJECTS_WALL",
          title: "Wall",
          description: "Architecture > Build > Wall",
          finds: ["Architecture > Build > Wall", "WA"],
          availability: "available",
        },
        {
          key: "revit:ID_FILE_SAVE",
          title: "Save",
          description: "Post this command in Revit.",
          finds: [],
          availability: "unavailable",
        },
      ]);
      expect(commandListDispatches.slice(1)).toEqual([
        { hasViaKey: true, via: "route:capabilities.find" },
      ]);
    } finally {
      retireContext(humanContext);
      await host.close();
    }
  });

  test("W5 Work unification: sheet.apply retires consumed duct-systems cells in its settle transaction, keeps a later edit, stamps the receipt, and rolls back whole", async () => {
    const ductsSnapshot = {
      ...structuredClone(ductSliceSnapshot),
      nodes: ductSliceSnapshot.nodes.map((node) =>
        node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
      ),
    };
    // `ducts.apply` waits on this gate when one is set, so a write can land mid-run.
    let applyGate: Promise<void> | null = null;
    let applyReached = () => {};
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
        const opKey = String(body.key ?? body.operationKey ?? "");
        const requestId = String(body.requestId ?? randomUUID());
        if (opKey === "ducts.snapshot.walk" || opKey === "ducts.snapshot.roster")
          return jsonReply({ requestId, key: opKey, verdict: "ok", result: ductsSnapshot });
        if (opKey === "ducts.tables")
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            result: { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          });
        if (opKey === "ducts.apply.plan")
          return jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            result: {
              previewOnly: true,
              writes: [{ kind: "store", id: 0, outcome: "planned" }],
              counts: { planned: 1, written: 0, refused: 0, unchanged: 0 },
              storeRevision: 1,
            },
          });
        if (opKey === "ducts.apply") {
          const reply = jsonReply({
            requestId,
            key: opKey,
            verdict: "ok",
            ranOn: body.target,
            touched: { kind: "wrote", created: [], modified: [0], deleted: [] },
            result: {
              previewOnly: false,
              writes: [{ kind: "store", id: 0, outcome: "written" }],
              counts: { planned: 0, written: 1, refused: 0, unchanged: 0 },
              storeRevision: 2,
            },
          });
          applyReached();
          const gate = applyGate;
          return gate ? Effect.promise(() => gate.then(() => reply)) : reply;
        }
        return jsonReply({ requestId, key: opKey, verdict: "ok", result: {} });
      },
    });

    const human = { kind: "human", via: "local" } as const;
    const peaRun = { thread: "thr-w5-unify", turn: "turn-w5-unify-1" };
    const pea = {
      kind: "pea",
      context: `t3:${peaRun.thread}:${peaRun.turn}`,
      thread: peaRun.thread,
      run: peaRun,
    } as const;
    // The host holds one live context credential at a time: each request mints its caller's own.
    const send = async (
      caller: typeof human | typeof pea,
      url: string,
      init: { method: string; body?: string },
    ) => {
      const token = mintContext(caller);
      try {
        return await rawHttp(url, {
          ...init,
          headers: {
            "content-type": "application/json",
            [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
            [HOST_CONTEXT_HEADER]: reveal(token),
          },
        });
      } finally {
        retireContext(token);
      }
    };
    const ductsKey = bindWork("duct-systems", DOC_KEY);
    const ductsUrl = `${host.baseUrl}/pe/route-state/duct-systems?target=${encodeURIComponent(DOC_KEY)}`;
    const applyUrl = `${host.baseUrl}/pe/route-state/duct-systems/apply?target=${encodeURIComponent(DOC_KEY)}`;
    const A = ["rules", "elbow-round-smooth", "edit"];
    const B = ["rules", "elbow-rect-smooth", "edit"];
    const current = async () => {
      const res = await send(human, ductsUrl, { method: "GET" });
      expect(res.status).toBe(200);
      return JSON.parse(res.text) as {
        revision: number;
        doc: { rules?: Record<string, { edit?: { value?: unknown } | null } | undefined> };
      };
    };
    const stage = async (
      caller: typeof human | typeof pea,
      press: string,
      patches: ReadonlyArray<{ path: string[]; value: unknown }>,
    ) => {
      const expectedRevision = (await current()).revision;
      const res = await send(caller, applyUrl, {
        method: "POST",
        body: JSON.stringify({
          expectedRevision,
          press,
          label: press,
          patches,
        }),
      });
      expect(res.status, res.text).toBe(200);
      const written = JSON.parse(res.text) as { ok: boolean; revision: number };
      expect(written.ok, res.text).toBe(true);
      return written.revision;
    };
    const sheetAction = async (key: "sheet.plan" | "sheet.apply", revision: number) => {
      const id = randomUUID();
      const res = await send(human, `${host.baseUrl}/actions`, {
        method: "POST",
        body: JSON.stringify({
          id,
          key,
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input: { work: { key: ductsKey, revision } },
        }),
      });
      expect(res.status, `${key}: ${res.text}`).toBe(202);
      return id;
    };
    const db = new DatabaseSync(host.dbPath);
    const edits = () =>
      (
        db
          .prepare(
            `SELECT e.revision, e.record_json FROM work_edit e JOIN subject s ON s.id = e.subject_id
             WHERE s.kind = 'duct-systems' ORDER BY e.ord`,
          )
          .all() as { revision: number; record_json: string }[]
      ).map((row) => ({
        revision: row.revision,
        record: JSON.parse(row.record_json) as {
          kind: string;
          actor: { kind: string; thread?: string };
          press?: string;
          receipt?: string;
          consumedBy?: string;
          changes: { path: string[] }[];
        },
      }));
    const workDigest = () =>
      JSON.stringify([
        db.prepare("SELECT revision, doc_json FROM subject WHERE kind = 'duct-systems'").all(),
        edits(),
      ]);
    const storedReceipt = (id: string) => {
      const row = db.prepare("SELECT revision, receipt_json FROM command WHERE id = ?").get(id) as
        | { revision: number; receipt_json: string }
        | undefined;
      return (
        row && {
          revision: row.revision,
          receipt: JSON.parse(row.receipt_json) as {
            state: string;
            retirements: unknown;
            steps: { key: string; state: string }[];
          },
        }
      );
    };
    try {
      await settle(host.runs.open(peaRun, [], false));
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      expect((await ws.start(bindWork("fans", DOC_KEY), {}, by, randomUUID())).ok).toBe(true);
      expect((await ws.start(ductsKey, {}, by, randomUUID())).ok).toBe(true);

      // Both requests send the same forged author. The door partitions the read by the
      // authenticated caller and the step must still be the one that caller actually saw.
      const timeline = async (caller: typeof human | typeof pea) => {
        const res = await send(caller, `${host.baseUrl}/pe/reads/value`, {
          method: "POST",
          body: JSON.stringify({
            read: "work.timeline",
            args: { works: [ductsKey], by: workAuthor(human)!.key },
          }),
        });
        expect(res.status, res.text).toBe(200);
        return workTimelineSchema.parse(JSON.parse(res.text).value);
      };
      const undoDisplayed = async (expected: unknown) => {
        const res = await send(human, applyUrl.replace("/apply?", "/history?"), {
          method: "POST",
          body: JSON.stringify({ works: [ductsKey], direction: "undo", expected }),
        });
        expect(res.status, res.text).toBe(200);
        return JSON.parse(res.text) as unknown;
      };
      await stage(human, "first", [{ path: A, value: { value: { table: "CD3-21" } } }]);
      const displayed = (await timeline(human)).undo;
      expect(displayed).toMatchObject({ label: "first" });
      expect((await timeline(pea)).undo).toBeNull();
      const moved = await stage(human, "second", [
        { path: B, value: { value: { table: "CD3-9" } } },
      ]);
      expect(await undoDisplayed(displayed)).toMatchObject({ ok: false, code: "stale_revision" });
      expect((await current()).revision).toBe(moved);
      expect(await undoDisplayed((await timeline(human)).undo)).toMatchObject({ ok: true });
      expect(await undoDisplayed(displayed)).toMatchObject({ ok: true });

      // A verified Page at the core seam can stage a duct rule the Sheet can read.
      // Its initiating thread cannot claim the step.
      const page = await settle(
        writer({
          requestId: randomUUID(),
          readOnly: false,
          caller: { kind: "page", page: "page:@tools/pages/ducts", initiator: pea },
        }).pipe(Effect.provideService(RunRegistry, host.runs)),
      );
      const pageEdit = await ws.write(ductsKey, ductsKey.route, page, {
        kind: "apply",
        press: "page",
        expectedRevision: (await current()).revision,
        patches: [{ path: A, value: { value: { table: "CD3-21" } } }],
      });
      expect(pageEdit).toMatchObject({
        ok: true,
        doc: { rules: { "elbow-round-smooth": { edit: { by: "page" } } } },
      });
      const pagePlan = await sheetAction("sheet.plan", (await current()).revision);
      expect((await settle(host.journal.wait(pagePlan))).state).toBe("succeeded");
      expect((await timeline(pea)).undo).toBeNull();
      const offered = await ws.timeline([ductsKey], workAuthor(page.caller)!.key);
      expect(await ws.step([ductsKey], page, "undo", offered.undo!)).toMatchObject({ ok: true });

      // 1. The person stages two rule tables in one edit, and the Sheet plans them.
      const staged = await stage(human, "press-w5-stage", [
        { path: A, value: { value: { table: "CD3-21" } } },
        { path: B, value: { value: { table: "CD3-9" } } },
      ]);
      const planId = await sheetAction("sheet.plan", staged);
      expect((await settle(host.journal.wait(planId))).state).toBe("succeeded");

      // 2. sheet.apply binds at `staged`; while Revit holds the write, Pea edits B past `consumedAt`.
      let release = () => {};
      applyGate = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => (applyReached = resolve));
      const applyId = await sheetAction("sheet.apply", staged);
      await reached;
      const later = await stage(pea, "press-w5-later", [
        { path: B, value: { value: { table: "CD3-12" } } },
      ]);
      expect(later).toBeGreaterThan(staged);
      release();
      const settled = await settle(host.journal.wait(applyId));
      expect(settled.state, JSON.stringify(settled)).toBe("succeeded");

      // (a) The receipt names what the run confirmed it consumed: never "none".
      expect(settled.retirements).toEqual([
        { work: ductsKey, route: "duct-systems", paths: [A, B] },
      ]);

      // (b) The consumed rung is gone; the edit made after consumption survives.
      const after = await current();
      expect(after.doc.rules?.["elbow-round-smooth"]?.edit ?? null).toBeNull();
      expect(after.doc.rules?.["elbow-rect-smooth"]?.edit?.value).toEqual({ table: "CD3-12" });
      const rows = edits();
      const retire = rows.findLast((row) => row.record.kind === "retire")!;
      expect(retire.record.receipt).toBe(applyId);
      expect(retire.record.changes.map((change) => change.path)).toEqual([A]);

      // (c) The consumed edit carries the receipt, and the person's undo of it is refused.
      const stagedEdit = rows.find((row) => row.record.press === "press-w5-stage")!;
      expect(stagedEdit.revision).toBe(staged);
      expect(stagedEdit.record.consumedBy).toBe(applyId);
      expect(stagedEdit.record.actor.kind).toBe("human");
      // (e) Pea's own write is stamped with Pea as the actor, its thread included.
      const laterEdit = rows.find((row) => row.record.press === "press-w5-later")!;
      expect(laterEdit.record.actor).toMatchObject({ kind: "pea", thread: peaRun.thread });
      expect(laterEdit.record.consumedBy).toBeUndefined();
      const ack = (await ws.view(ductsKey, "duct-systems"))!.history!.acks.find(
        (entry) => entry.revision === staged,
      )!;
      expect(ack.receiptId ?? stagedEdit.record.consumedBy).toBe(applyId);
      const undo = await send(human, applyUrl, {
        method: "POST",
        body: JSON.stringify({
          kind: "restore",
          restoreOf: staged,
          press: "press-w5-undo",
          expectedRevision: after.revision,
          patches: ack.inverse,
        }),
      });
      const undone = JSON.parse(undo.text) as { ok?: boolean; error?: string };
      expect(undone.ok, undo.text).not.toBe(true);
      expect(undo.text).toMatch(/applied|consumed/i);
      expect((await current()).revision).toBe(after.revision);

      // (d) A settle transaction that fails retires nothing and records nothing: the receipt stays
      //     as its last step left it, and Work keeps every cell and every edit.
      const restaged = await stage(human, "press-w5-restage", [
        { path: A, value: { value: { table: "CD3-21" } } },
      ]);
      const replanId = await sheetAction("sheet.plan", restaged);
      expect((await settle(host.journal.wait(replanId))).state).toBe("succeeded");
      const before = workDigest();
      let resume = () => {};
      applyGate = new Promise<void>((resolve) => (resume = resolve));
      const arrived = new Promise<void>((resolve) => (applyReached = resolve));
      const abortedId = await sheetAction("sheet.apply", restaged);
      await arrived;
      // Armed only once Revit holds the write: the next retire insert, in the settle, fails.
      db.exec(`CREATE TRIGGER w5_abort_retire BEFORE INSERT ON work_edit
        WHEN json_extract(NEW.record_json, '$.kind') = 'retire'
        BEGIN SELECT RAISE(ABORT, 'w5: injected settle failure'); END`);
      let armed = true;
      try {
        resume();
        // The step settles in its own transaction; the settle that follows it fails whole.
        const landed = (row: ReturnType<typeof storedReceipt>) =>
          row?.receipt.steps.some(
            (step) => step.key === "ducts.apply" && step.state === "succeeded",
          );
        let last = storedReceipt(abortedId);
        for (let i = 0; i < 200 && !landed(last); i++) {
          await new Promise((r) => setTimeout(r, 10));
          last = storedReceipt(abortedId);
        }
        expect(landed(last), "the Revit step settled before the window").toBe(true);
        await new Promise((r) => setTimeout(r, 500));
        const held = storedReceipt(abortedId)!;
        expect(held).toEqual(last);
        expect(held.receipt).toMatchObject({ state: "running", retirements: "undecided" });
        expect(workDigest()).toBe(before);
        expect((await current()).doc.rules?.["elbow-round-smooth"]?.edit?.value).toEqual({
          table: "CD3-21",
        });
        // The settle already ran and failed, rather than not having run yet: with the fault gone,
        // nothing retries it in this process, so the row and Work stay exactly as they were.
        db.exec("DROP TRIGGER w5_abort_retire");
        armed = false;
        await new Promise((r) => setTimeout(r, 500));
        expect(storedReceipt(abortedId)).toEqual(held);
        expect(workDigest()).toBe(before);
      } finally {
        if (armed) db.exec("DROP TRIGGER w5_abort_retire");
      }
    } finally {
      db.close();
      await host.close();
    }
  });
  test("W5 Save As (P-115): applyDocumentLineage rekeys every route's Work, or refuses an occupied destination and moves nothing", async () => {
    const host = await bootLiveHost({
      exchange: (_sessionId, request) => {
        const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
        return jsonReply({ requestId: body.requestId, key: body.key, verdict: "ok", result: {} });
      },
    });
    const db = new DatabaseSync(host.dbPath, { readOnly: true });
    const rows = () =>
      JSON.stringify([
        db.prepare("SELECT kind, scope_key, revision, doc_json FROM subject ORDER BY id").all(),
        db.prepare("SELECT subject_id, revision, record_json FROM work_edit ORDER BY id").all(),
        db.prepare("SELECT lineage_id FROM document_lineage ORDER BY lineage_id").all(),
      ]);
    const vacant = (route: string, document: DocumentKey) =>
      db
        .prepare("SELECT revision, doc_json FROM subject WHERE kind = ? AND scope_key = ?")
        .get(route, `${route}/document:${document}`) as
        | { revision: number; doc_json: string }
        | undefined;
    try {
      const ws = host.readRuntime.workspace!;
      const by = await localWriter(host.runs);
      const OTHER = documentKeySchema.parse("doc-w5-save-as-other");
      const THIRD = documentKeySchema.parse("doc-w5-save-as-third");
      for (const route of ["fans", "duct-systems"])
        expect((await ws.start(bindWork(route, DOC_KEY), {}, by, randomUUID())).ok).toBe(true);
      const ducts = bindWork("duct-systems", DOC_KEY);
      const staged = await ws.write(ducts, "duct-systems", by, {
        kind: "apply",
        expectedRevision: (await ws.view(ducts, "duct-systems"))!.revision,
        press: "press-w5-save-as",
        label: "Stage a rule table before Save As",
        patches: [
          { path: ["rules", "elbow-round-smooth", "edit"], value: { value: { table: "CD3-21" } } },
        ],
      });
      if (!staged.ok) throw Error(`staging refused: ${JSON.stringify(staged)}`);

      // 1. Another Work already holds the destination for one route: nothing moves, for any route.
      expect((await ws.start(bindWork("duct-systems", OTHER), {}, by, randomUUID())).ok).toBe(true);
      const before = rows();
      let published = 0;
      const occupied = await ws
        .applyDocumentLineage(
          [{ id: "lin-occupied#1", from: DOC_KEY, to: OTHER }],
          () => published++,
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(occupied).toBeInstanceOf(SaveAsOccupied);
      expect((occupied as SaveAsOccupied).routes).toEqual(["duct-systems"]);
      expect(rows()).toBe(before);
      expect(published).toBe(0);

      // 2. A free destination: every route's Work moves with its edits; each source is left vacant.
      const history = (await ws.view(ducts, "duct-systems"))!.history!.acks;
      await ws.applyDocumentLineage(
        [{ id: "lin-free#1", from: DOC_KEY, to: THIRD }],
        () => published++,
      );
      expect(published).toBe(1);
      const moved = (await ws.view(bindWork("duct-systems", THIRD), "duct-systems"))!;
      expect(moved.doc).toMatchObject({
        rules: { "elbow-round-smooth": { edit: { value: { table: "CD3-21" } } } },
      });
      expect(moved.history!.acks.map((ack) => [ack.revision, ack.press])).toEqual(
        history.map((ack) => [ack.revision, ack.press]),
      );
      expect((await ws.view(bindWork("fans", THIRD), "fans"))!.revision).toBe(1);
      for (const route of ["fans", "duct-systems"]) {
        const left = vacant(route, DOC_KEY)!;
        expect(left.doc_json).toBe("null");
        expect(left.revision).toBeGreaterThan(route === "fans" ? 1 : staged.revision);
      }
    } finally {
      db.close();
      await host.close();
    }
  });
});
