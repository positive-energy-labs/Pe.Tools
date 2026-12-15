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
import {
  BlobStore,
  CacheDb,
  hostCoreLayer,
  sha256Hex,
  FactClock,
  RevitFleet,
  documentFreshnessVersion,
} from "@pe/host-core";
import { ReadReuse } from "@pe/host-core/reads";
import {
  HOST_RPC_DOCUMENT_FENCE_HEADER,
  resolveSessionInRoster,
} from "../src/session-inventory.ts";
import { DatabaseSync } from "node:sqlite";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Deferred, Effect, Layer, Scope, Exit } from "effect";
import { HttpRouter } from "effect/http";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer, request as nodeHttpRequest, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { makePeAppLayer } from "../src/app.ts";
import { desktopHostLayer, localPortsLayer, type DesktopHostOptions } from "../src/compose.ts";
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
  oneShot?: boolean;
  unwired?: boolean;
  padding?: number;
  unknownSources?: boolean;
  partial?: boolean;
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
    revision: n.unwired || n.oneShot ? ++n.revision : n.revision,
    observedAt: "2026-12-15T00:00:00Z",
    frame: "host-internal-ft",
    resolved: { acquisitionRequested: true, representation: "native-mesh" },
    sources: n.unknownSources
      ? []
      : [
          {
            placement: host,
            documentKey: key,
            revision: {
              kind: "observed",
              epoch: n.unwired ? ++n.revision : n.revision,
              version: null,
              reason: null,
            },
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
  evidence: {
    ...evidence(key, n),
    ...(n.partial ? { coverage: [{ reason: "partial-geometry" }] } : {}),
  },
  ...(n.padding ? { detail: "x".repeat(n.padding) } : {}),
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
  holdStorage = false,
  pendingSession?: string,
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
  let visible = sessions.filter((s) => s !== pendingSession);
  let withholding = pendingSession;
  const streams = new Map<string, ServerResponse>();
  const seq = new Map<string, number>(sessions.map((s) => [s, 0]));
  const frame = (s: string, event: string, removedOpenIds?: string[], empty = false) => {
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
        documents: empty
          ? []
          : [
              {
                openId: o.openId,
                key: o.key,
                fence,
                title: o.title ?? "Hospital.rvt",
                path: "/m/Hospital.rvt",
                isActive: true,
                isFamilyDocument: false,
                // Isolate read dispatches from the desktop's background project.home.get.
                ...(pendingSession ? { projectHome: null } : {}),
                changeRevision: o.changeRevision,
              },
            ],
      }) +
      "\n\n"
    );
  };
  const dispatched: string[] = [];
  const failing = new Set<string>();
  const cancelled = new Set<string>();
  const refused = new Map<string, string>();
  const connections: Array<{ url: URL; silent: boolean }> = [];
  const storage = { waiting: false, hold: false, release: Deferred.makeUnsafe<void>() };
  const wires: Array<{ key: string; body: string }> = [];
  const gates = new Map<string, Deferred.Deferred<void>>();
  /** Held after Revit computed its answer: the model may change before the host receives it. */
  const afterGates = new Map<string, Deferred.Deferred<void>>();
  const endpoints = await Promise.all(
    sessions.map(async (sessionId, i) => {
      const server = createServer(async (req, res) => {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          streams.set(sessionId, res);
          const url = new URL(req.url!, "http://localhost");
          const silent =
            url.searchParams.get("incarnation") === "inc-" + sessionId &&
            url.searchParams.get("afterSeq") === String(seq.get(sessionId));
          connections.push({ url, silent });
          if (silent || withholding === sessionId) res.flushHeaders();
          else res.write(frame(sessionId, "snapshot"));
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
        const wire = JSON.stringify({
          requestId: body.requestId,
          key,
          ...(refused.has(key)
            ? {
                verdict: "refused",
                code: refused.get(key),
                durable: false,
                detail:
                  refused.get(key) === "op.unknown-key"
                    ? "no operation '" + key + "' is bound in this session"
                    : "session expectation mismatch",
              }
            : cancelled.has(key)
              ? { verdict: "cancelled" }
              : failing.has(key)
                ? { verdict: "failed", code: "probe", detail: "probe failure" }
                : { verdict: "ok", result, ranOn: body.target }),
        });
        wires.push({ key, body: wire });
        res.end(wire);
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
  const options: DesktopHostOptions = {
    readRuntime: {},
    ...(eventBuffer ? { core: { fleet: { eventBuffer } } } : {}),
    ports: {
      authorityDb: { path: dbPath },
      cacheDb: { path: join(stateDir, "cache.db") },
      blobs: { rootDir: join(stateDir, "blobs") },
      revitTransport: {
        ...(pendingSession ? { pollInterval: "25 millis" } : {}),
        discover: Effect.sync(() => ({
          sessions: endpoints.map((e) => e.session).filter((e) => visible.includes(e.sessionId)),
          complete: true,
          unreadable: new Set<string>(),
        })),
      },
      principalVerifier: { port: () => port },
    },
  };
  // Pause just before the real cache.db transaction. Both the HTTP route and disk ports stay live.
  const coreLayer = holdStorage
    ? hostCoreLayer(options.core).pipe(
        Layer.updateService(CacheDb, (db) =>
          CacheDb.of({
            read: db.read,
            tx: (label, f) =>
              Effect.suspend(() => {
                if (label !== "heavy-cache.put" || !storage.hold) return db.tx(label, f);
                storage.hold = false;
                storage.waiting = true;
                return Effect.andThen(Deferred.await(storage.release), db.tx(label, f));
              }),
          }),
        ),
        Layer.provideMerge(localPortsLayer(config, options.ports)),
      )
    : desktopHostLayer(config, options);
  const { routes, services } = makePeAppLayer(
    {
      config,
      coreLayer,
      readRuntime: options.readRuntime,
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
  await until(async () => (await roster()).documents.length === visible.length);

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
    discoverPending: async () => {
      visible = [...sessions];
      await until(
        async () =>
          streams.has(pendingSession!) && (await roster()).sessions.length === sessions.length,
      );
    },
    releaseSnapshot: (empty: boolean) => {
      withholding = undefined;
      streams.get(pendingSession!)!.write(frame(pendingSession!, "snapshot", undefined, empty));
    },
    failing,
    refused,
    storage,
    connections,
    cancelled,
    wires,
    usage: Context.get(context, ReadReuse).usage,
    reopen: async (change: Partial<Opening>) => {
      const row = openings.get(s0)!;
      const old = row.openId;
      Object.assign(row, change);
      seq.set(s0, seq.get(s0)! + 1);
      streams.get(s0)!.write(frame(s0, "DocumentOpened", old !== row.openId ? [old] : undefined));
      await until(async () =>
        (await roster()).documents.some(
          (d) =>
            d.sessionId === s0 &&
            d.act.key === row.key &&
            d.act.fence.openId === row.openId &&
            d.act.fence.keyEpoch === row.keyEpoch,
        ),
      );
    },
    stateDir,
    root,
    emit: (event: string, advance = 1, s = s0, removed?: string[]) => {
      seq.set(s, seq.get(s)! + advance);
      streams.get(s)!.write(frame(s, event, removed));
    },
    drop: (s = s0, gap = 0) => {
      seq.set(s, seq.get(s)! + gap);
      streams.get(s)!.end();
    },
    natives,
    openings,
    closeDocument: async (s: string) => {
      const old = openings.get(s)!.openId;
      seq.set(s, seq.get(s)! + 1);
      streams.get(s)!.write(frame(s, "DocumentClosed", [old], true));
      await until(async () => !(await roster()).documents.some((d) => d.sessionId === s));
    },
    dispatched,
    gates,
    afterGates,
    dbPath,
    docHeaders,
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
test("SCT-48 bridge summary distinguishes discovery, ambiguity and closure and recovers", async () => {
  const h = await boot(["revit-a", "revit-b"], 1, undefined, false, "revit-b");
  try {
    const summary = (session?: string) =>
      h.post("/call", h.docHeaders(session), { key: "bridge.sessions.summary", request: {} });
    const refusal = async (code: string) => {
      const res = await summary();
      expect.soft(res.status, res.text).toBe(409);
      const failure = await settle(
        Effect.flip(resolveSessionInRoster(await h.roster(), { documentKey: DOC })),
      );
      expect.soft(failure.problem).toBe(code);
      expect.soft(JSON.parse(res.text).error.code, res.text).toBe(code);
    };
    const recovered = async (session?: string) =>
      expect(h.json(await summary(session)).activeDocument.key).toBe(DOC);
    await h.discoverPending();
    await refusal("document-inventory-incomplete");
    await recovered("revit-a");
    h.releaseSnapshot(false);
    await h.until(
      async () => (await h.roster()).complete && (await h.roster()).documents.length === 2,
    );
    await refusal("target.ambiguous");
    await h.closeDocument("revit-b");
    await recovered();
    await h.closeDocument("revit-a");
    await refusal("target.closed");
    await h.reopen({ openId: "reopened" });
    await recovered();
  } finally {
    await h.close();
  }
}, 15000);

test("SCT-07 desktop history distinguishes an initial roster from a native opening", async () => {
  const h = await boot();
  try {
    const timeline = async () =>
      h.json(
        await h.post("/pe/reads/value", {}, { read: "shell.timeline", args: { document: DOC } }),
      ).value.events;
    const db = new DatabaseSync(h.dbPath, { readOnly: true });
    try {
      await expect
        .poll(
          () =>
            db
              .prepare("SELECT count(*) AS n FROM host_fact WHERE kind = 'document-lifecycle'")
              .get()?.n,
        )
        .toBe(1);
    } finally {
      db.close();
    }
    await expect.poll(timeline).toMatchObject([{ kind: "inventory-arrived" }]);
    await h.reopen({ openId: "second-opening" });
    await expect
      .poll(timeline)
      .toMatchObject([
        { kind: "inventory-arrived" },
        { kind: "inventory-arrived" },
        { kind: "inventory-departed" },
      ]);
  } finally {
    await h.close();
  }
});
const SWEEP = "revit.detail.space-sweep";
const STATUS = "revit.detail.space-status";
const SCHEDULES = "revit.detail.schedules";
const link = () => ({ uid: "link-1", x: 0, epoch: 500, version: "v1", loaded: true });
type Harness = Awaited<ReturnType<typeof boot>>;
const viaDo = (h: Harness, res: Http) => {
  const receipt = h.json(res);
  expect(receipt.kind, res.text).toBe("executed");
  return receipt.result.data;
};
async function change(h: Harness) {
  const row = h.openings.get("revit-a")!;
  row.changeRevision++;
  h.emit("DocumentChanged");
  await h.until(async () => (await h.roster()).documents[0]?.changeRevision === row.changeRevision);
}

describe("Desktop Revit change intake over HTTP", () => {
  test("P1 same-revision DocumentChanged moves read and apply marks even under overflow", async () => {
    const h = await boot();
    try {
      const clock = Context.get(h.context, FactClock);
      const marks = Context.get(h.context, HostDocumentMarks);
      const first = h.json(await h.schedule(pinned));
      expect(first.snapshot.rows).toHaveLength(3);
      const since = await settle(clock.last);
      const countFacts = () => {
        const db = new DatabaseSync(h.dbPath, { readOnly: true });
        try {
          return Number(
            db
              .prepare(
                "select count(*) as n from host_fact where kind='reading' and json_extract(payload_json,'$.dep')=?",
              )
              .get(feedDep.document(DOC))?.n,
          );
        } finally {
          db.close();
        }
      };
      const before = countFacts();
      h.natives.get("revit-a")!.rows = ["D1"];
      for (let i = 0; i < 10; i++) h.emit("DocumentChanged");
      h.openings.get("revit-a")!.title = "drained";
      h.emit("ViewActivated");
      await h.until(async () => (await h.roster()).documents[0]?.title === "drained");
      const second = h.json(await h.schedule(pinned));
      expect(second.snapshot.rows).toHaveLength(1);
      expect(h.count(SCHEDULES)).toBe(2);
      expect.soft(await settle(clock.moved(since, [feedDep.document(DOC)]))).toBe(true);
      expect(countFacts() - before).toBe(10);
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
      await h.until(async () => h.connections.length === 2);
      h.emit("snapshot", 0);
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
describe("SCT-04 exact target and history isolation on direct readings", () => {
  test("a key two sessions hold refuses without a session, and reads the named one with it", async () => {
    const h = await boot(["revit-a", "revit-b"]);
    try {
      h.natives.get("revit-b")!.rows = ["B1"];
      const ambiguous = await h.schedule({ scheduleId: 77, maxRows: 10 });
      expect(ambiguous.status, ambiguous.text).toBe(409);
      expect(ambiguous.text).toContain("ambiguous");
      expect((await h.sweep()).status).toBe(409);
      const b = h.json(await h.schedule({ scheduleId: 77, maxRows: 10 }, "revit-b"));
      expect(b.target.session).toBe("revit-b");
      expect(b.snapshot.rows.map((r: { values: string[] }) => r.values[0])).toEqual(["B1"]);
      // Same key and question on the other session is its own basis, never the cached one.
      const a = h.json(await h.schedule({ scheduleId: 77, maxRows: 10 }, "revit-a"));
      expect(a.snapshot.rows).toHaveLength(3);
      expect(h.count(SCHEDULES)).toBe(2);
    } finally {
      await h.close();
    }
  });

  test("a fence names one opening: an old one refuses, and a fence alone never picks between sessions", async () => {
    const h = await boot(["revit-a", "revit-b"]);
    try {
      const old = (await h.roster()).documents.find((d) => d.sessionId === "revit-a")!.act.fence;
      await h.reopen({ openId: "open-revit-a-2" });
      const fenced = { [HOST_RPC_DOCUMENT_FENCE_HEADER]: encodeURIComponent(JSON.stringify(old)) };
      const stale = await h.schedule({ scheduleId: 77, maxRows: 10 }, "revit-a", fenced);
      expect(stale.status, stale.text).toBe(409);
      expect(stale.text).toContain("stale-fence");
      const b = (await h.roster()).documents.find((d) => d.sessionId === "revit-b")!.act;
      const fenceOnly = await h.post(
        "/pe/do",
        {},
        {
          key: "op:schedule.grid.snapshot",
          target: { kind: "document", key: DOC, fence: b.fence },
          input: { scheduleId: 77, maxRows: 10 },
        },
      );
      expect(fenceOnly.text).toContain("ambiguous");
      expect(h.count(SCHEDULES)).toBe(0);
    } finally {
      await h.close();
    }
  });

  test("a saved reading still answers at a history point after the document was saved as another", async () => {
    const h = await boot();
    try {
      const saved = h.json(await h.schedule({ scheduleId: 77, maxRows: 10 }));
      await h.reopen({ key: documentKeySchema.parse("doc-sct-reuse-saved-as"), keyEpoch: 2 });
      const atPoint = { "x-pe-history-point": "point-1" };
      const byId = h.json(
        await h.schedule({ id: saved.id }, undefined, atPoint, "schedule.grid.saved"),
      );
      expect(byId).toEqual(saved);
    } finally {
      await h.close();
    }
  });

  test("a history point keeps direct schedule and family readings read-only, saved readings still answer", async () => {
    const h = await boot();
    try {
      const saved = h.json(await h.schedule({ scheduleId: 77, maxRows: 10 }));
      const atPoint = { "x-pe-history-point": "point-1" };
      const live = await h.schedule({ scheduleId: 77, maxRows: 10 }, undefined, atPoint);
      expect(live.status, live.text).toBe(409);
      expect(live.text).toContain("history.read-only");
      const family = await h.family({ evaluate: false }, atPoint);
      expect(family.status, family.text).toBe(409);
      expect(family.text).toContain("history.read-only");
      const byId = h.json(
        await h.schedule({ id: saved.id }, undefined, atPoint, "schedule.grid.saved"),
      );
      expect(byId.id).toBe(saved.id);
      expect(h.count(SCHEDULES)).toBe(1);
    } finally {
      await h.close();
    }
  });
});

describe("SCT-05 row truncation apart from page truncation", () => {
  test("at the row limit nothing is truncated; above it rows are, and the page never is", async () => {
    const h = await boot();
    try {
      const at = h.json(await h.schedule({ scheduleId: 77, maxRows: 3 }));
      expect(at.snapshot.rows).toHaveLength(3);
      expect(at.snapshot.truncated).toBe(false);
      expect(at.snapshot.pageTruncated).toBe(false);
      const above = h.json(await h.schedule({ scheduleId: 77, maxRows: 2 }));
      expect(above.snapshot.rows).toHaveLength(2);
      expect(above.snapshot.truncated).toBe(true);
      expect(above.snapshot.pageTruncated).toBe(false);
    } finally {
      await h.close();
    }
  });
});

describe("Shared native currency check", () => {
  test("SCT-37 both doors hit only after live validation, and see a native edit before any notification", async () => {
    const h = await boot();
    try {
      const n = h.natives.get("revit-a")!;
      const grid = h.json(await h.schedule(pinned));
      const sweep = h.json(await h.sweep());
      expect(grid.target).toMatchObject({
        session: "revit-a",
        key: DOC,
        fence: { openId: "open-revit-a-1" },
      });
      expect(grid.version).toBe("doc:inc-revit-a:open-revit-a-1:1:1");
      expect(viaDo(h, await h.scheduleDo(pinned))).toEqual(grid);
      expect(viaDo(h, await h.sweepDo())).toEqual(sweep);
      expect(h.count(SCHEDULES)).toBe(1);
      expect(h.count(SWEEP)).toBe(1);
      expect(h.count(STATUS)).toBe(6);
      const before = await h.roster();
      n.rows = ["changed"];
      n.members = 5;
      n.revision++;
      const updated = h.json(await h.schedule(pinned));
      const changed = h.json(await h.sweep());
      expect(updated.snapshot.rows[0].values).toEqual(["changed"]);
      expect(changed.segments[0].witnesses).toBe(5);
      expect(await h.roster()).toEqual(before);
      expect(h.count(SCHEDULES)).toBe(2);
      expect(h.count(SWEEP)).toBe(2);
      await change(h);
      const forced = h.json(await h.schedule(pinned));
      expect({ ...forced.snapshot, takenAt: null }).toEqual({ ...updated.snapshot, takenAt: null });
      expect(h.json(await h.sweep())).toEqual(changed);
      expect(h.count(SCHEDULES)).toBe(3);
      expect(h.count(SWEEP)).toBe(3);
      for (const wire of h.wires) {
        const persisted = await settle(Context.get(h.context, BlobStore).get(sha256Hex(wire.body)));
        expect(persisted._tag, wire.key).toBe(wire.key === STATUS ? "None" : "Some");
      }
    } finally {
      await h.close();
    }
  });
  test("P2 missing status, one-shot native samples, and incomplete coverage never retry the fresh answer", async () => {
    const h = await boot();
    try {
      const n = h.natives.get("revit-a")!;
      h.failing.add(STATUS);
      for (const mode of ["failed", "unwired", "one-shot", "unknown"]) {
        n.oneShot = mode === "one-shot";
        n.unwired = mode === "unwired";
        n.unknownSources = mode === "unknown";
        if (mode !== "failed") h.failing.clear();
        for (let i = 0; i < 2; i++) {
          const before = h.count(SWEEP);
          h.json(await h.sweep());
          h.json(await h.schedule(pinned));
          expect(h.count(SWEEP)).toBe(before + 1);
          expect(h.count(SCHEDULES)).toBe(before + 1);
          expect(h.usage().entries).toBe(0);
        }
      }
      n.unknownSources = false;
      n.partial = true;
      h.json(await h.sweep());
      expect(h.usage().entries).toBe(0);
      h.cancelled.add(STATUS);
      expect((await h.sweep()).status).toBe(499);
      h.cancelled.clear();
      h.cancelled.add(SCHEDULES);
      expect((await h.schedule(pinned)).status).toBe(499);
    } finally {
      await h.close();
    }
  });
  test("P4 full, capped, full hit restores latest with no duplicate history ID", async () => {
    const h = await boot();
    try {
      const full = h.json(await h.schedule(pinned));
      const capped = h.json(await h.schedule({ ...pinned, maxRows: 2 }));
      expect(h.json(await h.schedule(pinned))).toEqual(full);
      const work = { workspaceId: full.workspaceId };
      expect(h.json(await h.schedule(work, undefined, {}, "schedule.grid.work"))).toEqual(full);
      const history = h.json(await h.schedule(work, undefined, {}, "schedule.grid.history"));
      expect(history.map((r: { id: string }) => r.id)).toEqual([full.id, capped.id]);
      expect(h.count(SCHEDULES)).toBe(2);
    } finally {
      await h.close();
    }
  });
  test("P5 session B disconnect cannot evict session A at the same document key", async () => {
    const h = await boot(["revit-a", "revit-b"]);
    try {
      const read = () => h.schedule(pinned, "revit-a");
      const first = h.json(await read());
      h.drop("revit-b");
      await h.until(async () => !(await h.roster()).complete);
      await h.until(async () => h.connections.length === 3);
      expect(h.connections[2]!.url.searchParams.has("afterSeq")).toBe(false);
      await h.until(async () => (await h.roster()).complete);
      expect(h.json(await read())).toEqual(first);
      expect(h.count(SCHEDULES)).toBe(1);
    } finally {
      await h.close();
    }
  });
});

describe("Disposable pressure, retained evidence and in-flight changes", () => {
  test("P3 repeated edits and question pressure bound keys and payloads without touching saved readings or probe blobs", async () => {
    const h = await boot();
    try {
      const n = h.natives.get("revit-a")!;
      const ids: string[] = [];
      let workspaceId = "";
      for (let i = 0; i < 5; i++) {
        n.members++;
        n.revision++;
        const saved = h.json(await h.schedule(pinned));
        ids.push(saved.id);
        workspaceId = saved.workspaceId;
        h.json(await h.sweep());
        expect(h.usage().entries).toBe(2);
        await change(h);
      }
      for (let i = 0; i < 40; i++) {
        h.sweepRequest.widthFt = i + 1;
        h.json(await h.sweep());
        expect(h.usage().entries).toBeLessThanOrEqual(32);
        expect(h.usage().bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
      }
      expect(h.usage().entries).toBe(32);
      const count = h.count(SWEEP);
      h.sweepRequest.widthFt = 1;
      h.json(await h.sweep());
      expect(h.count(SWEEP)).toBe(count + 1);
      n.padding = 2200000;
      for (const width of [105, 106]) {
        h.sweepRequest.widthFt = width;
        h.json(await h.sweep());
      }
      expect(h.usage().entries).toBe(1);
      expect(h.usage().bytes).toBe(128 + Buffer.byteLength(JSON.stringify(sweepAnswer(DOC, n))));
      n.padding = 4200000;
      h.sweepRequest.widthFt = 107;
      const before = h.count(SWEEP);
      for (let i = 0; i < 2; i++) expect(h.json(await h.sweep()).detail).toHaveLength(n.padding);
      expect(h.count(SWEEP)).toBe(before + 2);
      expect(h.usage().entries).toBe(1);
      const history = h.json(
        await h.schedule({ workspaceId }, undefined, {}, "schedule.grid.history"),
      );
      expect(history.map((row: { id: string }) => row.id)).toEqual(ids.reverse());
      for (const id of ids)
        expect(h.json(await h.schedule({ id }, undefined, {}, "schedule.grid.saved")).id).toBe(id);
      const db = new DatabaseSync(join(h.stateDir, "cache.db"), { readOnly: true });
      try {
        expect(db.prepare("select kind,count(*) as n from reading group by kind").all()).toEqual([
          { kind: "hrc:schedule", n: 5 },
        ]);
        expect(db.prepare("select kind,count(*) as n from blob group by kind").all()).toEqual([
          { kind: "hrc:schedule", n: 5 },
        ]);
      } finally {
        db.close();
      }
      // Explicit public status remains an ordinary, evidenced native read.
      h.json(await h.post("/call", h.docHeaders(), { key: STATUS, request: {} }));
      const last = h.wires.at(-1)!;
      expect(last.key).toBe(STATUS);
      expect((await settle(Context.get(h.context, BlobStore).get(sha256Hex(last.body))))._tag).toBe(
        "Some",
      );
    } finally {
      await h.close();
    }
  }, 60000);
  test("a new placement, a still-loaded edit, movement and reload invalidate Sweep while all linked grids and active views stay fresh", async () => {
    const h = await boot();
    try {
      const n = h.natives.get("revit-a")!;
      n.members = 0;
      expect(h.json(await h.sweep()).segments[0].verdict).toBe("UNKNOWN");
      n.links.push(link());
      for (const move of [{}, { epoch: 501 }, { x: 4 }, { version: "v2" }, { uid: "other" }]) {
        Object.assign(n.links[0]!, move);
        const before = h.count(SWEEP);
        const changed = h.json(await h.sweep());
        expect(changed.segments[0].verdict).toBe("HIT");
        expect(h.json(await h.sweep())).toEqual(changed);
        expect(h.count(SWEEP)).toBe(before + 1);
        h.json(await h.schedule(pinned));
        h.json(await h.schedule(pinned));
      }
      n.links[0]!.loaded = false;
      h.json(await h.schedule(pinned));
      h.json(await h.schedule(pinned));
      n.links = [];
      h.json(await h.schedule({}));
      h.json(await h.schedule({}));
      expect(h.count(SCHEDULES)).toBe(14);
      const named = { scheduleName: "Doors", maxRows: 10 };
      expect(h.json(await h.schedule(named))).toEqual(h.json(await h.schedule(named)));
      expect(h.count(SCHEDULES)).toBe(15);
    } finally {
      await h.close();
    }
  });
  test("host changes during a hit and fresh Sweep, and native changes during grid rendering, cannot publish the prior answer", async () => {
    const h = await boot();
    try {
      const n = h.natives.get("revit-a")!;
      const first = h.json(await h.schedule(pinned));
      const hold = async (key: string, start: () => Promise<Http>, edit: () => Promise<void>) => {
        const gate = Deferred.makeUnsafe<void>();
        h.afterGates.set(key, gate);
        const pending = start();
        try {
          await h.until(async () => !h.afterGates.has(key));
          await edit();
        } finally {
          await settle(Deferred.succeed(gate, undefined));
        }
        return h.json(await pending);
      };
      const fromHit = await hold(
        STATUS,
        () => h.schedule(pinned),
        async () => {
          n.rows = ["edited"];
          await change(h);
        },
      );
      expect(fromHit.snapshot.rows[0].values).toEqual(["edited"]);
      const swept = await hold(
        SWEEP,
        () => h.sweep(),
        async () => {
          n.members = 7;
          await change(h);
        },
      );
      expect(swept.segments[0].witnesses).toBe(7);
      expect(h.count(SWEEP)).toBe(2);
      const fresh = await hold(
        SCHEDULES,
        () => h.schedule(pinned),
        async () => {
          n.rows = ["after"];
          n.revision++;
        },
      );
      expect(fresh.snapshot.rows[0].values).toEqual(["after"]);
      const work = { workspaceId: first.workspaceId };
      expect(h.json(await h.schedule(work, undefined, {}, "schedule.grid.work"))).toEqual(fresh);
      const history = h.json(await h.schedule(work, undefined, {}, "schedule.grid.history"));
      expect(history.map((r: { id: string }) => r.id)).toEqual([fresh.id, fromHit.id, first.id]);
      expect(h.count(SCHEDULES)).toBe(4);
    } finally {
      await h.close();
    }
  });
  test("rekey, reopen and a target lost in flight never reuse or redirect the old question", async () => {
    const h = await boot();
    try {
      h.json(await h.sweep());
      await h.reopen({ keyEpoch: 2 });
      h.json(await h.sweep());
      await h.reopen({ openId: "new-open" });
      h.json(await h.sweep());
      expect(h.count(SWEEP)).toBe(3);
      const gate = Deferred.makeUnsafe<void>();
      h.afterGates.set(STATUS, gate);
      const pending = h.sweep();
      try {
        await h.until(async () => !h.afterGates.has(STATUS));
        await h.reopen({ key: documentKeySchema.parse("other-doc"), keyEpoch: 3 });
      } finally {
        await settle(Deferred.succeed(gate, undefined));
      }
      expect((await pending).status).toBe(409);
      expect(h.count(SWEEP)).toBe(3);
    } finally {
      await h.close();
    }
  });
});

describe("Bounded review", () => {
  test("R1 a link appearing between render and publication rejects the old rows before delayed SSE", async () => {
    for (const mode of ["loaded", "unloaded", "unknown"]) {
      const h = await boot();
      try {
        const n = h.natives.get("revit-a")!;
        const previous = h.json(await h.schedule(pinned));
        const work = { workspaceId: previous.workspaceId };
        n.revision++;
        n.rows = ["never publish"];
        const gate = Deferred.makeUnsafe<void>();
        h.afterGates.set(SCHEDULES, gate);
        const pending = h.schedule(pinned);
        try {
          await h.until(async () => !h.afterGates.has(SCHEDULES));
          if (mode === "unknown") n.unknownSources = true;
          else n.links.push({ ...link(), loaded: mode === "loaded" });
          if (mode !== "unloaded") n.revision++;
          n.rows = ["new link"];
        } finally {
          await settle(Deferred.succeed(gate, undefined));
        }
        const response = h.json(await pending);
        expect.soft(response.snapshot.rows[0].values).toEqual(["new link"]);
        expect.soft(h.count(SCHEDULES)).toBe(3);
        expect(h.usage().entries).toBe(0);
        const latest = h.json(await h.schedule(work, undefined, {}, "schedule.grid.work"));
        expect(latest).toEqual(response);
        expect.soft(latest.snapshot.rows[0].values).toEqual(["new link"]);
        const history = h.json(await h.schedule(work, undefined, {}, "schedule.grid.history"));
        expect(history.map((row: { id: string }) => row.id)).toEqual([response.id, previous.id]);
        for (const reading of [response, previous]) {
          const saved = h.json(
            await h.schedule({ id: reading.id }, undefined, {}, "schedule.grid.saved"),
          );
          expect(saved).toEqual(reading);
          expect.soft(saved.snapshot.rows[0].values).not.toEqual(["never publish"]);
        }
        await change(h);
        expect(h.json(await h.schedule(pinned)).snapshot.rows).toEqual(response.snapshot.rows);
      } finally {
        await h.close();
      }
    }
  });

  test("R2 only an unbound optional status operation degrades to fresh reads", async () => {
    const h = await boot();
    try {
      h.refused.set(STATUS, "op.stale-expectation");
      for (const response of [await h.sweep(), await h.schedule(pinned)]) {
        expect(response.status, response.text).toBe(409);
        expect(response.text).toContain("session expectation mismatch");
      }
      expect(h.count(SWEEP) + h.count(SCHEDULES)).toBe(0);
      h.refused.set(STATUS, "op.unknown-key");
      for (let i = 1; i <= 2; i++) {
        for (const response of [await h.sweep(), await h.schedule(pinned)])
          expect.soft(response.status, response.text).toBe(200);
        expect.soft(h.count(SWEEP)).toBe(i);
        expect.soft(h.count(SCHEDULES)).toBe(i);
        expect(h.usage().entries).toBe(0);
      }
      expect((await h.post("/call", h.docHeaders(), { key: STATUS, request: {} })).status).toBe(
        409,
      );
      h.refused.set(SCHEDULES, "op.unknown-key");
      expect((await h.schedule(pinned)).status).toBe(409);
    } finally {
      await h.close();
    }
  });

  test("R3 change at the SQLite write boundary leaves no unreferenced file or reading", async () => {
    const h = await boot(undefined, 1, undefined, true);
    try {
      const previous = h.json(await h.schedule(pinned));
      const work = { workspaceId: previous.workspaceId };
      const root = join(h.stateDir, "blobs");
      const files = () =>
        readdirSync(root, { recursive: true, withFileTypes: true })
          .filter((f) => f.isFile())
          .map((f) => {
            const path = join(f.parentPath, f.name);
            expect(sha256Hex(readFileSync(path))).toBe(basename(path));
            return f.name;
          })
          .sort();
      const rows = () => {
        const db = new DatabaseSync(join(h.stateDir, "cache.db"), { readOnly: true });
        try {
          return {
            blobs: db.prepare("select * from blob").all(),
            readings: db.prepare("select * from reading").all(),
          };
        } finally {
          db.close();
        }
      };
      const shared = await settle(
        Context.get(h.context, BlobStore).put(
          new TextEncoder().encode("shared authority bytes"),
          true,
        ),
      );
      const original = files(),
        before = rows();
      expect(original).toContain(shared.sha256);
      expect(before.readings).toHaveLength(1);
      expect(before.blobs).toHaveLength(1);
      const n = h.natives.get("revit-a")!;
      n.revision++;
      n.rows = ["must not be saved"];
      h.storage.hold = true;
      const pending = h.schedule(pinned);
      try {
        await h.until(async () => h.storage.waiting);
        n.revision++;
        n.rows = ["after"];
        await change(h);
      } finally {
        await settle(Deferred.succeed(h.storage.release, undefined));
      }
      const response = await pending;
      expect(response.status, response.text).toBe(409);
      expect(response.text).toContain("refresh-needed");
      expect(rows()).toEqual(before);
      expect(h.usage().entries).toBe(0);
      expect(h.json(await h.schedule(work, undefined, {}, "schedule.grid.work"))).toEqual(previous);
      expect(
        h.json(await h.schedule({ id: previous.id }, undefined, {}, "schedule.grid.saved")),
      ).toEqual(previous);
      const wire = h.wires.filter((w) => w.key === SCHEDULES).at(-1)!;
      expect(files()).toEqual([...original, sha256Hex(wire.body)].sort());
      // A second publication can encounter already-shared bytes on a validated hit.
      const retained = h.json(await h.schedule(pinned));
      const existing = files();
      const indexed = rows();
      Object.assign(h.storage, {
        hold: true,
        waiting: false,
        release: Deferred.makeUnsafe<void>(),
      });
      const hit = h.schedule(pinned);
      try {
        await h.until(async () => h.storage.waiting);
        await change(h);
      } finally {
        await settle(Deferred.succeed(h.storage.release, undefined));
      }
      expect((await hit).status).toBe(409);
      expect(files()).toEqual(existing);
      expect(rows()).toEqual(indexed);
      for (const reading of [previous, retained])
        expect(
          h.json(await h.schedule({ id: reading.id }, undefined, {}, "schedule.grid.saved")),
        ).toEqual(reading);
    } finally {
      await h.close();
    }
  });

  test("R4 current cursor silence, next event and out-of-retention recovery guard reads and apply", async () => {
    const h = await boot();
    try {
      const marks = Context.get(h.context, HostDocumentMarks);
      const first = h.json(await h.schedule(pinned));
      h.drop();
      await h.until(async () => h.connections.length === 2);
      expect(h.connections[1]!.silent).toBe(true);
      expect((await h.roster()).complete).toBe(false);
      expect(() => assertFresh(marks, DOC, first.capturedAt)).toThrow();
      const n = h.natives.get("revit-a")!;
      n.rows = ["silent edit"];
      const fresh = h.json(await h.schedule(pinned));
      expect(fresh.snapshot.rows[0].values).toEqual(["silent edit"]);
      expect(h.usage().entries).toBe(0);
      h.json(await h.schedule(pinned));
      expect(h.count(SCHEDULES)).toBe(3);
      expect(h.usage().entries).toBe(0);
      expect.soft(() => assertFresh(marks, DOC, fresh.capturedAt)).toThrow();
      h.emit("ViewActivated");
      await h.until(async () => (await h.roster()).complete);
      expect(() => assertFresh(marks, DOC, fresh.capturedAt)).toThrow();
      const recovered = h.json(await h.schedule(pinned));
      expect(() => assertFresh(marks, DOC, recovered.capturedAt)).not.toThrow();
      expect(h.json(await h.schedule(pinned))).toEqual(recovered);
      expect(h.count(SCHEDULES)).toBe(4);
      h.drop(undefined, 140);
      await h.until(async () => h.connections.length === 3 && (await h.roster()).complete);
      expect(h.connections[2]!.silent).toBe(false);
      expect(h.connections[2]!.url.searchParams.get("afterSeq")).toBe("1");
      expect(() => assertFresh(marks, DOC, recovered.capturedAt)).toThrow();
      h.json(await h.schedule(pinned));
      expect(h.count(SCHEDULES)).toBe(5);
    } finally {
      await h.close();
    }
  });
});

describe("SCT-04 first snapshot", () => {
  test("discovery after a silent sole-session reconnect requests a real inventory", async () => {
    const h = await boot(["revit-a", "revit-b"], 1, undefined, false, "revit-b");
    try {
      h.json(await h.schedule(pinned));
      h.drop();
      await h.until(async () => h.connections.length === 2);
      expect(h.connections[1]!.silent).toBe(true);
      expect((await h.roster()).complete).toBe(false);
      await h.discoverPending();
      const before = h.dispatched.length;
      expect((await h.schedule(pinned)).status).toBe(409);
      expect(h.dispatched.length).toBe(before);
      h.releaseSnapshot(true);
      await h.until(async () => (await h.roster()).complete);
      expect(
        h.connections.slice(2).filter((c) => !c.url.searchParams.has("afterSeq")),
      ).toHaveLength(2);
      expect(h.json(await h.schedule(pinned)).target.session).toBe("revit-a");
      expect(h.count(SCHEDULES)).toBe(2);
    } finally {
      await h.close();
    }
  }, 15000);

  for (const warm of [false, true])
    for (const duplicate of [false, true]) {
      test(
        (warm ? "warm" : "cold") +
          " A, B initially unknown then " +
          (duplicate ? "duplicate" : "empty"),
        async () => {
          const h = await boot(["revit-a", "revit-b"], 1, undefined, false, "revit-b");
          try {
            h.natives.get("revit-b")!.rows = ["B"];
            h.natives.get("revit-b")!.members = 99;
            const readA = async (session?: string) => {
              expect(h.json(await h.schedule(pinned, session)).snapshot.rows[0].values).toEqual([
                "D1",
              ]);
              expect(h.json(await h.sweep(session)).segments[0].witnesses).toBe(1);
            };
            const refuse = async (stage: string) => {
              const mark = h.dispatched.length;
              const grid = await h.schedule(pinned);
              const sweep = await h.sweep();
              const dispatches = h.dispatched.slice(mark);
              const complete = (await h.roster()).complete;
              console.info(
                "discovery.control " +
                  JSON.stringify({
                    warm,
                    duplicate,
                    stage,
                    complete,
                    grid: grid.status,
                    sweep: sweep.status,
                    dispatches,
                  }),
              );
              for (const response of [grid, sweep]) {
                expect.soft(response.status, response.text).toBe(409);
                if (stage === "duplicate") expect.soft(response.text).toContain("ambiguous");
                else expect.soft(response.text).toMatch(/revit-b.*Retry.*specify a session/);
              }
              expect.soft(dispatches).toEqual([]);
              expect.soft(complete).toBe(stage === "duplicate");
            };
            if (warm) await readA();
            await h.discoverPending();
            await refuse("withheld");
            await readA("revit-a");
            h.drop("revit-b");
            await h.until(async () => h.connections.length === 3);
            await refuse("reconnected without snapshot");
            if (warm && duplicate) {
              // A named delta cannot stand in for the missing full inventory.
              h.emit("ViewActivated", 1, "revit-b");
              await h.until(async () => h.connections.length === 4);
              await refuse("delta before snapshot");
            }
            await readA("revit-a");
            h.releaseSnapshot(!duplicate);
            await h.until(async () => {
              const roster = await h.roster();
              return roster.complete && roster.documents.length === (duplicate ? 2 : 1);
            });
            if (duplicate) await refuse("duplicate");
            else await readA();
            await readA("revit-a");
          } finally {
            await h.close();
          }
        },
        30000,
      );
    }
});

describe("SCT-42 key-only /act while B is unknown", () => {
  for (const duplicate of [false, true])
    test(
      "warm A, B withheld then " + (duplicate ? "duplicate" : "empty"),
      async () => {
        const h = await boot(["revit-a", "revit-b"], 1, undefined, false, "revit-b");
        try {
          h.natives.get("revit-b")!.rows = ["B"];
          h.natives.get("revit-b")!.members = 99;
          const act = (op: string, input: unknown, session?: string) =>
            h.post(
              "/pe/do",
              {},
              {
                key: "op:" + op,
                target: { kind: "document", key: DOC, ...(session ? { session } : {}) },
                input,
              },
            );
          const both = (session?: string) =>
            Promise.all([
              act(SWEEP, h.sweepRequest, session),
              act("schedule.grid.snapshot", pinned, session),
            ]);
          const readA = async (session?: string) => {
            const [sweep, grid] = await both(session);
            expect(viaDo(h, sweep).segments[0].witnesses).toBe(1);
            expect(viaDo(h, grid).snapshot.rows[0].values).toEqual(["D1"]);
          };
          // /act answers HTTP 200 with a refused receipt; the resolver's 409 becomes its code.
          const control = async (stage: string, expected: [string, RegExp] | null) => {
            const mark = h.dispatched.length;
            const [sweep, grid] = await both();
            const dispatches = h.dispatched.slice(mark);
            console.info(
              "act.control " +
                JSON.stringify({
                  duplicate,
                  stage,
                  complete: (await h.roster()).complete,
                  sweep: sweep.status,
                  grid: grid.status,
                  dispatches,
                  sweepText: sweep.text.slice(0, 240),
                }),
            );
            if (!expected) return readA();
            for (const response of [sweep, grid])
              expect.soft(h.json(response)).toMatchObject({
                kind: "refused",
                code: expected[0],
                reason: expect.stringMatching(expected[1]),
              });
            expect.soft(dispatches).toEqual([]);
          };
          // Sole session: key-only /act resolves A, unchanged.
          await control("sole", null);
          await h.discoverPending();
          await control("withheld", [
            "document-inventory-incomplete",
            /revit-b.*Retry.*specify a session/,
          ]);
          await readA("revit-a");
          h.releaseSnapshot(!duplicate);
          await h.until(async () => {
            const roster = await h.roster();
            return roster.complete && roster.documents.length === (duplicate ? 2 : 1);
          });
          await control("snapshot", duplicate ? ["target.ambiguous", /More than one open/] : null);
          await readA("revit-a");
        } finally {
          await h.close();
        }
      },
      30000,
    );
});
