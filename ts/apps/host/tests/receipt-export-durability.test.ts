import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { AuthorityDb, HostConfig, HostFactStart } from "@pe/host-core";
import { closeSharedPeDb, openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { Context, Effect, FiberSet, Layer, type Scope } from "effect";
import { PostHog } from "posthog-node";
import { expect } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { ActivityHistory } from "../src/activity.ts";
import { DesktopHostConfig, resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import {
  acceptNativeProducer,
  activityExportPath,
  createReceiptExport,
  ReceiptExport,
  recordUpdateFact,
  writeActivityExport,
} from "../src/receipt-export.ts";
import { validateReceipt, type Receipt } from "../src/update-record.ts";
import { effectTest } from "./effect-test.ts";

type WireEvent = {
  event: string;
  uuid?: string;
  distinct_id?: string;
  properties: Record<string, unknown>;
};

async function startLoopbackCollector(
  decide: (event: WireEvent, count: number) => "ok" | "503" | "500" | "drop",
) {
  const received: WireEvent[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bytes = Buffer.concat(chunks);
    const data = JSON.parse((bytes[0] === 31 ? gunzipSync(bytes) : bytes).toString("utf8"));
    const batch: WireEvent[] = data.batch ?? [data];
    received.push(...batch);
    const verdict = decide(batch.at(-1)!, received.length);
    if (verdict === "drop") {
      res.destroy();
      return;
    }
    res.writeHead(verdict === "ok" ? 200 : Number(verdict)).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Loopback collector failed to bind");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const makeStamp = (
  installId: string,
  component: "host" | "web" = "host",
  lane: "installed" | "dev" = "installed",
) => ({
  installId,
  processSessionId: randomUUID(),
  component,
  lane,
  version: "0.7.43",
  build: "a".repeat(12),
  commit: "b".repeat(40),
});

const withFileDb = <A, E>(
  dbPath: string,
  body: (
    db: AuthorityDb["Service"],
    run: <R, Err>(e: Effect.Effect<R, Err>) => Promise<R>,
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(
        desktopAuthorityDbLayer(dbPath, { walCheckpointInterval: null }),
      );
      const run = yield* FiberSet.makeRuntimePromise();
      return yield* body(Context.get(ctx, AuthorityDb), run);
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => closeSharedPeDb(dbPath))));

effectTest(
  "file-backed SQLite durable outbox survives 503, lost-ack, reopen, cross-install isolation and masks secrets",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pe-receipt-durable-"));
      const dbPath = join(root, "pe.db");
      const installA = randomUUID();
      const installB = randomUUID();
      const updateRequestId = randomUUID();
      const plantedSecret = "sk-ant-synthetic999999abcdef";
      const rawThread = "local-thread-secret-42";
      const rawTurn = "local-turn-secret-7";

      let failCollector = true;
      const collector = yield* Effect.promise(() =>
        startLoopbackCollector((ev) => {
          if (!failCollector) return "ok";
          return ev.event === "agent_feedback" ? "drop" : "503";
        }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await collector.close();
          rmSync(root, { recursive: true, force: true });
        }),
      );

      const posthog = () =>
        new PostHog("local-test-key", {
          host: collector.url,
          fetchRetryCount: 0,
          flushAt: 1,
          requestTimeout: 1000,
        });

      const receipt: Receipt = validateReceipt(
        {
          requestId: updateRequestId,
          planId: updateRequestId,
          receiptPath: join(root, `${updateRequestId}.100-1.started.json`),
          state: "failed",
          outcome: { installation: "failed", restoration: "none", successor: "none" },
          legs: [
            {
              name: "download",
              status: "ok",
              observedAtUtc: "2026-12-21T10:00:00.000Z",
              argument: null,
              detail: null,
              exitCode: null,
            },
            {
              name: "handoff",
              status: "ok",
              observedAtUtc: "2026-12-21T10:00:02.000Z",
              argument: null,
              detail: null,
              exitCode: null,
            },
            {
              name: "install",
              status: "started",
              observedAtUtc: "2026-12-21T10:00:03.000Z",
              argument: null,
              detail: null,
              exitCode: null,
            },
            {
              name: "install",
              status: "failed",
              observedAtUtc: "2026-12-21T10:00:09.000Z",
              argument: null,
              detail: null,
              exitCode: 1603,
            },
            {
              name: "failure",
              status: "failed",
              observedAtUtc: "2026-12-21T10:00:10.000Z",
              argument: null,
              detail: null,
              exitCode: 1603,
            },
          ],
          readerPath: null,
          reopen: [],
          restartYears: [],
          stub: null,
          timings: {
            phases: [
              {
                phase: "download",
                status: "measured",
                durationMs: 1200,
                detail: null,
                observedAtUtc: "2026-12-21T10:00:00.000Z",
                fileCount: null,
              },
              {
                phase: "windows-installer",
                status: "failed",
                durationMs: 6000,
                detail: null,
                observedAtUtc: "2026-12-21T10:00:09.000Z",
                fileCount: null,
              },
            ],
            installerActions: [{ name: "InstallValidate", durationMs: 420 }],
            successor: null,
          },
          timingsStatus: "published",
        },
        updateRequestId,
        updateRequestId,
      );

      let agentFeedbackId = "";
      // 1. Session 1: write update diagnostic + agent feedback while collector fails (503 / dropped ack).
      yield* withFileDb(dbPath, (db, run) =>
        Effect.promise(async () => {
          const exp = createReceiptExport(
            db,
            { host: makeStamp(installA), web: null },
            0,
            posthog(),
            run,
          );
          try {
            recordUpdateFact(exp, {
              kind: "settled",
              requestId: updateRequestId,
              state: "failed",
              version: "0.7.44",
              fromVersion: "0.7.43",
              elapsedMs: 10_000,
              automatic: true,
              receipt,
              detail: "C:/Private/customer-project.rvt",
              failedLeg: "install",
              exitCode: 1603,
            });
            ({ feedbackId: agentFeedbackId } = await exp.submitAgentFeedback(
              {
                surface: "pea",
                expected: "clean retry",
                observed: `leaked ${plantedSecret}`,
                refs: [],
              },
              "pea",
              rawThread,
              { turnId: rawTurn, provider: "google", model: "gemini" },
            ));
            await expect.poll(() => collector.received.length).toBeGreaterThanOrEqual(2);
          } finally {
            await exp.close();
          }
        }),
      );

      // 2. Session 2 (different installB): must NEVER export installA's agent feedback.
      failCollector = false;
      const beforeInstallB = collector.received.length;
      yield* withFileDb(dbPath, (db, run) =>
        Effect.promise(async () => {
          // Use dev lane on installB so installA's update.pending is untouched while agent-feedback is scanned.
          const exp = createReceiptExport(
            db,
            { host: makeStamp(installB, "host", "dev"), web: null },
            0,
            posthog(),
            run,
          );
          try {
            exp.wakeUpdateDelivery();
            await exp.close();
          } finally {
            await exp.close();
          }
        }),
      );
      expect(collector.received.length).toBe(beforeInstallB);

      // 3. Session 3 (installA reopen): collector now answers 200 -> replays BOTH with exact original UUIDs.
      const beforeReplay = collector.received.length;
      yield* withFileDb(dbPath, (db, run) =>
        Effect.promise(async () => {
          const exp = createReceiptExport(
            db,
            { host: makeStamp(installA), web: null },
            0,
            posthog(),
            run,
          );
          try {
            exp.wakeUpdateDelivery();
            await expect.poll(() => collector.received.slice(beforeReplay).length).toBe(2);
          } finally {
            await exp.close();
          }
          // Pending update cleared and agent-feedback marked delivered in file-backed SQLite.
          const kvRows = await run(db.read((tx) => tx.select().from(peDbSchema.kv).all()));
          expect(kvRows.filter((r) => r.ns === "update.pending")).toHaveLength(0);
          expect(
            kvRows.some((r) => r.ns === "agent-feedback.delivered" && r.key === agentFeedbackId),
          ).toBe(true);
        }),
      );

      const replayed = collector.received.slice(beforeReplay);
      const updateEvent = replayed.find((e) => e.event === "update_outcome")!;
      const agentEvent = replayed.find((e) => e.event === "agent_feedback")!;
      expect(updateEvent.uuid).toBe(updateRequestId);
      expect(updateEvent.properties).toMatchObject({
        install_id: installA,
        download_ms: 1200,
        failed_install_ms: 6000,
        install_validate_ms: 420,
        download_to_handoff_ms: 2000,
        handoff_to_install_ms: 1000,
        install_wall_ms: 6000,
        failed_leg: "install",
        exit_code: 1603,
        update_diagnostic: "failed",
        update_over_budget: false,
      });
      expect(JSON.stringify(updateEvent)).not.toContain("customer-project.rvt");

      expect(agentEvent.uuid).toBe(agentFeedbackId);
      expect(agentEvent.properties).toMatchObject({
        install_id: installA,
        feedback_id: agentFeedbackId,
        observed: "leaked [redacted]",
        caller_kind: "pea",
      });
      expect(agentEvent.properties.thread_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(agentEvent.properties.turn_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.stringify(agentEvent)).not.toContain(plantedSecret);
      expect(JSON.stringify(agentEvent)).not.toContain(rawThread);
      expect(JSON.stringify(agentEvent)).not.toContain(rawTurn);

      // 4. Session 4 (reopen after delivery): zero duplicate deliveries.
      const beforeFinal = collector.received.length;
      yield* withFileDb(dbPath, (db, run) =>
        Effect.promise(async () => {
          const exp = createReceiptExport(
            db,
            { host: makeStamp(installA), web: null },
            0,
            posthog(),
            run,
          );
          try {
            exp.wakeUpdateDelivery();
          } finally {
            await exp.close();
          }
        }),
      );
      expect(collector.received.length).toBe(beforeFinal);
    }),
);

