/**
 * SCT-03/04/05/11 through the production host: the real desktop composition (pe.db, cache.db and
 * blobs on disk), real routes over real HTTP, and a Revit stand-in only at the bridge wire.
 * Space Sweep goes through `POST /call` and `POST /pe/do`; the schedule grid through
 * `POST /schedules/readings` and `POST /pe/do`. The stand-in counts every native dispatch, so a
 * reuse hit is visible as a missing `revit.detail.space-sweep` or `revit.detail.schedules` call.
 */
import { NodeHttpServer } from "@effect/platform-node";
import {
  HOST_CONTEXT_HEADER,
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
} from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";

import { documentKeySchema, type DocumentKey } from "@pe/host-contracts/agent";
import { feedDep } from "@pe/host-contracts/agent/feed";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import type { ServiceHostHandle } from "@pe/host-contracts/node/service-credentials";
import { FactClock, RevitFleet, documentFreshnessVersion } from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Deferred, Effect, Layer, Scope, Exit } from "effect";
import { HttpRouter } from "effect/http";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer, request as nodeHttpRequest, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer } from "../src/compose.ts";
import {
  desktopPeDbPath,
  resolveDesktopHostConfig,
  toDesktopCapabilities,
} from "../src/desktop-config.ts";
import { assertFresh, HostDocumentMarks } from "../src/document-marks.ts";
import { mintContext } from "../src/page-identity.ts";
import { settle } from "./effect-test.ts";

const DOC: DocumentKey = documentKeySchema.parse("doc-sct-reuse");
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
interface Link {
  readonly uid: string;
  epoch: number;
  version: string;
  x: number;
  loaded: boolean;
}
/** What Revit holds for one opening: its edit order, link placements, swept members, schedule rows. */
interface Native {
  revision: number;
  links: Link[];
  members: number;
  rows: string[];
}
interface Opening {
  readonly session: string;
  openId: string;
  keyEpoch: number;
  key: DocumentKey;
  changeRevision: number;
  title?: string;
}

const evidence = (key: DocumentKey, n: Native) => {
  const host = { hostDocumentKey: key, linkUniqueId: null };
  const links = n.links.map((link) => ({
    placement: { hostDocumentKey: key, linkUniqueId: link.uid },
    documentKey: link.loaded ? `link:${link.uid}` : null,
    revision: link.loaded
      ? { kind: "observed", epoch: link.epoch, version: link.version, reason: null }
      : { kind: "unavailable", epoch: null, version: null, reason: "source-unread" },
    toHost: [...IDENTITY.slice(0, 12), link.x, 0, 0, 1],
    availability: link.loaded ? "loaded" : "unloaded",
  }));
  return {
    documentKey: key,
    revision: n.revision,
    observedAt: "2026-12-15T00:00:00Z",
    frame: "host-internal-ft",
    resolved: { acquisitionRequested: true, representation: "native-mesh" },
    sources: [
      {
        placement: host,
        documentKey: key,
        revision: { kind: "observed", epoch: n.revision, version: null, reason: null },
        toHost: IDENTITY,
        availability: "loaded",
      },
      ...links,
    ],
    acquisition: [],
    coverage: links
      .filter((link) => link.availability === "unloaded")
      .map((link) => ({
        placement: link.placement,
        subjectUniqueId: null,
        reason: "source-unread",
        count: 1,
      })),
  };
};

/** One deterministic answer per native state: a forced fresh read of an unchanged model equals it. */
const sweepAnswer = (key: DocumentKey, n: Native) => ({
  evidence: evidence(key, n),
  searched: { elements: n.members + n.links.filter((l) => l.loaded).length },
  segments: [
    {
      index: 0,
      verdict: n.members + n.links.filter((l) => l.loaded).length ? "HIT" : "UNKNOWN",
      witnesses: n.members,
      links: n.links.filter((l) => l.loaded).map((l) => `${l.uid}@${l.epoch}:${l.x}`),
    },
  ],
  ms: 1,
});

const schedulesAnswer = (
  n: Native,
  query: { kind: string; budget: { maxRowsPerEntry: number } },
) => {
  const max = query.budget.maxRowsPerEntry;
  const rows = n.rows.slice(0, max);
  return {
    documentTitle: "Hospital",
    queryKind: query.kind,
    requestedScheduleCount: 1,
    resolvedScheduleCount: 1,
    entries: [
      {
        scheduleId: 77,
        scheduleUniqueId: "sched-77",
        scheduleName: "Doors",
        categoryName: "Doors",
        isTemplate: false,
        isPlacedOnSheet: false,
        sheetPlacements: [],
        columns: [{ columnNumber: 0, headerText: "Mark", fieldName: "Mark" }],
        rows: rows.map((value, i) => ({
          rowNumber: i,
          kind: "Data",
          values: [value],
          subjectIds: [i + 1],
          bindings: [],
        })),
      },
    ],
    // Native row capping (ScheduleQueryCollector): a warning, never the schedule page.
    issues:
      n.rows.length > rows.length
        ? [
            {
              code: "ScheduleRowsTruncated",
              severity: "Warning",
              message: `Returned ${rows.length} of ${n.rows.length}`,
              typeName: "Doors",
            },
          ]
        : [],
    page: { totalCount: 1, returnedCount: 1, isTruncated: false },
  };
};

