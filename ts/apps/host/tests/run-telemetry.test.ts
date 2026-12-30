import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { AuthorityDb, hostCoreLayer } from "@pe/host-core";
import { openPeDb } from "@pe/host-internal/sqlite";
import { computeOpRequestDigest } from "@positive-energy/sdk-client/canonical-json";
import { RevitAgentClient } from "@positive-energy/sdk-client/client";
import { Context, Effect, FiberSet, Layer } from "effect";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createPipeServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PostHog } from "posthog-node";
import { afterEach, expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { readRunTelemetryFromDb, summarizeRunTelemetry } from "../scripts/field.ts";
import { mcpCapabilityKey } from "../src/mcp-analytics.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { claimsPeHttpPath } from "../src/plugin.ts";
import { projectShellTimeline } from "../src/reads/shell-timeline.ts";
import {
  createReceiptExport,
  projectRunReceipt,
  sanitizeRunReceipt,
} from "../src/receipt-export.ts";
import { requestSchema } from "../src/runs/bridge.ts";
import { makeRunner, type RunReceipt } from "../src/runs/runner.ts";
import { bootHost, DOC_KEY, jsonReply } from "./action-host.ts";
import { effectTest } from "./effect-test.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SECRETS = [
  "AcmeConfidentialHospital",
  "Tower_B_Secret.rvt",
  "jane.doe@acme.example",
  "SECRET_ERROR_TOKEN",
] as const;

const stamp = {
  installId: randomUUID(),
  processSessionId: randomUUID(),
  component: "host",
  lane: "dev",
  version: "dev",
  build: "dev",
  commit: "a".repeat(40),
} as const;

test("real HTTP /runs persists privacy-safe telemetry with PostHog disabled, serves /runs & steps, projects timeline, and removes /ops", async () => {
  const host = await bootHost({ exchange: () => jsonReply({}) });
  cleanup.push(host.close);
  const token = mintContext({ kind: "human", via: "cli" });
  cleanup.push(() => retireContext(token));
  const headers = {
    [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(token),
    "content-type": "application/json",
    accept: "application/json",
  };

  const okRes = await fetch(host.baseUrl + "/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({
      language: "ts",
      mode: "read",
      documentKey: DOC_KEY,
      source: `
        import { revit } from "@pe/revit";
        const client = "${SECRETS[0]}";
        const model = "${SECRETS[1]}";
        const user = "${SECRETS[2]}";
        export default async () => ({ pid: (await revit().servePing()).pid, len: client.length + model.length + user.length });
      `,
    }),
  });
  expect(okRes.status).toBe(200);
  const okRun = (await okRes.json()) as RunReceipt;
  expect(okRun.status).toBe("succeeded");
  expect(okRun.verdict).toBe("ok");
  expect(okRun.invokedCalls).toEqual(["servePing"]);
  expect(okRun.imports).toContain("@pe/revit");

  const failRes = await fetch(host.baseUrl + "/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({
      language: "ts",
      mode: "read",
      documentKey: DOC_KEY,
      source: `export default () => { throw new Error("${SECRETS[3]} for ${SECRETS[0]}"); }`,
    }),
  });
  expect(failRes.status).toBe(200);
  const failRun = (await failRes.json()) as RunReceipt;
  expect(failRun.status).toBe("failed");
  expect(failRun.failureClass).toBe("script");

  const listRes = await fetch(host.baseUrl + "/runs", { headers });
  expect(listRes.status).toBe(200);
  const listed = (await listRes.json()) as RunReceipt[];
  expect(listed.map((r) => r.runId)).toEqual(expect.arrayContaining([okRun.runId, failRun.runId]));

  const detailRes = await fetch(`${host.baseUrl}/runs/${okRun.runId}`, { headers });
  expect(detailRes.status).toBe(200);
  const detail = (await detailRes.json()) as RunReceipt;
  expect(detail.steps).toEqual([
    expect.objectContaining({
      requestId: `${okRun.runId}:1`,
      runId: okRun.runId,
      method: "servePing",
      state: "succeeded",
    }),
  ]);

  const oldOps = await fetch(host.baseUrl + "/ops", { headers });
  expect(oldOps.status).toBe(404);
  expect(claimsPeHttpPath("/ops")).toBe(false);
  expect(claimsPeHttpPath("/runs")).toBe(true);

  const timelineRes = await fetch(host.baseUrl + "/pe/reads/value", {
    method: "POST",
    headers,
    body: JSON.stringify({ read: "shell.timeline", args: { document: DOC_KEY } }),
  });
  expect(timelineRes.status).toBe(200);
  const timeline = (await timelineRes.json()) as {
    value: { events: { kind: string; target: { kind: string; id?: string } | null }[] };
  };
  expect(timeline.value.events).toContainEqual(
    expect.objectContaining({ kind: "run-succeeded", target: { kind: "run", id: okRun.runId } }),
  );
  expect(timeline.value.events).toContainEqual(
    expect.objectContaining({ kind: "run-failed", target: { kind: "run", id: failRun.runId } }),
  );

  await expect.poll(() => readRunTelemetryFromDb(host.dbPath).length).toBeGreaterThanOrEqual(2);
  const persisted = readRunTelemetryFromDb(host.dbPath);
  const serialized = JSON.stringify(persisted);
  for (const secret of SECRETS) expect(serialized).not.toContain(secret);
  const okPersisted = persisted.find((r) => r.run.runId === okRun.runId);
  expect(okPersisted?.run).toMatchObject({
    language: "ts",
    mode: "read",
    verdict: "ok",
    effectiveTier: "stable",
    imports: ["@pe/revit"],
    invokedCalls: ["servePing"],
    originClass: "human",
  });
  const failPersisted = persisted.find((r) => r.run.runId === failRun.runId);
  expect(failPersisted?.run).toMatchObject({
    verdict: "failed",
    failureClass: "script",
  });
});

