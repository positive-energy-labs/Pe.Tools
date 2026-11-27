import { SessionView } from "@pe/agent-contracts/pea-session";
import { DateTime, Schema } from "effect";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { journalAt } from "./effect-test.ts";
import { receiptGoldenEnvelope } from "../../../packages/agent-contracts/tests/receipt-fixture.ts";
import { rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { PostHog } from "posthog-node";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vite-plus/test";
import { receiptBodySchema, type Receipt } from "@pe/agent-contracts";
import {
  projectReceipt,
  createReceiptExport,
  acceptNativeProducer,
  recordSessionRuns,
  recordUpdateFact,
  commandCodes,
  admitBuild,
  abortableFetch,
} from "../src/receipt-export.ts";
import { mcpBeforeSend } from "../src/mcp-analytics.ts";

const stamp = receiptGoldenEnvelope.stamp!;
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
  const commands = files(join(import.meta.dirname, "../../../../dotnet/Pe.App/Commands")).flatMap(
    (path) =>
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

const sentSession = () => {
  const session = "thread:private-thread";
  const run = { thread: session, turn: "private-turn" };
  return Schema.decodeUnknownSync(SessionView)({
    ref: session,
    title: "private title",
    lineage: { root: session },
    model: { provider: "codex", model: "model" },
    runs: [
      {
        ref: run,
        phase: "completed",
        startedAt: "2026-10-13T16:00:00Z",
        endedAt: "2026-10-13T16:00:03Z",
      },
    ],
    delivery: { busy: false },
    queueHeld: false,
    queue: [],
    children: [],
    background: [],
    items: [
      { kind: "assistant", ref: "private-reply", run, text: "private answer", streaming: false },
    ],
  });
};

test("thread and update adapters keep opaque joins and honest endings", async () => {
  const f = fixture();
  try {
    const view = sentSession();
    recordSessionRuns(f.exporter, view);
    recordSessionRuns(f.exporter, view);
    await expect.poll(async () => (await f.journal.read({ kinds: ["turn"] })).length).toBe(2);
    const rows = await f.journal.read({ kinds: ["turn"] });
    expect(rows[0]!.join.requestId).toBe(rows[1]!.join.requestId);
    expect(JSON.stringify(f.sent)).not.toContain("private");
    expect((f.sent.at(-1) as { properties: object }).properties).toMatchObject({
      phase: "finished",
      outcome: "succeeded",
      component: "pea",
    });
    const requestId = randomUUID();
    recordUpdateFact(f.exporter, {
      kind: "settled",
      requestId,
      state: "failed",
      version: null,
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

test("replaying a T3 run before and after compaction leaves its committed receipts unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-export-restart-"));
  const path = join(dir, "journal.json");
  const open = (processSessionId: string) => {
    const journal = journalAt(path, Date.now, () => stamp);
    const exporter = createReceiptExport({
      journal,
      root: stateFixture(dir),
      stamps: { host: { ...stamp, component: "host", processSessionId }, web: null },
    });
    return { journal, exporter };
  };
  const warning = vi.spyOn(console, "warn");
  try {
    const view = sentSession();
    const first = open(randomUUID());
    recordSessionRuns(first.exporter, view);
    await first.exporter.close();
    const committed = await first.journal.read({ kinds: ["turn"] });
    expect(committed).toHaveLength(2);

    const restarted = open(randomUUID());
    expect(await restarted.journal.read({ kinds: ["turn"] })).toEqual(committed);
    recordSessionRuns(restarted.exporter, view);
    await restarted.exporter.close();
    expect(await restarted.journal.read({ kinds: ["turn"] })).toEqual(committed);
    await restarted.journal.close();

    // A torn tail forces a reload compaction, which prunes mappings not named by a receipt join.
    const torn = readFileSync(path, "utf8") + "{";
    writeFileSync(path, torn);
    const compacted = open(randomUUID());
    expect(await compacted.journal.read({ kinds: ["turn"] })).toEqual(committed);
    const bytes = readFileSync(path, "utf8");
    expect(bytes).not.toBe(torn);
    expect(bytes.endsWith("\n")).toBe(true);
    recordSessionRuns(compacted.exporter, view);
    await compacted.exporter.close();
    expect(await compacted.journal.read({ kinds: ["turn"] })).toEqual(committed);
    expect(readFileSync(path, "utf8")).toBe(bytes);
    expect(warning).not.toHaveBeenCalledWith(
      "Session run receipts could not be recorded",
      expect.anything(),
    );
    const original = committed.find(
      ({ body }) => body.kind === "turn" && body.phase === "started",
    )!;
    await expect(
      compacted.journal.recordRunFact(
        { kind: "turn", phase: "started" },
        original.join,
        original.stamp,
        { id: original.id, at: new Date(Date.parse(original.at) + 1).toISOString() },
      ),
    ).rejects.toThrow("Receipt id conflicts with its committed fact");
    expect(await compacted.journal.read({ kinds: ["turn"] })).toEqual(committed);
  } finally {
    warning.mockRestore();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a conflicting run fact is reported and later runs still record", async () => {
  const f = fixture();
  const warning = vi.spyOn(console, "warn");
  try {
    const view = sentSession();
    const run = view.runs[0]!;
    recordSessionRuns(f.exporter, view);
    await expect.poll(async () => (await f.journal.read({ kinds: ["turn"] })).length).toBe(2);
    const committed = await f.journal.read({ kinds: ["turn"] });
    const later = { ...run, ref: { ...run.ref, turn: "later" } };
    recordSessionRuns(f.exporter, {
      ...view,
      runs: [{ ...run, startedAt: DateTime.add(run.startedAt!, { seconds: 1 }) }, later],
    });
    await f.exporter.close();
    const rows = await f.journal.read({ kinds: ["turn"] });
    expect(rows).toHaveLength(4);
    expect(rows.slice(0, 2)).toEqual(committed);
    expect(rows.slice(2).map(({ join }) => join.turnId)).toEqual(
      Array(2).fill(await f.journal.opaqueId("turn", `${later.ref.thread}:${later.ref.turn}`)),
    );
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "Session run receipts could not be recorded",
      expect.objectContaining({ message: "Receipt id conflicts with its committed fact" }),
    );
  } finally {
    warning.mockRestore();
    await f.close();
  }
});

test("Pea's final words never reach the export", async () => {
  const f = fixture();
  try {
    recordSessionRuns(f.exporter, sentSession());
    await expect.poll(async () => (await f.journal.read({ kinds: ["turn"] })).length).toBe(2);
    await f.exporter.close();
    expect(JSON.stringify(f.sent)).not.toContain("private");
  } finally {
    await f.close();
  }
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