type Http = { readonly status: number; readonly text: string };
function http(url: string, headers: Record<string, string>, body: unknown): Promise<Http> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = nodeHttpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers,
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
    req.write(JSON.stringify(body));
    req.end();
  });
}

async function boot(
  sessions: readonly string[] = ["revit-a"],
  eventBuffer = 1,
  root = makeIsolatedTempDir(join(tmpdir(), "pe-sct-reuse-")),
) {
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const prevHome = process.env.PE_TOOLS_PRODUCT_HOME;
  process.env.PE_TOOLS_PRODUCT_HOME = join(root, "user-home");
  const config = {
    ...resolveDesktopHostConfig(),
    rootPath: stateDir,
    stateTree: () => stateTree(stateDir),
  };
  const dbPath = desktopPeDbPath(config);

  const natives = new Map<string, Native>(
    sessions.map((s) => [s, { revision: 10, links: [], members: 1, rows: ["D1", "D2", "D3"] }]),
  );
  const openings = new Map<string, Opening>(
    sessions.map((s) => [
      s,
      { session: s, openId: `open-${s}-1`, keyEpoch: 1, key: DOC, changeRevision: 1 },
    ]),
  );
  const streams = new Map<string, ServerResponse>();
  const seq = new Map<string, number>(sessions.map((s) => [s, 0]));
  const frame = (s: string, event: string, removedOpenIds?: string[]) => {
    const o = openings.get(s)!;
    const fence = { incarnationId: `inc-${s}`, openId: o.openId, keyEpoch: o.keyEpoch };
    return (
      "event: " +
      event +
      "\ndata: " +
      JSON.stringify({
        ...(removedOpenIds ? { removedOpenIds } : {}),
        incarnationId: `inc-${s}`,
        seq: seq.get(s)!,
        documents: [
          {
            openId: o.openId,
            key: o.key,
            fence,
            title: o.title ?? "Hospital.rvt",
            path: "/m/Hospital.rvt",
            isActive: true,
            isFamilyDocument: false,
            changeRevision: o.changeRevision,
          },
        ],
      }) +
      "\n\n"
    );
  };
  const dispatched: string[] = [];
  const failing = new Set<string>();
  const gates = new Map<string, Deferred.Deferred<void>>();
  /** Held after Revit computed its answer: the model may change before the host receives it. */
  const afterGates = new Map<string, Deferred.Deferred<void>>();
  const endpoints = await Promise.all(
    sessions.map(async (sessionId, i) => {
      const server = createServer(async (req, res) => {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          streams.set(sessionId, res);
          res.write(frame(sessionId, "snapshot"));
          return;
        }
        let payload = "";
        for await (const chunk of req) payload += chunk;
        const body = JSON.parse(payload);
        const key = String(body.key);
        dispatched.push(key);
        const gate = gates.get(key);
        if (gate) {
          gates.delete(key);
          await settle(Deferred.await(gate));
        }
        const n = natives.get(sessionId)!;
        const o = openings.get(sessionId)!;
        const result =
          key === "revit.detail.space-status"
            ? {
                evidence: evidence(o.key, n),
                built: false,
                pendingIds: 0,
                categories: [],
                levels: [],
                bounds: null,
                ms: 0,
              }
            : key === "revit.detail.space-sweep"
              ? sweepAnswer(o.key, n)
              : key === "revit.detail.schedules"
                ? schedulesAnswer(n, body.body.query)
                : {};
        const after = afterGates.get(key);
        if (after) {
          afterGates.delete(key);
          await settle(Deferred.await(after));
        }
        res.end(
          JSON.stringify({
            requestId: body.requestId,
            key,
            ...(failing.has(key)
              ? { verdict: "failed", code: "probe", detail: "probe failure" }
              : { verdict: "ok", result, ranOn: body.target }),
          }),
        );
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      return {
        server,
        session: {
          sessionId,
          processId: 4000 + i,
          processStartUtcUnixMs: 1700000000000,
          processStartUtc: new Date(1700000000000).toISOString(),
          instanceId: "inst-" + sessionId,
          year: 2026,
          sdkSessionId: "sdk-" + sessionId,
          token: "loopback-test",
          port: address && typeof address !== "string" ? address.port : 0,
        },
      };
    }),
  );
  const scope = Scope.makeUnsafe();
  const server = createServer();
  let port = 0;
  const handle = Deferred.makeUnsafe<ServiceHostHandle>();
  const coreLayer = desktopHostLayer(config, {
    readRuntime: {},
    ...(eventBuffer ? { core: { fleet: { eventBuffer } } } : {}),
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      revitTransport: {
        discover: Effect.succeed({
          sessions: endpoints.map((e) => e.session),
          complete: true,
          unreadable: new Set<string>(),
        }),
      },
      principalVerifier: { port: () => port },
    },
  });
  const { routes, services } = makePeAppLayer(
    {
      config,
      coreLayer,
      readRuntime: {},
      capabilities: { ...toDesktopCapabilities(config), revit: true },
      lifecycle: { handle },
      webRoot: null,
    },
    () => port,
  );
  const context = await settle(
    Layer.build(
      services.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerHttpServices, coreLayer)),
      ),
    ).pipe(Scope.provide(scope)),
  );
  const serviceLayer = Layer.succeedContext(context);
  const httpEffect = await settle(
    HttpRouter.toHttpEffect(routes.pipe(Layer.provide(serviceLayer))).pipe(Scope.provide(scope)),
  );
  server.on(
    "request",
    await settle(
      NodeHttpServer.makeHandler(httpEffect, { scope }).pipe(Effect.provide(serviceLayer)),
    ),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  port = address && typeof address !== "string" ? address.port : 0;
  Deferred.doneUnsafe(
    handle,
    Effect.succeed({ release: async () => {} } as unknown as ServiceHostHandle),
  );

  const fleet = Context.get(context, RevitFleet);
  const until = async (ok: () => Promise<boolean>) => {
    const deadline = Date.now() + 5_000;
    while (!(await ok())) {
      if (Date.now() > deadline) throw Error("condition never held");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const roster = () => settle(fleet.roster);
  await until(async () => (await roster()).documents.length === sessions.length);

  const humanHeaders = {
    "content-type": "application/json",
    [HOST_RUNTIME_SERVICE_HEADER]: config.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(mintContext({ kind: "human", via: "local" })),
  };
  const docHeaders = (s?: string, key: DocumentKey = DOC) => ({
    ...humanHeaders,
    [HOST_RPC_DOCUMENT_KEY_HEADER]: key,
    ...(s ? { [HOST_RPC_BRIDGE_SESSION_HEADER]: s } : {}),
  });
  const json = (res: Http) => {
    expect(res.status, res.text).toBe(200);
    return JSON.parse(res.text) as any;
  };
  const sweepRequest = {
    region: { box: [0, 0, 0, 10, 10, 10] },
    polyline: [
      [1, 1, 1],
      [5, 1, 1],
    ],
    widthFt: 1,
    heightFt: 1,
    clearanceFt: 0,
  };
  const s0 = sessions[0]!;

  return {
    failing,
    stateDir,
    root,
    emit: (event: string, advance = 1, s = s0, removed?: string[]) => {
      seq.set(s, seq.get(s)! + advance);
      streams.get(s)!.write(frame(s, event, removed));
    },
    drop: (s = s0) => streams.get(s)!.end(),
    natives,
    openings,
    dispatched,
    gates,
    afterGates,
    post: (path: string, headers: Record<string, string>, body: unknown) =>
      http(`http://127.0.0.1:${port}${path}`, { ...humanHeaders, ...headers }, body),
    count: (key: string) => dispatched.filter((k) => k === key).length,
    context,
    roster,
    until,
    sweep: (s?: string, key: DocumentKey = DOC) =>
      http(`http://127.0.0.1:${port}/call`, docHeaders(s, key), {
        key: "revit.detail.space-sweep",
        request: sweepRequest,
      }),
    sweepDo: (s = s0) =>
      http(`http://127.0.0.1:${port}/pe/do`, humanHeaders, {
        key: "op:revit.detail.space-sweep",
        target: { kind: "document", key: DOC, session: s },
        input: sweepRequest,
      }),
    schedule: (
      input: Record<string, unknown>,
      s?: string,
      extra: Record<string, string> = {},
      key = "schedule.grid.snapshot",
    ) =>
      http(
        `http://127.0.0.1:${port}/schedules/readings`,
        { ...docHeaders(s), ...extra },
        { key, input },
      ),
    scheduleDo: (input: Record<string, unknown>, s = s0) =>
      http(`http://127.0.0.1:${port}/pe/do`, humanHeaders, {
        key: "op:schedule.grid.snapshot",
        target: { kind: "document", key: DOC, session: s },
        input,
      }),
    family: (input: Record<string, unknown>, extra: Record<string, string> = {}) =>
      http(
        `http://127.0.0.1:${port}/family/readings`,
        { ...docHeaders(), ...extra },
        {
          key: "parameter-links.read",
          input,
          scope: { route: "parameter-links", target: DOC },
        },
      ),
    sweepRequest,
    json,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await settle(Scope.close(scope, Exit.void));
      for (const ep of endpoints) {
        ep.server.closeAllConnections();
        await new Promise<void>((r) => ep.server.close(() => r()));
      }
      if (prevHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = prevHome;
      closeSharedPeDb(dbPath);
    },
  };
}

const pinned = { scheduleId: 77, maxRows: 10 };
const SCHEDULES = "revit.detail.schedules";
describe("Desktop Revit change intake over HTTP", () => {
  test("P1 same-revision DocumentChanged moves read and apply marks even under overflow", async () => {
    const h = await boot();
    try {
      const clock = Context.get(h.context, FactClock);
      const marks = Context.get(h.context, HostDocumentMarks);
      const first = h.json(await h.schedule(pinned));
      expect(first.snapshot.rows).toHaveLength(3);
      const since = await settle(clock.last);
      h.natives.get("revit-a")!.rows = ["D1"];
      for (let i = 0; i < 10; i++) h.emit("DocumentChanged");
      h.openings.get("revit-a")!.title = "drained";
      h.emit("ViewActivated");
      await h.until(async () => (await h.roster()).documents[0]?.title === "drained");
      const second = h.json(await h.schedule(pinned));
      expect(second.snapshot.rows).toHaveLength(1);
      expect(h.count(SCHEDULES)).toBe(2);
      expect.soft(await settle(clock.moved(since, [feedDep.document(DOC)]))).toBe(true);
      expect(() => assertFresh(marks, DOC, first.capturedAt)).toThrow(/no longer verified/);
    } finally {
      await h.close();
    }
  });
  test("named snapshot across a cursor gap invalidates a preserved opening", async () => {
    const h = await boot();
    try {
      const clock = Context.get(h.context, FactClock);
      const before = await settle(clock.last);
      h.openings.get("revit-a")!.title = "snapshot";
      h.emit("snapshot", 140);
      await h.until(async () => (await h.roster()).documents[0]?.title === "snapshot");
      expect(await settle(clock.moved(before, [feedDep.document(DOC)]))).toBe(true);
    } finally {
      await h.close();
    }
  });
  test("loss moves both clocks synchronously, including ties and same-sequence resubscription", async () => {
    const h = await boot();
    try {
      const clock = Context.get(h.context, FactClock);
      const marks = Context.get(h.context, HostDocumentMarks);
      const first = h.json(await h.schedule(pinned));
      const since = await settle(clock.last);
      h.drop();
      await h.until(async () => !(await h.roster()).complete);
      expect(await settle(clock.moved(since, [feedDep.document(DOC)]))).toBe(true);
      expect(() => assertFresh(marks, DOC, first.capturedAt)).toThrow();
      expect(() =>
        assertFresh(marks, DOC, new Date(marks.changedAt(DOC)!).toISOString()),
      ).toThrow();
      await h.until(async () => (await h.roster()).complete);
      h.json(await h.schedule(pinned));
      expect(h.count(SCHEDULES)).toBe(2);
    } finally {
      await h.close();
    }
  });
  test("a cold host retains saved readings with repeating evidence but must render again", async () => {
    const first = await boot();
    const witness = async (h: typeof first) => {
      const roster = await h.roster();
      const doc = roster.documents[0]!;
      return { session: roster.sessions[0], act: doc.act, version: documentFreshnessVersion(doc) };
    };
    let id: string;
    let before;
    try {
      before = await witness(first);
      id = first.json(await first.schedule(pinned)).id;
    } finally {
      await first.close();
    }
    const next = await boot(["revit-a"], 1, first.root);
    try {
      expect(await witness(next)).toEqual(before);
      expect(next.json(await next.schedule({ id }, undefined, {}, "schedule.grid.saved")).id).toBe(
        id,
      );
      next.natives.get("revit-a")!.rows = ["after restart"];
      expect(next.json(await next.schedule(pinned)).snapshot.rows[0].values).toEqual([
        "after restart",
      ]);
      expect(next.count(SCHEDULES)).toBe(1);
    } finally {
      await next.close();
    }
  });
});