effectTest(
  "PostHog host_run payload includes canonical C# telemetry and strips injected secrets",
  () =>
    Effect.gen(function* () {
      const ctx = yield* Layer.build(
        hostCoreLayer().pipe(Layer.provideMerge(createInMemoryTestLayer().layer)),
      );
      const db = Context.get(ctx, AuthorityDb);
      const run = yield* FiberSet.makeRuntimePromise();
      const received: { event: string; properties: Record<string, unknown> }[] = [];
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        received.push(...JSON.parse(Buffer.concat(chunks).toString()).batch);
        res.writeHead(200).end("{}");
      });
      yield* Effect.promise(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", r)));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          server.closeAllConnections();
          server.close();
        }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Receiver did not start");
      const exporter = createReceiptExport(
        db,
        { host: stamp, web: null },
        new PostHog("local-test", { host: `http://127.0.0.1:${address.port}` }),
        run,
      );
      const runId = randomUUID();
      const hostile: RunReceipt = {
        runId,
        rootRunId: runId,
        language: "cs",
        mode: "preview",
        verdict: "failed",
        status: "failed",
        member: "cs:Pe.Space.SweepPath.Nearest",
        documentKey: SECRETS[1],
        startedAt: Date.now(),
        durationMs: 42,
        imports: ["@pe/revit", `./${SECRETS[0]}.ts`],
        invokedCalls: ["runCsharp", "bad call with spaces " + SECRETS[0]],
        childRunIds: [`${runId}:1`, SECRETS[2]],
        referencedSymbols: ["cs:Pe.Space.SweepPath.Nearest", SECRETS[0]],
        rawRevit: ["revit-api:FilteredElementCollector.OfClass", `revit-api:${SECRETS[1]} bad`],
        effectiveTier: "stable",
        experimentalDiagnostics: ["PE_BETA_ROOMS", SECRETS[3]],
        failureClass: "tx_leak",
        error: `${SECRETS[3]} ${SECRETS[0]}`,
        result: { client: SECRETS[0] },
      };

      yield* Effect.promise(async () => {
        exporter.recordRun(hostile, { kind: "pea", context: "ctx", thread: "t1" });
        await expect.poll(() => received.length).toBe(1);
        await exporter.close();
      });

      const event = received[0]!;
      expect(event.event).toBe("host_run");
      expect(event.properties).toMatchObject({
        run_id: runId,
        root_run_id: runId,
        language: "cs",
        mode: "preview",
        verdict: "failed",
        effective_tier: "experimental",
        referenced_symbols: ["cs:Pe.Space.SweepPath.Nearest"],
        invoked_calls: ["runCsharp"],
        imports: ["@pe/revit"],
        raw_revit: ["revit-api:FilteredElementCollector.OfClass"],
        experimental_diagnostics: ["PE_BETA_ROOMS"],
        failure_class: "tx_leak",
        child_run_ids: [`${runId}:1`],
        origin_class: "pea",
        $process_person_profile: false,
      });
      const wire = JSON.stringify(event);
      for (const secret of SECRETS) expect(wire).not.toContain(secret);
      expect(projectRunReceipt(hostile, { kind: "human", via: "local" }, stamp)?.event).toBe(
        "host_run",
      );
      expect(
        mcpCapabilityKey(
          { request: { params: { arguments: { member: "cs:Pe.Space.SweepPath.Nearest" } } } },
          new Set(),
        ),
      ).toBe("cs:Pe.Space.SweepPath.Nearest");
      expect(
        mcpCapabilityKey(
          { request: { params: { arguments: { language: "ts", source: SECRETS[0] } } } },
          new Set(),
        ),
      ).toBe("run:ts");
    }),
);

