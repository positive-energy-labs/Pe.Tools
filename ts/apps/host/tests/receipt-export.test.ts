import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { credentialRegistry } from "@pe/host-contracts/credential-read";
import { AuthorityDb, hostCoreLayer } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { Context, Effect, FiberSet, Layer } from "effect";
import { PostHog } from "posthog-node";
import { expect } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { createReceiptExport, recordUpdateFact } from "../src/receipt-export.ts";
import { effectTest } from "./effect-test.ts";

effectTest("one attempt per report, no old deliveries, local update receipt survives offline", () =>
  Effect.gen(function* () {
    const ctx = yield* Layer.build(
      hostCoreLayer().pipe(Layer.provideMerge(createInMemoryTestLayer().layer)),
    );
    const db = Context.get(ctx, AuthorityDb);
    const run = yield* FiberSet.makeRuntimePromise();
    const host = {
      installId: randomUUID(),
      processSessionId: randomUUID(),
      component: "host",
      lane: "dev",
      version: "dev",
      build: "dev",
      commit: "b".repeat(40),
    } as const;
    const stamps = { host, web: { ...host, component: "web" as const } };
    const received: { event: string; properties: Record<string, unknown> }[] = [];
    let status = 503;
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      received.push(...JSON.parse(Buffer.concat(chunks).toString()).batch);
      if (!status) res.destroy();
      else res.writeHead(status).end("{}");
    });
    yield* Effect.promise(
      () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
        credentialRegistry.release("fixture");
      }),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Local receiver did not start");
    const start = () =>
      createReceiptExport(
        db,
        stamps,
        new PostHog("local-test", { host: `http://127.0.0.1:${address.port}` }),
        run,
      );
    const { kv, hostFact } = peDbSchema;
    const feedbackId = randomUUID();
    const legacy = {
      ns: "agent-feedback",
      key: feedbackId,
      value: JSON.stringify({
        feedbackId,
        at: new Date().toISOString(),
        commit: host.commit,
        version: host.version,
        installId: host.installId,
        threadId: null,
        turnId: null,
        masked: true,
        surface: "old",
        expected: "old",
        observed: "old",
        callerKind: "human",
        harnessProvider: null,
        harnessModel: null,
      }),
    };
    yield* db.tx("test.seed", (tx) => tx.insert(kv).values(legacy).run());
    const before = yield* db.read((tx) => tx.select().from(kv).all());
    const exp = start();
    credentialRegistry.read("fixture", () => "example-service-value");
    const note = {
      comment: "Button clipped: Bearer alpha1 sk-example ghp_fixture example-service-value",
      url: "http://127.0.0.1/fans",
      selector: "button.apply",
      component: "ApplyButton",
      components: ["ApplyButton"],
      html: "<button>Apply</button>",
      rect: { x: 0, y: 0, width: 80, height: 32 },
      viewport: { width: 1280, height: 720, dpr: 1 },
      picture: null,
      picture_error: null,
    };

    yield* Effect.promise(async () => {
      expect((await exp.submitFeedback(note, "mismatch")).delivery).toBe("failed");
      expect(received).toHaveLength(0);
      expect((await exp.submitFeedback(note, "dev")).delivery).toBe("failed");
      status = 0;
      expect((await exp.submitFeedback(note, "dev")).delivery).toBe("uncertain");
      status = 200;
      expect((await exp.submitFeedback(note, "dev")).delivery).toBe("accepted");
      expect(received[2]?.properties).toMatchObject({
        comment: "Button clipped: [redacted] [redacted] [redacted] [redacted]",
        ui_component: "ApplyButton",
        $process_person_profile: false,
      });
      const report = await exp.submitAgentFeedback(
        { surface: "Tool", expected: "ok", observed: "sk-example", refs: ["ghp_fixture"] },
        { kind: "human", via: "cli" },
      );
      expect(report.delivery).toBe("accepted");
      expect(received[3]?.properties).toMatchObject({
        feedback_id: report.feedbackId,
        caller_kind: "human",
        observed: "[redacted]",
        refs: ["[redacted]"],
      });
      status = 503;
      const failure = {
        kind: "settled",
        requestId: randomUUID(),
        version: "0.7.43",
        fromVersion: "0.7.42",
        state: "failed",
        automatic: true,
        failedLeg: "install",
        exitCode: 1603,
      } as const;
      recordUpdateFact(exp, failure);
      await expect.poll(() => received.length).toBe(5);
      await exp.close();
      expect(received[4]?.properties).toMatchObject({
        phase: "failed",
        mode: "automatic",
        failed_leg: "install",
        exit_code: 1603,
        request_id: failure.requestId,
      });
      const next = start();
      recordUpdateFact(next, failure);
      await next.close();
      expect(received).toHaveLength(5);
    });
    expect(yield* db.read((tx) => tx.select().from(kv).all())).toEqual(before);
    const rows = yield* db.read((tx) => tx.select().from(hostFact).all());
    expect(rows.filter((row) => row.payloadJson.includes("update_outcome"))).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("Button clipped");
  }),
);
