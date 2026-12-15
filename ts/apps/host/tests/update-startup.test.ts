import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceFilePath } from "@pe/host-contracts/node/service-credentials";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { receiptBodySchema } from "@pe/host-contracts/agent";
import type { Receipt } from "../src/update-record.ts";
import { BlobStore, RevitFleet, RevitTransport, type RevitRoster } from "@pe/host-core";
import { revitFleetLayer } from "@pe/host-core/fleet";
import { Effect, Layer, Queue, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { DesktopHostConfig, type DesktopHostConfigValue } from "../src/desktop-config.ts";
import { makeDesktopBlobStore } from "../src/local/blob-store.ts";
import { openShellState } from "../src/places.ts";
import { bindShellInventory } from "../src/session-inventory.ts";
import { HostFacts } from "../src/host-facts.ts";
import { openPeDb } from "@pe/host-internal/sqlite";
import { recordRevitConnection } from "../src/update-startup.ts";
import { readUpdateTimings, updateDurations } from "../src/update-timings.ts";
import { settle } from "./effect-test.ts";

test("installed Revit connections persist the first observation of each session", async () => {
  const rootPath = await mkdtemp(join(tmpdir(), "pe-revit-startup-"));
  const serviceName = "pe-revit-startup-test";
  const tree = stateTree(rootPath);
  const config = {
    lane: "installed" as const,
    processId: process.ppid,
    rootPath,
    serviceName,
    stateTree: () => tree,
  };
  const path = `${serviceFilePath(rootPath, serviceName)}.${process.ppid}.revit.json`;
  const readMarker = async () => JSON.parse(await readFile(path, "utf8"));

  recordRevitConnection("first-session", config);
  await expect.poll(readMarker).toMatchObject({ pid: process.ppid });
  const first = await readMarker();
  expect(first).toEqual({
    pid: process.ppid,
    connections: { "first-session": expect.any(String) },
  });
  expect(new Date(first.connections["first-session"]).toISOString()).toBe(
    first.connections["first-session"],
  );

  recordRevitConnection("first-session", config);
  recordRevitConnection("second-session", config);
  await expect.poll(readMarker).toEqual({
    pid: process.ppid,
    connections: { ...first.connections, "second-session": expect.any(String) },
  });
});

test("installed update timings measure a roster session when its SDK ID arrives", async () => {
  const rootPath = await mkdtemp(join(tmpdir(), "pe-revit-timings-"));
  const tree = stateTree(rootPath);
  const serviceName = "pe-revit-timings-test";
  const config: DesktopHostConfigValue = {
    lane: "installed",
    rootPath,
    serviceName,
    stateTree: () => tree,
    processId: process.ppid,
    executablePath: process.execPath,
    sourceRoot: null,
    installedRoot: rootPath,
    buildStamp: null,
    revit: true,
    revitState: { kind: "machine" },
  };
  const hostStartedUtc = new Date().toISOString();
  const requestId = randomUUID();
  const sdkSessionId = `sdk-${requestId}`;
  const session: RevitRoster["sessions"][number] = {
    sessionId: `bridge-${requestId}`,
    sdkSessionId: null,
    process: { id: 1, startUtcUnixMs: Date.parse(hostStartedUtc), instanceId: randomUUID() },
    year: 2026,
    buildStamp: null,
    selector: { lane: "installed", serviceName, sourceRoot: null, installedRoot: rootPath },
  };
  const receipt: Receipt = {
    requestId,
    planId: requestId,
    receiptPath: join(rootPath, `${requestId}.${process.ppid}-1.started.json`),
    state: "ok",
    outcome: { installation: "ok", restoration: "ok", successor: "ok" },
    legs: [],
    readerPath: null,
    reopen: [],
    restartYears: [2026],
    stub: null,
    timings: null,
    timingsStatus: "published",
  };
  await writeFile(
    `${receipt.receiptPath}.timings.json`,
    JSON.stringify({
      requestId,
      timings: [],
      installerActions: [],
      successor: {
        pid: process.ppid,
        instanceId: randomUUID(),
        hostStartedUtc,
        hostStartedTicks: "0",
        frequency: 1000,
        pageRequested: false,
        revitSessions: [sdkSessionId],
      },
    }),
  );
  const serviceFile = serviceFilePath(rootPath, serviceName);
  const at = (offset: number) => new Date(session.process.startUtcUnixMs + offset).toISOString();
  const window = (handoff: number, result: number) => {
    const step = { argument: null, detail: null, exitCode: null, status: "ok" } as const;
    return updateDurations(
      {
        elapsedMs: 5000,
        receipt: {
          ...receipt,
          legs: [
            { ...step, name: "download", observedAtUtc: at(-2000) },
            { ...step, name: "handoff", observedAtUtc: at(handoff) },
            { ...step, name: "install", status: "started", observedAtUtc: at(0) },
            { ...step, name: "install", observedAtUtc: at(result) },
            { ...step, name: "done", observedAtUtc: at(3000) },
          ],
        },
      },
      (r) => readUpdateTimings(r, serviceFile),
    );
  };
  const addInTiming = async () =>
    (await readUpdateTimings(receipt, serviceFile))?.timings.find(
      ({ phase }) => phase === "revit-add-in-ready",
    );

  await settle(
    Effect.gen(function* () {
      const rosters = yield* Queue.unbounded<RevitRoster>();
      yield* Queue.offer(rosters, { sessions: [session], complete: true });
      const fleetLayer = revitFleetLayer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(BlobStore, makeDesktopBlobStore(rootPath)),
            Layer.succeed(RevitTransport, {
              roster: Stream.fromQueue(rosters),
              events: () => Stream.never,
              exchange: () => Effect.die("Startup timings require no Revit operation"),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const fleet = yield* RevitFleet;
        const db = openPeDb(join(rootPath, "pe.db"));
        const facts = new HostFacts(() => db, Date.now);
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await facts.close();
            db.close();
          }),
        );
        const inventory: Parameters<typeof bindShellInventory>[2] = {};
        yield* bindShellInventory(
          fleet,
          openShellState(tree),
          inventory,
          async (_, commit) => {
            commit();
          },
          facts,
        );
        yield* Effect.promise(async () => {
          await expect
            .poll(() => inventory.committed)
            .toMatchObject({
              type: "roster",
              roster: { sessions: [session] },
            });
          // A process start is observable before SDK identity arrives. Boundary ties are ambiguous.
          expect(await window(-1000, 1000)).toMatchObject({
            downloadToHandoffMs: 1000,
            handoffToInstallMs: 1000,
            installWallMs: 1000,
            installResultToDoneMs: 2000,
            revitStartBeforeInstallResult: true,
          });
          for (const [start, end] of [
            [0, 1],
            [-1, 0],
            [-2, -1],
            [1, 2],
            [1, -1],
          ])
            expect(await window(start, end)).not.toHaveProperty("revitStartBeforeInstallResult");
          expect(await addInTiming()).toMatchObject({ detail: sdkSessionId, status: "unobserved" });
        });
        yield* Queue.offer(rosters, { sessions: [{ ...session, sdkSessionId }], complete: true });
        yield* Effect.promise(async () => {
          await expect.poll(addInTiming).toMatchObject({
            detail: sdkSessionId,
            status: "measured",
            observedAtUtc: expect.any(String),
          });
          const counters = await window(-1000, 1000);
          expect(counters.lastRevitAddinReadyMs).toBeGreaterThanOrEqual(0);
          expect(
            receiptBodySchema.parse({ kind: "usage", event: "update_outcome", counters }),
          ).toMatchObject({ counters });
          expect(JSON.stringify(counters)).not.toContain(sdkSessionId);
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(fleetLayer, DesktopHostConfig.layer(config))),
      );
    }),
  );
});
