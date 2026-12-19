import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { gunzipSync } from "node:zlib";
import { ActionJournal, AuthorityDb, hostCoreLayer, RevitFleet } from "@pe/host-core";
import { Context, Effect, FiberSet, Layer, Stream } from "effect";
import { PostHog } from "posthog-node";
import { expect } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { observeRevitExits } from "../src/installed-tray.ts";
import { acceptNativeProducer, createReceiptExport } from "../src/receipt-export.ts";
import { effectTest } from "./effect-test.ts";

effectTest("a native open and a Windows exit join across a lost Revit connection", () =>
  Effect.gen(function* () {
    const ports = createInMemoryTestLayer({ lane: "installed", serviceName: "host" });
    const ctx = yield* Layer.build(hostCoreLayer().pipe(Layer.provideMerge(ports.layer)));
    const fleet = Context.get(ctx, RevitFleet);
    const run = yield* FiberSet.makeRuntimePromise();
    const received: Array<{ event: string; properties: Record<string, unknown> }> = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const data = JSON.parse((bytes[0] === 31 ? gunzipSync(bytes) : bytes).toString());
      received.push(...(data.batch ?? [data]));
      res.end("{}");
    });
    yield* Effect.promise(
      () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.close();
      }),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("Local receiver did not start");
    const emitter = { version: "0.7.43", build: "a".repeat(12), commit: "a".repeat(40) };
    const telemetry = createReceiptExport(
      Context.get(ctx, AuthorityDb),
      Context.get(ctx, ActionJournal),
      {
        host: {
          ...emitter,
          component: "host",
          lane: "installed",
          installId: randomUUID(),
          processSessionId: randomUUID(),
        },
        web: null,
      },
      0,
      new PostHog("local-test", {
        host: `http://127.0.0.1:${addr.port}`,
        flushAt: 1,
        fetchRetryCount: 0,
      }),
      run,
    );
    const commands = new PassThrough();
    const replies = new PassThrough();
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        replies.end();
        commands.end();
        await telemetry.close();
      }),
    );
    observeRevitExits(commands, replies, "host", { fleet, telemetry, run });
    const session = {
      sessionId: "bridge",
      sdkSessionId: null,
      year: 2025,
      buildStamp: null,
      process: { id: 321, startUtcUnixMs: 1234567890123, instanceId: "instance" },
      selector: { lane: "installed", serviceName: "host", installedRoot: null, sourceRoot: null },
    };
    yield* ports.controls.revit.addSession(session);
    yield* Effect.promise(async () => {
      await expect.poll(() => commands.readableLength).toBeGreaterThan(0);
      expect(commands.read().toString()).toBe("revit 321 1234567890123\n");
    });
    const requestId = randomUUID();
    const connection = {
      processId: 321,
      processStartUtcUnixMs: 1234567890123,
      lane: "installed" as const,
      buildStamp: emitter.build,
    };
    for (const phase of ["started", "finished"] as const) {
      const fact = {
        schema: 1,
        id: randomUUID(),
        at: new Date().toISOString(),
        join: { requestId },
        emitter,
        body: {
          kind: "usage",
          event: "revit_document_open",
          counters: {
            revitVersion: "2025",
            openDocumentCount: 2,
            phase,
            ...(phase === "finished" ? { durationMs: 3500, outcome: "failed" as const } : {}),
          },
        },
      } as const;
      yield* acceptNativeProducer(telemetry, { connection, fact });
      yield* acceptNativeProducer(telemetry, { connection, fact });
    }
    yield* ports.controls.revit.setRoster({ complete: true, sessions: [] });
    yield* fleet.events.pipe(
      Stream.filter((e) => e.type === "roster" && !e.roster.sessions.length),
      Stream.runHead,
    );
    replies.write("revit 321 1234567890124 0\n");
    replies.write("revit 321 1234567890123 -1073741819\r\n");
    replies.write("revit 321 1234567890123 unobserved\n");
    yield* Effect.promise(async () => {
      await expect.poll(() => received.length).toBe(3);
      await telemetry.close();
    });
    expect(received.map((r) => r.event)).toEqual([
      "revit_document_open",
      "revit_document_open",
      "revit_process_exit",
    ]);
    const [start, end, exit] = received.map((r) => r.properties);
    expect(start).toMatchObject({
      phase: "started",
      open_document_count: 2,
      request_id: requestId,
      component: "revit",
    });
    expect(end).toMatchObject({
      phase: "finished",
      duration_ms: 3500,
      outcome: "failed",
      request_id: requestId,
    });
    expect(exit).toMatchObject({
      component: "host",
      revit_process_session_id: start!.process_session_id,
      exit_code: -1073741819,
    });
    expect(JSON.stringify(received)).not.toContain("1234567890123");
  }),
);