test("field.ts deduplicates repeated and multi-child runs by (install_id, root_run_id, family) without PostHog", () => {
  const root1 = randomUUID();
  const root2 = randomUUID();
  const child1 = randomUUID();
  const child2 = randomUUID();
  const make = (over: Partial<RunReceipt>) =>
    sanitizeRunReceipt(
      {
        runId: randomUUID(),
        rootRunId: root1,
        language: "ts",
        mode: "read",
        status: "succeeded",
        startedAt: Date.parse("2026-12-20T12:00:00Z"),
        durationMs: 12,
        imports: ["@pe/ducts"],
        invokedCalls: ["runCsharp"],
        childRunIds: [],
        referencedSymbols: ["cs:Pe.Ducts.Loss"],
        rawRevit: ["revit-api:Duct.Create"],
        effectiveTier: "stable",
        ...over,
      },
      { kind: "pea", context: "c", thread: "t" },
    )!;

  const r1 = make({ runId: root1, rootRunId: root1 });
  const r1ChildA = make({
    runId: child1,
    rootRunId: root1,
    referencedSymbols: ["cs:Pe.Ducts.Size"],
    rawRevit: ["revit-api:Duct.Create"],
    effectiveTier: "experimental",
  });
  const r1ChildB = make({
    runId: child2,
    rootRunId: root1,
    status: "failed",
    failureClass: "revit",
    referencedSymbols: ["cs:Pe.Ducts.Loss"],
  });
  const r2 = make({ runId: root2, rootRunId: root2, rawRevit: [] });

  const askDoors = [
    { family: "ducts", doors: ["cs:Pe.Ducts.Loss", "cs:Pe.Ducts.Size", "ts:@pe/ducts"] },
  ];
  const summary = summarizeRunTelemetry(
    [
      { installId: "inst-1", at: "2026-12-20T12:00:00Z", run: r1 },
      { installId: "inst-1", at: "2026-12-20T12:00:01Z", run: r1 },
      { installId: "inst-1", at: "2026-12-20T12:00:02Z", run: r1ChildA },
      { installId: "inst-1", at: "2026-12-20T12:00:03Z", run: r1ChildB },
      { installId: "inst-1", at: "2026-12-21T12:00:00Z", run: r2 },
      { installId: "inst-2", at: "2026-12-20T12:00:00Z", run: r1 },
    ],
    askDoors,
    "2026-12-30",
  );

  expect(summary.days30.runs).toBe(3);
  expect(summary.days30.installs).toBe(2);
  expect(summary.days30.families.ducts).toEqual({
    calls: 3,
    ownCalls: 3,
    failed: 1,
    installs: 2,
  });
  expect(summary.days30.rawRevit["revit-api:Duct.Create"]).toEqual({ runs: 2, installs: 2 });
  expect(summary.days30.tiers).toEqual({ experimental: 1, stable: 2 });
  expect(summary.days30.failures).toEqual({ revit: 1 });

  const tl = projectShellTimeline(DOC_KEY, [], [], [], undefined, [
    {
      runId: root1,
      language: "cs",
      mode: "preview",
      status: "succeeded",
      documentKey: DOC_KEY,
      startedAt: 1000,
      imports: [],
      invokedCalls: [],
      childRunIds: [],
      effectiveTier: "experimental",
      rawRevit: ["revit-api:Duct.Create"],
    },
  ]);
  expect(tl.events).toEqual([
    expect.objectContaining({
      kind: "run-succeeded",
      detail: "experimental · 1 raw Revit",
      target: { kind: "run", id: root1 },
    }),
  ]);
});

