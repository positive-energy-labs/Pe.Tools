import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CacheDb, sha256Hex } from "@pe/host-core";
import { makeHeavyReadCache } from "@pe/host-core/cache";
import { Effect, Layer } from "effect";
import { desktopCacheDbLayer } from "../src/local/cache-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { makeScheduleHeavyStore } from "../src/heavy-read-stores.ts";
import { scheduleReadingSchema } from "../src/reads/schedule-data.ts";

export function reading(n: number) {
  return scheduleReadingSchema.parse({
    id: sha256Hex(String(n)),
    workspaceId: "sheet",
    document: "doc:a1b2c3d4e5f60718",
    capturedAt: new Date(1000 + n).toISOString(),
    process: { pid: 1, processStartUtc: new Date(0).toISOString(), executable: "Revit.exe" },
    snapshot: { scheduleId: n, scheduleName: "grid", columns: [], rows: [] },
  });
}

export function withStore<A>(
  root: string,
  run: (store: ReturnType<typeof makeScheduleHeavyStore>) => Promise<A> | Effect.Effect<A, unknown>,
  interrupt = false,
) {
  const db = desktopCacheDbLayer(join(root, "cache.db"));
  const writer = Layer.effect(
    CacheDb,
    Effect.map(CacheDb, (inner) =>
      CacheDb.of({
        ...inner,
        tx: (label, fn) =>
          inner.tx(label, (tx) => {
            const result = fn(tx);
            // The real index writes ran, but BEGIN IMMEDIATE still owns the transaction.
            if (label === "heavy-cache.put") {
              writeFileSync(join(root, "before-commit"), "999");
              process.kill(process.pid, "SIGKILL");
            }
            return result;
          }),
      }),
    ),
  ).pipe(Layer.provide(db));
  // effect-edge: island, phase 5
  return Effect.runPromise(
    makeHeavyReadCache.pipe(
      Effect.flatMap((cache) => {
        const result = run(makeScheduleHeavyStore(cache));
        return result instanceof Promise ? Effect.promise(() => result) : result;
      }),
      Effect.provide(
        Layer.merge(interrupt ? writer : db, desktopBlobStoreLayer(join(root, "blobs"))),
      ),
    ),
  );
}

if (process.argv[2] === "--interrupt-cache") {
  // Static imports have settled here, so a missing `loaded` marker means the child died loading.
  writeFileSync(join(process.argv[3]!, "loaded"), "");
  await withStore(process.argv[3]!, (store) => store.saveSchedule(reading(999)), true);
}