effectTest(
  "manual feedback reports truthful failed, uncertain and accepted states with lost-ack idempotence",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pe-feedback-states-"));
      const dbPath = join(root, "pe.db");
      const installId = randomUUID();
      const webStamp = makeStamp(installId, "web", "installed");
      let verdict: "500" | "drop" | "ok" = "500";
      const collector = yield* Effect.promise(() => startLoopbackCollector(() => verdict));
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await collector.close();
          rmSync(root, { recursive: true, force: true });
        }),
      );

      yield* withFileDb(dbPath, (db, run) =>
        Effect.promise(async () => {
          const exp = createReceiptExport(
            db,
            { host: makeStamp(installId), web: webStamp },
            0,
            new PostHog("local-test-key", {
              host: collector.url,
              fetchRetryCount: 0,
              flushAt: 1,
              requestTimeout: 1000,
            }),
            run,
          );
          try {
            const note = {
              comment: "Button label clipped",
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
            // Mismatched browser build keeps note locally and reports failed.
            const badBuild = await exp.submitFeedback(note, "wrong-build");
            expect(badBuild.delivery).toBe("failed");

            // HTTP 500 refusal reports failed and keeps note retryable.
            verdict = "500";
            const refused = await exp.submitFeedback(note, webStamp.build);
            expect(refused.delivery).toBe("failed");

            // Socket drop (lost ack) reports uncertain without marking delivered.
            verdict = "drop";
            const uncertain = await exp.deliverFeedback(refused.feedbackId);
            expect(uncertain?.delivery).toBe("uncertain");

            // Retry after collector recovers: accepts with exact same UUID.
            verdict = "ok";
            const accepted = await exp.deliverFeedback(refused.feedbackId);
            expect(accepted).toEqual({ feedbackId: refused.feedbackId, delivery: "accepted" });

            // Subsequent deliver is a no-op (zero extra HTTP sends).
            const countAfterAccept = collector.received.length;
            expect(await exp.deliverFeedback(refused.feedbackId)).toEqual({
              feedbackId: refused.feedbackId,
              delivery: "accepted",
            });
            expect(collector.received.length).toBe(countAfterAccept);
            expect(collector.received.every((e) => e.uuid === refused.feedbackId)).toBe(true);
            expect(await exp.deliverFeedback(randomUUID())).toBeNull();
          } finally {
            await exp.close();
          }
        }),
      );
    }),
);