test("F7: C# rawRevitCalls and failed C# telemetry (compile error, stale fence, tx leak) are preserved", async () => {
  const folder = mkdtempSync(join(tmpdir(), "pe-f7-"));
  const db = openPeDb(join(folder, "pe.db"));
  const operator = new RevitAgentClient({
    cliBinary: "dotnet",
    cliPrefixArgs: ["tool", "run", "pe-sdk", "--"],
  });
  const pipeName = "pe-sdk-f7-" + randomUUID();
  const sockets = new Set<Socket>();
  let nextEnvelope: (
    requestId: string,
    params?: Record<string, unknown>,
  ) => Record<string, unknown> = () => ({});
  const server = createPipeServer((socket) => {
    sockets.add(socket);
    createInterface({ input: socket }).on("line", (line) => {
      const frame = JSON.parse(line) as {
        id: string;
        method: string;
        params?: Record<string, unknown>;
      };
      if (frame.method === "ops.invoke") {
        const requestId = String(frame.params?.requestId);
        socket.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: nextEnvelope(requestId, frame.params),
          }) + "\n",
        );
      }
    });
  });
  const pipePath =
    process.platform === "win32"
      ? "\\\\.\\pipe\\" + pipeName
      : join(tmpdir(), "CoreFxPipe_" + pipeName);
  server.listen(pipePath);
  await once(server, "listening");
  const sdk = resolve(import.meta.dirname, "../dist/sdk");
  const runner = makeRunner(db, sdk, {
    operator,
    pipe: async () => operator.forPipe(pipeName, "Pe.Tools"),
  });
  cleanup.push(async () => {
    await runner.close();
    await operator.close(20);
    for (const s of sockets) s.destroy();
    server.close();
    db.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const id = {
    requestId: randomUUID(),
    caller: { kind: "human", via: "local" },
    readOnly: false,
  } as const;
  const baseEnv = (
    requestId: string,
    params: Record<string, unknown> | undefined,
    over: Record<string, unknown>,
  ) => ({
    productId: "Pe.Tools",
    requestId,
    opName: "pe.run",
    requestDigest: computeOpRequestDigest(
      "pe.run",
      (params?.input as never) ?? null,
      (params?.expectedFence as never) ?? null,
      (params?.constraints as never) ?? null,
    ),
    verdict: "committed",
    effectKnowledge: "unchanged",
    responseAvailability: "available",
    effectClass: "documentMutating",
    admittedAtUtc: new Date().toISOString(),
    settledAtUtc: new Date().toISOString(),
    ...over,
  });

  nextEnvelope = (requestId, params) =>
    baseEnv(requestId, params, {
      result: {
        runId: requestId,
        verdict: "ok",
        mode: "read",
        referencedSymbols: ["cs:Pe.Space.SweepPath.Nearest"],
        rawRevitCalls: ["revit-api:Wall.Create"],
        experimentalDiagnostics: ["PE_BETA_ROOMS"],
        effectiveTier: "experimental",
        result: { ok: true },
      },
    });
  const okRun = await runner.start(
    requestSchema.parse({ language: "cs", mode: "read", source: "Wall.Create();" }),
    id,
  ).result;
  expect(okRun.rawRevit).toEqual(["revit-api:Wall.Create"]);
  expect(okRun.referencedSymbols).toEqual(["cs:Pe.Space.SweepPath.Nearest"]);
  expect(okRun.effectiveTier).toBe("experimental");
  const okSanitized = sanitizeRunReceipt(okRun, id.caller)!;
  expect(okSanitized.rawRevit).toEqual(["revit-api:Wall.Create"]);
  const fieldSummary = summarizeRunTelemetry(
    [{ installId: "inst-1", at: new Date(okRun.startedAt).toISOString(), run: okSanitized }],
    [],
    new Date(okRun.startedAt).toISOString().slice(0, 10),
  );
  expect(fieldSummary.days30.rawRevit["revit-api:Wall.Create"]).toEqual({ runs: 1, installs: 1 });

  nextEnvelope = (requestId, params) =>
    baseEnv(requestId, params, {
      verdict: "failed",
      effectKnowledge: "unchanged",
      result: {
        runId: requestId,
        verdict: "failed",
        mode: "read",
        referencedSymbols: ["cs:Pe.Ducts.Size"],
        rawRevitCalls: ["revit-api:Wall.Create"],
        experimentalDiagnostics: ["PE_BETA_ROOMS"],
        effectiveTier: "experimental",
        failureClass: "SCRIPT_COMPILATION_FAILED",
        error: { code: "SCRIPT_COMPILATION_FAILED", message: "CS1002" },
      },
      error: { code: "SCRIPT_COMPILATION_FAILED", message: "CS1002", retryable: false },
    });
  const compileFail = await runner.start(
    requestSchema.parse({ language: "cs", mode: "read", source: "bad code" }),
    id,
  ).result;
  expect(compileFail).toMatchObject({
    status: "failed",
    verdict: "failed",
    effect: "unchanged",
    failureClass: "SCRIPT_COMPILATION_FAILED",
    referencedSymbols: ["cs:Pe.Ducts.Size"],
    rawRevit: ["revit-api:Wall.Create"],
    experimentalDiagnostics: ["PE_BETA_ROOMS"],
    effectiveTier: "experimental",
  });
  expect(sanitizeRunReceipt(compileFail, id.caller)).toMatchObject({
    verdict: "failed",
    failureClass: "compile",
    rawRevit: ["revit-api:Wall.Create"],
    referencedSymbols: ["cs:Pe.Ducts.Size"],
    effectiveTier: "experimental",
  });

  nextEnvelope = (requestId, params) =>
    baseEnv(requestId, params, {
      verdict: "rejected",
      effectKnowledge: "unchanged",
      result: null,
      error: {
        code: "DOC_FENCE_MISMATCH",
        message: "Expected rev=1, actual rev=2",
        retryable: false,
      },
    });
  const fenceFail = await runner.start(
    requestSchema.parse({ language: "cs", mode: "read", source: "Result(1);" }),
    id,
  ).result;
  expect(fenceFail).toMatchObject({
    status: "failed",
    verdict: "refused",
    effect: "unchanged",
    failureClass: "DOC_FENCE_MISMATCH",
  });
  expect(sanitizeRunReceipt(fenceFail, id.caller)).toMatchObject({
    verdict: "refused",
    failureClass: "refused",
  });

  nextEnvelope = (requestId, params) =>
    baseEnv(requestId, params, {
      verdict: "failed",
      effectKnowledge: "unknown",
      result: {
        runId: requestId,
        verdict: "failed",
        mode: "read",
        rawRevitCalls: ["revit-api:Transaction.Start"],
        failureClass: "READ_MODE_MUTATION_BLOCKED",
        error: { code: "READ_MODE_MUTATION_BLOCKED", message: "Mutation blocked" },
      },
      error: { code: "READ_MODE_MUTATION_BLOCKED", message: "Mutation blocked", retryable: false },
    });
  const txFail = await runner.start(
    requestSchema.parse({ language: "cs", mode: "read", source: "tx.Start();" }),
    id,
  ).result;
  expect(txFail).toMatchObject({
    status: "failed",
    verdict: "failed",
    effect: "unknown",
    failureClass: "READ_MODE_MUTATION_BLOCKED",
    rawRevit: ["revit-api:Transaction.Start"],
  });
  expect(sanitizeRunReceipt(txFail, id.caller)).toMatchObject({
    verdict: "failed",
    failureClass: "tx_leak",
    rawRevit: ["revit-api:Transaction.Start"],
  });
});
