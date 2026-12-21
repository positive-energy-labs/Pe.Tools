import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { hostname, userInfo } from "node:os";
import { gunzipSync } from "node:zlib";
import { ActionJournal, AuthorityDb, hostCoreLayer } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { Context, Effect, FiberSet, Layer } from "effect";
import { PostHog } from "posthog-node";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { createReceiptExport, recordUpdateFact } from "../src/receipt-export.ts";
import { updateDiagnostic } from "../src/update-timings.ts";
import { standbyDurations } from "../src/update-standby.ts";
import { effectTest } from "./effect-test.ts";

test("time outside standby counts each wake interval and omits ambiguous observations", () => {
  // Relative milliseconds from a field update with a three-millisecond wake.
  const total = 1_200_768;
  const measured = standbyDurations(0, total, [
    [506, 51681],
    [507, 723012],
    [506, 723015],
    [507, 1030779],
  ]);
  expect(measured).toEqual({ standbyMs: 979095, outsideStandbyMs: 221673 });
  expect(
    standbyDurations(0, 100, [
      [42, 10],
      [107, 80],
    ]),
  ).toEqual({ standbyMs: 70, outsideStandbyMs: 30 });
  expect(standbyDurations(0, 100, [])).toEqual({ standbyMs: 0, outsideStandbyMs: 100 });
  expect(standbyDurations(0, 100, [[506, 10]])).toEqual({});
  expect(
    standbyDurations(0, 100, [
      [506, 10],
      [107, 50],
    ]),
  ).toEqual({});
  expect(
    standbyDurations(0, 100, [
      [42, 50],
      [107, 40],
    ]),
  ).toEqual({});
  expect(
    standbyDurations(0, 100, [
      [42, 50],
      [107, 120],
    ]),
  ).toEqual({});
});

test("the two-minute target includes exactly 120 seconds and distinguishes missing totals", () => {
  expect(updateDiagnostic("ok", { durationMs: 120000 })).toEqual({ updateOverBudget: false });
  expect(updateDiagnostic("ok", { durationMs: 120001 }).updateDiagnostic).toBe("slow");
  expect(updateDiagnostic("ok", { filesCopied: 150000 })).toEqual({});
  expect(updateDiagnostic("ok", { installWallMs: 200000 }).updateDiagnostic).toBe("slow");
  expect(updateDiagnostic("ok", { journalSpanMs: 130000 }).updateDiagnostic).toBe("slow");
  expect(updateDiagnostic("failed", {}).updateDiagnostic).toBe("failed");
  expect(updateDiagnostic("warning", { durationMs: 150000 })).toEqual({
    updateDiagnostic: "warning",
    updateOverBudget: true,
  });
});

effectTest(
  "a failed delivery survives an exporter restart and keeps the original request UUID",
  () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(
        hostCoreLayer().pipe(Layer.provideMerge(createInMemoryTestLayer().layer)),
      );
      const db = Context.get(context, AuthorityDb);
      const journal = Context.get(context, ActionJournal);
      const run = yield* FiberSet.makeRuntimePromise();
      const installId = randomUUID();
      const [requestId, later] = [randomUUID(), randomUUID()].sort() as [string, string];
      let rejectFirst = true;
      const stamp = {
        installId,
        processSessionId: randomUUID(),
        lane: "installed",
        component: "host",
        version: "0.7.42",
        build: "a".repeat(12),
        commit: "a".repeat(40),
      } as const;
      const received: Array<{ uuid: string; properties: Record<string, unknown> }> = [];
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const data = JSON.parse((bytes[0] === 31 ? gunzipSync(bytes) : bytes).toString());
        received.push(...(data.batch ?? [data]));
        res.writeHead(rejectFirst && received.at(-1)?.uuid === requestId ? 503 : 200).end("{}");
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
      const open = () =>
        createReceiptExport(
          db,
          journal,
          { host: stamp, web: null },
          0,
          new PostHog("local-test", {
            host: `http://127.0.0.1:${addr.port}`,
            fetchRetryCount: 0,
            flushAt: 1,
          }),
          run,
        );
      const queued = async () =>
        (await run(db.read((tx) => tx.select().from(peDbSchema.kv).all()))).filter(
          (row) => row.ns === "update.pending",
        ).length;
      const failed = {
        kind: "settled",
        requestId,
        state: "failed",
        version: "0.7.43",
        fromVersion: "0.7.42",
        finishedAtUtc: new Date().toISOString(),
        elapsedMs: 38977,
        automatic: true,
        receipt: null,
        detail: "private installer text",
        failedLeg: "install",
        exitCode: 1603,
      } as const;
      yield* Effect.promise(async () => {
        const first = open();
        try {
          recordUpdateFact(first, failed);
          await expect.poll(() => received.length).toBe(1);
        } finally {
          await first.close();
        }
        expect(await queued()).toBe(1);
        const second = open();
        try {
          recordUpdateFact(second, {
            ...failed,
            requestId: later,
            failedLeg: "reopen",
            detail: "C:/Private/Plan.rvt",
          });
          await expect.poll(() => received.some((row) => row.uuid === later)).toBe(true);
          await expect.poll(queued).toBe(1);
          rejectFirst = false;
          recordUpdateFact(second, failed);
          second.wakeUpdateDelivery();
          await expect.poll(queued).toBe(0);
        } finally {
          await second.close();
        }
        expect(received.map((row) => row.uuid)).toEqual([requestId, requestId, later, requestId]);
        for (const { properties, uuid } of received) {
          expect(properties).toMatchObject({
            install_id: installId,
            machine_name: hostname(),
            windows_user: userInfo().username,
            update_diagnostic: "failed",
            update_over_budget: false,
            exit_code: 1603,
            failed_leg: uuid === later ? "reopen" : "install",
            request_id: uuid,
            $process_person_profile: true,
          });
          expect(JSON.stringify(properties)).not.toContain(failed.detail);
          expect(JSON.stringify(properties)).not.toContain("Plan.rvt");
        }
      });
    }),
);