effectTest(
  "direct SQLite requestJoin resolves native parent caller, and offline layer flushes private activity on shutdown",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pe-receipt-join-activity-"));
      const dbPath = join(root, "pe.db");
      const installId = randomUUID();
      const actionId = randomUUID();
      const attemptId = randomUUID();
      const collector = yield* Effect.promise(() => startLoopbackCollector(() => "ok"));
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await collector.close();
          rmSync(root, { recursive: true, force: true });
        }),
      );

      // Seed command + opAttempt directly in file-backed SQLite, close, then reopen and join.
      const seeded = openPeDb(dbPath);
      try {
        const now = Date.now();
        seeded.transaction("seed.join", (tx) => {
          tx.insert(peDbSchema.command)
            .values({
              id: actionId,
              receiptId: actionId,
              revision: 1,
              key: "host.ops.catalog",
              intentSha: "c".repeat(64),
              runRef: "thr-9:turn-3",
              state: "running",
              dispatchedMs: now,
              receiptJson: JSON.stringify({
                id: actionId,
                caller: {
                  kind: "pea",
                  context: "ctx-1",
                  thread: "thr-9",
                  run: { thread: "thr-9", turn: "turn-3", attempt: "1" },
                },
              }),
              firstSeq: 1,
              createdMs: now,
              updatedMs: now,
            })
            .run();
          tx.insert(peDbSchema.opAttempt)
            .values({
              commandId: actionId,
              id: attemptId,
              ord: 0,
              kind: "native",
              opKey: "host.ops.catalog",
              incarnation: "inc-1",
              openFence: null,
              state: "dispatched",
              dispatchedMs: now,
              evidenceSha: null,
            })
            .run();
        });
      } finally {
        seeded.close();
      }

      yield* withFileDb(dbPath, (db, run) =>
        Effect.gen(function* () {
          const hostStamp = makeStamp(installId);
          const exp = createReceiptExport(
            db,
            { host: hostStamp, web: null },
            0,
            new PostHog("local-test-key", {
              host: collector.url,
              fetchRetryCount: 0,
              flushAt: 1,
            }),
            run,
          );
          yield* Effect.addFinalizer(() => Effect.promise(exp.close));
          // Unknown attempt falls back to requestId only.
          const unknownReq = randomUUID();
          expect(yield* exp.requestJoin(unknownReq)).toEqual({ requestId: unknownReq });

          // Verified attempt resolves opaque parent join via SQLite without journal.read.
          yield* acceptNativeProducer(exp, {
            connection: {
              processId: 404,
              processStartUtcUnixMs: 1_700_000_000_000,
              lane: "installed",
              buildStamp: hostStamp.build,
            },
            fact: {
              schema: 1,
              id: randomUUID(),
              at: new Date().toISOString(),
              join: { requestId: attemptId },
              emitter: {
                version: hostStamp.version,
                build: hostStamp.build,
                commit: hostStamp.commit,
              },
              body: {
                kind: "usage",
                event: "revit_closing",
                counters: { revitVersion: "2026" },
              },
            },
          });
          // Retired `turn` body never exports remotely.
          yield* exp.recordEffect({ kind: "turn", phase: "finished", durationMs: 50 });
          yield* Effect.promise(async () => {
            await expect.poll(() => collector.received.length).toBe(1);
          });
          expect(collector.received[0]?.event).toBe("revit_closing");
          expect(collector.received[0]?.properties).toMatchObject({
            request_id: attemptId,
            parent_request_id: yield* exp.opaqueId("action-request", actionId),
            action_id: yield* exp.opaqueId("action", actionId),
            thread_id: yield* exp.opaqueId("thread", "thr-9"),
            turn_id: yield* exp.opaqueId("turn", "thr-9:turn-3"),
          });
          expect(JSON.stringify(collector.received)).not.toContain("thr-9");
          expect(JSON.stringify(collector.received)).not.toContain("turn-3");
        }),
      );

      // Offline ReceiptExport.layer flushes private activity (including titles) on shutdown and skips unchanged rewrites.
      const actRoot = join(root, "offline-home");
      const actDbPath = join(actRoot, "pe.db");
      const actFile = activityExportPath(actRoot);
      const privateTitle = "Offline Confidential Hospital MEP — Floor 4";
      const peDb = openPeDb(actDbPath);
      const history = new ActivityHistory(peDb);
      const baseAt = 1_800_000_000_000;
      const sid = randomUUID();
      history.line(
        JSON.stringify({
          source: "tray",
          session: sid,
          sequence: 1,
          at: baseAt,
          event: {
            kind: "foreground",
            app: "Revit",
            pid: 77,
            processStartMs: baseAt - 1000,
            title: privateTitle,
            lastInputMs: baseAt,
          },
        }),
      );
      peDb.close();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const desktopConfig = {
            ...resolveDesktopHostConfig(["--no-revit"]),
            rootPath: actRoot,
            stateTree: () => stateTree(actRoot),
            buildStamp: "dev",
          };
          const layer = ReceiptExport.layer({ host: null, web: null }).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                desktopAuthorityDbLayer(actDbPath, { walCheckpointInterval: null }),
                DesktopHostConfig.layer(desktopConfig),
                Layer.succeed(HostConfig, {
                  lane: "dev",
                  buildStamp: "dev",
                  serviceName: desktopConfig.serviceName,
                  revit: false,
                }),
                Layer.succeed(HostFactStart, 0),
              ),
            ),
          );
          const ctx = yield* Layer.build(layer);
          const db = Context.get(ctx, AuthorityDb);
          const firstText = yield* writeActivityExport(db, actFile);
          const firstMtime = statSync(actFile).mtimeMs;
          // Unchanged content with previous signature skips disk write.
          const sameText = yield* writeActivityExport(db, actFile, firstText);
          expect(sameText).toBe(firstText);
          expect(statSync(actFile).mtimeMs).toBe(firstMtime);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => closeSharedPeDb(actDbPath))));

      expect(existsSync(actFile)).toBe(true);
      expect(readFileSync(actFile, "utf8")).toContain(privateTitle);
    }),
);
