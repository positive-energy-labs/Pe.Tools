import { FamiliesReader, type FamiliesReaderPorts } from "@pe/families/host";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import { CacheDb, type CoreDb } from "@pe/host-core";
import { cacheKv } from "@pe/host-core/cache";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { freemem } from "node:os";
import { join } from "node:path";
import { adaptiveWork } from "./adaptive-work.ts";
import { DesktopHostConfig } from "./desktop-config.ts";
import { fleetResolveSession, fleetRosterRow, readFleet } from "./fleet-helpers.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import { findPeProduct, RevitOperatorClient } from "./local/index.ts";
import { resolveSessionLaunchSpec } from "./local/installed-app.ts";
import { PE_TOOLS_PRODUCT_ID } from "./local/revit-transport.ts";

export const familiesReaderLayer = FamiliesReader.layer(
  Effect.gen(function* () {
    const config = yield* DesktopHostConfig;
    const cacheDb = yield* CacheDb;
    const operator = yield* RevitOperatorClient;
    const scratch = productScratchPath(config.rootPath);
    const timingKey = { ns: "families", key: "read-costs" };
    const readCosts = (db: CoreDb) =>
      db
        .select({ value: cacheKv.value })
        .from(cacheKv)
        .where(and(eq(cacheKv.ns, timingKey.ns), eq(cacheKv.key, timingKey.key)))
        .get()?.value;
    const workerPipes = new Map<string, string>();
    const workerProcesses = new Map<
      string,
      {
        readonly pid: number;
        readonly startTimeUtcTicks: string;
        readonly executablePath?: string | null;
      }
    >();

    return {
      store: makeFamiliesHeavyStore,
      documentRow: fleetRosterRow,
      readNative: readFleet,
      workerDocument: (fleet, sdkSession, openId) =>
        fleetResolveSession(fleet, { session: { id: sdkSession } }).pipe(
          Effect.map((attached) => {
            const matches = attached.documents.filter((doc) => doc.act.fence.openId === openId);
            const match = matches.length === 1 ? matches[0] : undefined;
            return match
              ? { session: attached.sessionId, key: match.act.key, fence: match.act.fence }
              : undefined;
          }),
          Effect.orElseSucceed(() => undefined),
        ),
      worker: {
        start: ({ id, year }) =>
          Effect.tryPromise({
            try: async (signal) => {
              const launchSpec = resolveSessionLaunchSpec(config, year);
              const startReq = {
                revitMajorYear: year,
                launchId: id,
                background: true,
                snapshot: config.lane === "dev",
                ...(launchSpec.projectPaths?.length
                  ? { projectPaths: [...launchSpec.projectPaths] }
                  : {}),
                ...(launchSpec.products?.length ? { products: [...launchSpec.products] } : {}),
              };
              await operator.planSession(startReq, signal);
              const started = await operator.startSession(startReq, signal);
              const pipeName =
                findPeProduct(started.session)?.pipeName ??
                started.readyReceipts[0]?.pipeName ??
                started.session.products[0]?.pipeName ??
                null;
              if (pipeName) workerPipes.set(id, pipeName);
              if (started.session.process) {
                workerProcesses.set(id, {
                  pid: started.session.process.pid,
                  startTimeUtcTicks: started.session.process.startTimeUtcTicks,
                  executablePath: started.session.process.executablePath,
                });
              }
              return { ready: Boolean(pipeName) };
            },
            catch: (error) => (error instanceof Error ? error : Error(String(error))),
          }),
        open: ({ id, path }) =>
          Effect.tryPromise({
            try: async (signal) => {
              let pipeName = workerPipes.get(id) ?? null;
              if (!pipeName) {
                const status = await operator.getSessionStatus(id, undefined, signal);
                pipeName = findPeProduct(status)?.pipeName ?? null;
              }
              if (!pipeName) throw new Error(`Worker '${id}' has no ready pipe.`);
              const opened = await operator.forPipe(pipeName, PE_TOOLS_PRODUCT_ID).openDocument(
                {
                  path,
                  detachFromCentral: true,
                  windowMode: "headless",
                  linksPolicy: "allow",
                },
                { requestId: crypto.randomUUID(), signal },
              );
              return { openId: String(opened.fence.openSequence) };
            },
            catch: (error) => (error instanceof Error ? error : Error(String(error))),
          }),
        stop: ({ id }) =>
          Effect.tryPromise({
            try: async (signal) => {
              let result;
              try {
                result = await operator.stopSession(
                  { launchId: id, unsavedPolicy: "discard", force: true },
                  signal,
                );
              } catch (stopError) {
                let proc = workerProcesses.get(id);
                if (!proc) {
                  const status = await operator
                    .getSessionStatus(id, undefined, signal)
                    .catch(() => null);
                  if (status?.process) {
                    proc = {
                      pid: status.process.pid,
                      startTimeUtcTicks: status.process.startTimeUtcTicks,
                      executablePath: status.process.executablePath,
                    };
                  }
                }
                if (proc) {
                  const verified = await operator.verifyProcess(
                    {
                      pid: proc.pid,
                      expectedStartTimeUtcTicks: proc.startTimeUtcTicks,
                      expectedExecutablePath: proc.executablePath ?? null,
                    },
                    signal,
                  );
                  if (!verified.alive || !verified.matched) {
                    workerPipes.delete(id);
                    workerProcesses.delete(id);
                    return;
                  }
                }
                throw stopError;
              }
              if (result.processStop.confirmedDead !== true) {
                throw new Error(`Worker '${id}' teardown did not confirm process exit.`);
              }
              workerPipes.delete(id);
              workerProcesses.delete(id);
            },
            catch: (error) => (error instanceof Error ? error : Error(String(error))),
          }),
      },
      scratch: async () => {
        await mkdir(scratch, { recursive: true });
        const folder = await mkdtemp(join(scratch, "families-"));
        return {
          copy: async (source, workerId) => {
            const file = join(folder, `${workerId}.rvt`);
            await copyFile(source, file);
            return file;
          },
          remove: () => rm(folder, { recursive: true, force: true }),
        };
      },
      canStartWorker: () => freemem() > 5 * 1024 ** 3,
      schedule: adaptiveWork,
      costs: {
        read: cacheDb.read(readCosts),
        update: (change) =>
          cacheDb.tx("families.read-costs", (tx) => {
            const value = change(readCosts(tx));
            tx.insert(cacheKv)
              .values({ ...timingKey, value })
              .onConflictDoUpdate({ target: [cacheKv.ns, cacheKv.key], set: { value } })
              .returning({ key: cacheKv.key })
              .get();
          }),
      },
    } satisfies FamiliesReaderPorts;
  }),
);
