import { readCredential, releaseCredential, reveal } from "@pe/host-contracts/credential-read";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { Effect, Layer } from "effect";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { detachedBridge, journalAt } from "./effect-test.ts";
import { mintContext, retireContext } from "../src/control.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { nativeReceiptsRoute } from "../src/native-receipts-route.ts";
import { serveRoutes } from "./real-server.ts";
import { receiptGoldenEnvelope } from "../../../packages/agent-contracts/tests/receipt-fixture.ts";
import { rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { PostHog } from "posthog-node";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { receiptBodySchema, type Receipt } from "@pe/agent-contracts";
import {
  projectReceipt,
  createReceiptExport,
  acceptNativeProducer,
  recordUpdateFact,
  commandCodes,
  admitBuild,
  abortableFetch,
  ReceiptExport,
} from "../src/receipt-export.ts";
import { mcpBeforeSend } from "../src/mcp-analytics.ts";

const stamp = receiptGoldenEnvelope.stamp!;

test("POST /api/revit/receipts requires the Host credential and records admitted native facts", async () => {
  const f = fixture();
  const token = mintContext({ kind: "human", via: "cli" });
  const session = {
    connected: true,
    runtimeMatch: "verified" as const,
    serviceName: hostOwnership.serviceName,
    lane: hostOwnership.lane,
    processId: 17,
    processStartUtcUnixMs: 1000,
    buildStamp: stamp.build,
  };
  const server = await serveRoutes(
    nativeReceiptsRoute.pipe(Layer.provide(Layer.succeed(ReceiptExport, f.exporter))),
    detachedBridge({ snapshot: () => Effect.succeed(session) }),
  );
  const fact = {
    schema: 1,
    id: randomUUID(),
    at: "2026-10-13T16:00:00.000Z",
    join: { requestId: randomUUID() },
    body: { kind: "usage", event: "app_boot", counters: { revitVersion: "2025" } },
    emitter: { version: stamp.version, build: stamp.build, commit: stamp.commit },
  };
  const envelope = {
    processId: session.processId,
    processStartUtcUnixMs: session.processStartUtcUnixMs,
    buildStamp: session.buildStamp,
    fact,
  };
  const post = (body: unknown, authenticated = true) =>
    fetch(server.base + "/api/revit/receipts", {
      method: "POST",
      headers: {
        [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
        ...(authenticated ? { [HOST_CONTEXT_HEADER]: reveal(token) } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  try {
    expect((await post(envelope, false)).status).toBe(403);
    expect((await post({ ...envelope, processStartUtcUnixMs: 2000 })).status).toBe(409);
    expect((await post({ ...envelope, buildStamp: "wrong" })).status).toBe(400);
    expect(
      (
        await post({
          ...envelope,
          buildStamp: "wrong",
          fact: { ...fact, emitter: { ...fact.emitter, build: "wrong" } },
        })
      ).status,
    ).toBe(409);
    expect(await f.journal.read({ kinds: ["usage"] })).toEqual([]);
    expect((await post(envelope)).status).toBe(204);
    expect((await post(envelope)).status).toBe(204);
    expect(await f.journal.read({ kinds: ["usage"] })).toMatchObject([
      {
        id: fact.id,
        body: fact.body,
        stamp: { component: "revit", build: stamp.build, lane: session.lane },
      },
    ]);
    const native = {
      ...fact,
      id: randomUUID(),
      body: {
        kind: "native",
        verdict: "ok",
        localRef: {
          requestId: fact.join.requestId,
          key: "revit.context.navigate",
          process: {
            pid: session.processId,
            processStartUtc: new Date(1000).toISOString(),
            executable: "Revit.exe",
          },
        },
      },
    };
    expect(
      (await post({ ...envelope, fact: { ...native, join: { requestId: randomUUID() } } })).status,
    ).toBe(400);
    for (const [field, mismatch] of [
      ["pid", { pid: session.processId + 1 }],
      ["processStartUtc", { processStartUtc: new Date(2000).toISOString() }],
    ] as const) {
      const localRef = native.body.localRef;
      const body = {
        ...native.body,
        localRef: { ...localRef, process: { ...localRef.process, ...mismatch } },
      };
      expect((await post({ ...envelope, fact: { ...native, body } })).status, field).toBe(400);
    }
    expect(await f.journal.read({ kinds: ["native"] })).toEqual([]);
    expect((await post({ ...envelope, fact: native })).status).toBe(204);
    expect(await f.journal.read({ kinds: ["native"] })).toMatchObject([
      { id: native.id, body: native.body },
    ]);
    expect(await f.journal.read({ kinds: ["action"] })).toEqual([]);
  } finally {
    retireContext(token);
    await server.close();
    await f.close();
  }
});
const r = (body: Receipt["body"]): Receipt => ({
  ...receiptGoldenEnvelope,
  stamp: { ...stamp, component: "host" },
  id: randomUUID(),
  body,
});

test("export command codes match concrete Pe.App command classes and build admission rejects reserved fields", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? files(join(dir, entry.name))
        : entry.name.endsWith(".cs")
          ? [join(dir, entry.name)]
          : [],
    );
  const commands = files(join(import.meta.dirname, "../../../../dotnet/Pe.App")).flatMap((path) =>
    [
      ...readFileSync(path, "utf8").matchAll(
        /^public (?:sealed )?class (\w+)\s*:\s*(?:IExternalCommand|ExternalCommand|ViewPaletteBase|FamilyElementsPaletteBase|ProductLaunchCommand)\b/gm,
      ),
    ].map((m) => m[1]!),
  );
  expect([...commandCodes].sort()).toEqual(commands.sort());
  const metadata = { version: stamp.version, build: stamp.build, commit: stamp.commit };
  expect(admitBuild("host", metadata, stamp.installId, stamp.processSessionId)?.component).toBe(
    "host",
  );
  expect(
    admitBuild("host", { ...metadata, component: "web" }, stamp.installId, stamp.processSessionId),
  ).toBeNull();
  expect(admitBuild("host", metadata, "unknown", stamp.processSessionId)).toBeNull();
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pe-export-"));
  const journal = journalAt(join(dir, "journal.json"), Date.now, () => stamp);
  const sent: unknown[] = [];
  const exporter = createReceiptExport({
    journal,
    root: stateFixture(dir),
    stamps: { host: { ...stamp, component: "host" }, web: { ...stamp, component: "web" } },
    send: async (e) => {
      sent.push(e);
    },
  });
  return {
    dir,
    journal,
    sent,
    exporter,
    async close() {
      await exporter.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("one allowlist rejects unclosed labels, stamp spoofing, null identity and automatic content", () => {
  expect(
    projectReceipt({ ...r({ kind: "diagnostic", code: "pane.failed" }), stamp: null }),
  ).toBeNull();
  expect(
    projectReceipt(r({ kind: "usage", event: "host_op", counters: { op: "private-model-name" } })),
  ).toBeNull();
  expect(
    projectReceipt(
      r({ kind: "usage", event: "ribbon_click", counters: { commandCode: "authored-pod" } }),
    ),
  ).toBeNull();
  expect(
    projectReceipt(r({ kind: "diagnostic", code: "reading.timeout", readingKind: "private-key" })),
  ).toBeNull();
  const fault = projectReceipt(
    r({ kind: "diagnostic", code: "pane.failed", localRef: { path: "C:/user/private/stack.txt" } }),
  )!;
  expect(JSON.stringify(fault)).not.toContain("private");
  expect(fault.properties).toMatchObject({
    component: "host",
    $exception_fingerprint: ["host", "pane.failed"],
    $process_person_profile: false,
    $geoip_disable: true,
  });
  expect(
    projectReceipt({
      ...r({ kind: "usage", event: "app_boot", counters: {} }),
      body: {
        kind: "usage",
        event: "app_boot",
        counters: { component: "web", doc_title: "private" },
      },
    } as never),
  ).toBeNull();
});

test.each(["reading.timeout", "reading.failed"] as const)(
  "machine diagnostic %s exports the step name only",
  (code) => {
    const body = { kind: "diagnostic", code, readingKind: "machine", readingLeg: "years" } as const;
    expect(receiptBodySchema.safeParse(body).success).toBe(true);
    expect(projectReceipt(r(body))?.properties).toMatchObject({ reading_leg: "years" });
    expect(
      receiptBodySchema.safeParse({ ...body, readingLeg: "holdings:C:/private/model.rvt" }).success,
    ).toBe(false);
    expect(receiptBodySchema.safeParse({ ...body, error: "C:/private/model.rvt" }).success).toBe(
      false,
    );
    expect(
      projectReceipt(r({ ...body, localRef: { path: "C:/private/model.rvt" } })),
    ).not.toHaveProperty("properties.localRef");
  },
);

test("the actual PostHog client wire carries the original receipt timestamp and only safe diagnostic fields", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-posthog-wire-"));
  const requests: Record<string, unknown>[] = [];
  const client = new PostHog("explicit-test-key", {
    disableCompression: true,
    disableGeoip: true,
    flushInterval: 0,
    fetchRetryCount: 0,
    enableExceptionAutocapture: false,
    fetch: async (_url, options) => {
      requests.push(JSON.parse(String(options.body)) as Record<string, unknown>);
      return new Response("{}", { status: 200 });
    },
  });
  const journal = journalAt(join(dir, "journal.json"), Date.now);
  const exporter = createReceiptExport({
    journal,
    root: stateFixture(dir),
    client,
    stamps: { host: { ...stamp, component: "host" }, web: null },
  });
  try {
    await exporter.record(
      { kind: "diagnostic", code: "pane.failed", localRef: { path: "C:/PRIVATE_LOCAL_STACK" } },
      receiptGoldenEnvelope.join,
      exporter.stamps.host,
      { id: randomUUID(), at: receiptGoldenEnvelope.at },
    );
    await expect.poll(() => requests.length).toBe(1);
    const event = (
      requests[0]!.batch as {
        timestamp: string;
        distinct_id: string;
        properties: Record<string, unknown>;
      }[]
    )[0]!;
    expect(event.timestamp).toBe(receiptGoldenEnvelope.at);
    expect(event.distinct_id).toBe(stamp.installId);
    expect(event.properties).toMatchObject({
      $geoip_disable: true,
      $process_person_profile: false,
      request_id: receiptGoldenEnvelope.join.requestId,
      $exception_fingerprint: ["host", "pane.failed"],
    });
    expect(JSON.stringify(requests)).not.toMatch(
      /PRIVATE_LOCAL_STACK|doc_title|machine|username|stack_trace_raw/,
    );
  } finally {
    await exporter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP beforeSend strips nested exception and argument/result content, persists first and exports once", async () => {
  const f = fixture();
  try {
    const hook = mcpBeforeSend(f.exporter, () => receiptGoldenEnvelope.join);
    const event = {
      type: "capture" as const,
      event: "$exception",
      distinct_id: "MACHINE\\user",
      timestamp: "2026-10-13T16:00:00.000Z",
      properties: {
        $mcp_tool_name: "pe_read",
        $mcp_duration_ms: 17,
        $mcp_is_error: true,
        $mcp_input_keys: ["key", "[redacted]"],
        $mcp_parameters: { key: "SECRET INPUT" },
        $mcp_response: "SECRET RESULT",
        $mcp_intent: "SECRET INTENT",
        $mcp_error_message: "SECRET ERROR",
        $exception_list: [
          {
            value: "SECRET",
            stacktrace: { frames: [{ filename: "C:/secret/path", function: "secret" }] },
          },
        ],
        $mcp_client_name: "private-person",
        $mcp_client_version: "private-person",
        $groups: { person: "SECRET" },
        component: "web",
      },
    };
    expect(await hook(event)).toBeNull();
    await expect.poll(() => f.sent.length).toBe(1);
    expect(await f.journal.read({ kinds: ["mcp"] })).toHaveLength(1);
    const exported = f.sent[0] as { properties: Record<string, unknown> };
    expect(JSON.stringify(exported)).not.toMatch(
      /SECRET|MACHINE|private-person|secret\/path|redacted/,
    );
    expect(exported.properties).toMatchObject({
      component: "host",
      $mcp_tool_name: "pe_read",
      $mcp_input_keys: ["key"],
      $mcp_client_name: "other",
      $exception_fingerprint: ["host", "mcp.failed"],
      request_id: receiptGoldenEnvelope.join.requestId,
    });
    expect(await hook({ ...event, event: "$mcp_tools_list" })).toBeNull();
    expect(f.sent).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("native receipt source identity is retained, deduped, and never replaced with the host build", async () => {
  const f = fixture();
  try {
    const fact = {
      schema: 1 as const,
      id: randomUUID(),
      at: "2026-10-13T16:00:00.000Z",
      join: { requestId: randomUUID() },
      body: {
        kind: "usage" as const,
        event: "ribbon_click" as const,
        counters: { commandCode: "CmdPea" },
      },
      emitter: { version: stamp.version, build: stamp.build, commit: stamp.commit },
    };
    const producer = {
      fact,
      connection: {
        sessionId: "private-session",
        processId: 17,
        processStartUtcUnixMs: 1000,
        lane: "dev" as const,
        buildStamp: stamp.build,
      },
    };
    await acceptNativeProducer(f.exporter, producer);
    await acceptNativeProducer(f.exporter, producer);
    const rows = await f.journal.read({ kinds: ["usage"] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: fact.id,
      at: fact.at,
      join: fact.join,
      stamp: { component: "revit", build: stamp.build },
    });
    const unknown = {
      ...producer,
      fact: { ...fact, id: randomUUID(), emitter: { ...fact.emitter, build: null } },
    };
    await acceptNativeProducer(f.exporter, unknown);
    expect((await f.journal.read({ kinds: ["usage"] }))[1]!.stamp).toBeNull();
    expect(f.sent).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("the update adapter keeps one fact per request and an honest ending", async () => {
  const f = fixture();
  try {
    const requestId = randomUUID();
    recordUpdateFact(f.exporter, {
      kind: "settled",
      requestId,
      state: "failed",
      version: null,
      fromVersion: null,
      elapsedMs: null,
      receipt: null,
      detail: "private stderr",
      automatic: true,
      failedLeg: "msi",
      exitCode: 1603,
    });
    await expect.poll(async () => (await f.journal.read({ kinds: ["usage"] })).length).toBe(1);
    recordUpdateFact(f.exporter, {
      kind: "settled",
      requestId,
      state: "failed",
      version: null,
      fromVersion: null,
      elapsedMs: null,
      receipt: null,
      detail: "private stderr",
      automatic: true,
      failedLeg: "msi",
      exitCode: 1603,
    });
    await f.exporter.close();
    expect(await f.journal.read({ kinds: ["usage"] })).toHaveLength(1);
    expect(f.sent.at(-1)).toMatchObject({
      event: "update_outcome",
      properties: { mode: "automatic", failed_leg: "msi", exit_code: 1603 },
    });
  } finally {
    await f.close();
  }
});

type SettledFact = Extract<Parameters<typeof recordUpdateFact>[1], { kind: "settled" }>;
const settled = (over: Partial<SettledFact> = {}): SettledFact => ({
  kind: "settled",
  requestId: randomUUID(),
  state: "ok",
  version: "0.7.42",
  fromVersion: "0.7.41",
  elapsedMs: 91_250,
  receipt: null,
  detail: "private detail",
  automatic: true,
  failedLeg: null,
  exitCode: null,
  ...over,
});
const phase = (name: string, durationMs: number | null, status = "measured") => ({
  phase: name,
  status,
  durationMs,
  detail: "C:/private/detail",
  fileCount: null,
  observedAtUtc: "2026-12-07T10:00:00.000Z",
});
const receiptFor = (dir: string, requestId: string, phases: ReturnType<typeof phase>[]) =>
  ({
    state: "ok",
    requestId,
    planId: "plan",
    readerPath: null,
    receiptPath: join(dir, requestId),
    reopen: [],
    restartYears: [],
    legs: [],
    stub: null,
    outcome: { installation: "ok", restoration: "none", successor: "ok" },
    timings: { phases, installerActions: [], successor: null },
    timingsStatus: "published",
  }) as unknown as SettledFact["receipt"];

test("a settled update reports its whole-millisecond phase timings and prior version", async () => {
  const f = fixture();
  try {
    const requestId = randomUUID();
    recordUpdateFact(
      f.exporter,
      settled({
        requestId,
        receipt: receiptFor(f.dir, requestId, [
          phase("download", 4_100.4),
          phase("handoff-wait", 900),
          phase("windows-installer", 61_000),
          phase("package-verification", 1_200),
          phase("file-removal", 2_000),
          phase("file-copy", 3_000),
          phase("host-start", 1_500),
          phase("package-digest", 777),
          phase("revit-sdk-bridge-ready", 5),
          // Only measured rows count.
          phase("file-copy", 9_999, "unobserved"),
        ]),
      }),
    );
    await expect.poll(() => f.sent.length).toBe(1);
    await f.exporter.close();
    expect(f.sent.at(-1)).toMatchObject({
      event: "update_outcome",
      properties: {
        outcome: "succeeded",
        candidate_version: "0.7.42",
        from_version: "0.7.41",
        duration_ms: 91_250,
        download_ms: 4_100,
        handoff_wait_ms: 900,
        install_ms: 61_000,
        package_verification_ms: 1_200,
        file_removal_ms: 2_000,
        file_copy_ms: 3_000,
        host_start_ms: 1_500,
      },
    });
    const properties = (f.sent.at(-1) as { properties: Record<string, unknown> }).properties;
    expect(properties).not.toHaveProperty("tray_ready_ms");
    expect(JSON.stringify(properties)).not.toContain("private");
  } finally {
    await f.close();
  }
});

test("the successor's saved timings outrank the receipt, and a failing reader costs only the timings", async () => {
  const f = fixture();
  try {
    const requestId = randomUUID();
    const receipt = receiptFor(f.dir, requestId, [phase("download", 1)]);
    recordUpdateFact(
      f.exporter,
      settled({ requestId, receipt }),
      async () =>
        ({
          requestId,
          installerActions: [],
          timings: [phase("download", 7_000), phase("windows-installer", 42_000)],
        }) as never,
    );
    const broken = randomUUID();
    recordUpdateFact(
      f.exporter,
      settled({ requestId: broken, receipt: receiptFor(f.dir, broken, []) }),
      () => Promise.reject(new Error("timings unreadable")),
    );
    await expect.poll(() => f.sent.length).toBe(2);
    await f.exporter.close();
    const props = (id: string) =>
      (
        f.sent.find(
          (e) => (e as { properties: { request_id: string } }).properties.request_id === id,
        ) as { properties: Record<string, unknown> }
      ).properties;
    expect(props(requestId)).toMatchObject({ download_ms: 7_000, install_ms: 42_000 });
    expect(props(broken)).toMatchObject({ outcome: "succeeded", duration_ms: 91_250 });
    expect(props(broken)).not.toHaveProperty("install_ms");
  } finally {
    await f.close();
  }
});

test("a prior version that is not a version is dropped, never exported", async () => {
  const f = fixture();
  try {
    recordUpdateFact(f.exporter, settled({ fromVersion: "C:/Users/someone/Pe.Tools" }));
    await expect.poll(() => f.sent.length).toBe(1);
    await f.exporter.close();
    const properties = (f.sent.at(-1) as { properties: Record<string, unknown> }).properties;
    expect(properties).toMatchObject({ outcome: "succeeded" });
    expect(properties).not.toHaveProperty("from_version");
    expect(
      projectReceipt(
        r({ kind: "usage", event: "update_outcome", counters: { fromVersion: "C:/private" } }),
      ),
    ).toBeNull();
  } finally {
    await f.close();
  }
});

test("an over-long prior version is dropped, and the outcome still records and projects", async () => {
  const f = fixture();
  const tooLong = "0.7.41-" + "a".repeat(122);
  try {
    recordUpdateFact(f.exporter, settled({ fromVersion: tooLong }));
    await expect.poll(() => f.sent.length).toBe(1);
    await f.exporter.close();
    const properties = (f.sent.at(-1) as { properties: Record<string, unknown> }).properties;
    expect(properties).toMatchObject({ outcome: "succeeded" });
    expect(properties).not.toHaveProperty("from_version");
    const projected = projectReceipt(
      r({ kind: "usage", event: "update_outcome", counters: { fromVersion: tooLong } }),
    );
    expect(projected).toBeNull();
  } finally {
    await f.close();
  }
});

test("host boot timings and a refused claim export closed numbers only", () => {
  const boot = projectReceipt(
    r({
      kind: "usage",
      event: "app_boot",
      counters: { bootToListenMs: 840, claimMs: 3_000, claimAttempts: 4, postUpdate: true },
    }),
  )!;
  expect(boot.properties).toMatchObject({
    boot_to_listen_ms: 840,
    claim_ms: 3_000,
    claim_attempts: 4,
    post_update: true,
  });
  const fault = projectReceipt(
    r({
      kind: "usage",
      event: "host_fault",
      counters: { routeCode: "host", faultCode: "claim.refused", claimAttempts: 7, claimMs: 6_000 },
    }),
  )!;
  expect(fault.properties).toMatchObject({
    route_code: "host",
    fault_code: "claim.refused",
    claim_attempts: 7,
    claim_ms: 6_000,
  });
  for (const bad of [{ claimAttempts: 0 }, { claimMs: -1 }, { bootToListenMs: "fast" }])
    expect(
      receiptBodySchema.safeParse({ kind: "usage", event: "app_boot", counters: bad }).success,
    ).toBe(false);
});

const settleAfter = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wireClient = (
  fetch: (url: string, init: { body?: unknown; signal?: AbortSignal }) => Promise<Response>,
) =>
  new PostHog("explicit-test-key", {
    disableCompression: true,
    disableGeoip: true,
    flushInterval: 0,
    fetchRetryCount: 0,
    enableExceptionAutocapture: false,
    fetch: abortableFetch(fetch as never),
  });

test("a send past its deadline is aborted on the wire, one at a time, and frees capacity only when it settles", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-send-abort-"));
  let inFlight = 0;
  let peak = 0;
  let aborted = 0;
  const client = wireClient(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        peak = Math.max(peak, ++inFlight);
        init.signal!.addEventListener("abort", () => {
          inFlight--;
          aborted++;
          reject(Error("aborted"));
        });
      }),
  );
  const journal = journalAt(join(dir, "journal.json"), Date.now);
  const exporter = createReceiptExport({
    journal,
    root: stateFixture(dir),
    client,
    deadlineMs: 30,
    stamps: { host: { ...stamp, component: "host" }, web: null },
  });
  try {
    for (let i = 0; i < 3; i++)
      await exporter.record(
        { kind: "diagnostic", code: "pane.failed" },
        receiptGoldenEnvelope.join,
      );
    await expect.poll(() => aborted, { timeout: 3000 }).toBe(3);
    expect(peak).toBe(1);
  } finally {
    await exporter.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("feedback never reports failed, or offers a second send, while its first send is still in flight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-feedback-flight-"));
  const journal = journalAt(join(dir, "journal.json"), Date.now, () => stamp);
  const requests: unknown[] = [];
  let release: (status: number) => void = () => {};
  const client = new PostHog("explicit-test-key", {
    disableCompression: true,
    disableGeoip: true,
    flushInterval: 0,
    fetchRetryCount: 0,
    enableExceptionAutocapture: false,
    requestTimeout: 60_000,
    fetch: (_url, init) => {
      requests.push(init.body);
      return new Promise(
        (resolve) => (release = (status) => resolve(new Response("{}", { status }))),
      );
    },
  });
  const web = { ...stamp, component: "web" as const };
  const exporter = createReceiptExport({
    journal,
    root: stateFixture(dir),
    client,
    deadlineMs: 100,
    stamps: { host: { ...stamp, component: "host" }, web },
  });
  const feedback = {
    comment: "note",
    url: "https://x/",
    selector: null,
    component: null,
    components: [],
    html: "",
    rect: { x: 0, y: 0, width: 1, height: 1 },
    viewport: { width: 1, height: 1, dpr: 1 },
    picture: null,
    picture_error: null,
  };
  try {
    const first = await exporter.submitFeedback(feedback, web.build);
    expect(first.delivery).toBe("uncertain");
    const again = await exporter.deliverFeedback(first.feedbackId);
    expect(again?.delivery).toBe("uncertain");
    expect(requests).toHaveLength(1);
    release(200);
    await settleAfter(50);
    expect(await exporter.deliverFeedback(first.feedbackId)).toEqual({
      feedbackId: first.feedbackId,
      delivery: "accepted",
    });
    expect(requests).toHaveLength(1);
  } finally {
    await exporter.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("the real fatal process exits 1 with a never-settling sink after committing raw local evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-fatal-child-"));
  const script = join(dir, "fatal.mts");
  const source = pathToFileURL(join(import.meta.dirname, "../src/receipt-export.ts")).href;
  writeFileSync(
    script,
    `import { fatalReceipt } from ${JSON.stringify(source)};\nconsole.log('fatal-ready');\nawait fatalReceipt({record: async () => {}, close: () => new Promise(() => {})} as never, 'process.uncaught', Error('raw-child-sentinel'), undefined, 35);\n`,
  );
  const child = spawn(process.execPath, ["--import", "jiti/register", script], {
    cwd: join(import.meta.dirname, ".."),
    windowsHide: true,
    env: {
      ...process.env,
      PE_LANE: "dev",
      LOCALAPPDATA: dir,
      PE_TOOLS_PRODUCT_HOME: join(dir, "Pe.Tools"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ready = 0;
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    if (String(chunk).includes("fatal-ready")) ready = Date.now();
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    expect(code, stderr).toBe(1);
    expect(ready).toBeGreaterThan(0);
    expect(Date.now() - ready).toBeLessThan(500);
    expect(
      readFileSync(join(dir, "Pe.Tools", ".local-state", "logs", "host-fatal.jsonl"), "utf8"),
    ).toContain("raw-child-sentinel");
  } finally {
    if (child.exitCode === null) child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
  // The watchdog includes cold jiti loading. The assertion above times the exit after readiness.
}, 60_000);

test("telemetry masks registered digits in numeric properties and agent feedback", async () => {
  const f = fixture();
  const number = 719284657;
  readCredential("fixture:telemetry-number", () => String(number));
  try {
    await f.exporter.submitAgentFeedback(
      { surface: "fixture", expected: "safe", observed: `provider returned ${number}` },
      "pea",
      null,
      null,
    );
    recordUpdateFact(f.exporter, {
      kind: "settled",
      requestId: randomUUID(),
      state: "failed",
      version: null,
      fromVersion: null,
      elapsedMs: null,
      receipt: null,
      detail: "",
      automatic: true,
      failedLeg: "msi",
      exitCode: number,
    });
    await expect.poll(() => f.sent.length).toBe(2);
    await f.exporter.close();
    expect(f.sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "agent_feedback",
          properties: expect.objectContaining({ observed: "provider returned [redacted]" }),
        }),
        expect.objectContaining({
          event: "update_outcome",
          properties: expect.objectContaining({ exit_code: "[redacted]" }),
        }),
      ]),
    );
    expect(JSON.stringify(f.sent)).not.toContain(String(number));
  } finally {
    releaseCredential("fixture:telemetry-number");
    await f.close();
  }
});
