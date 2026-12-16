import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CacheBlobStore, CacheDb, sha256Hex } from "@pe/host-core";
import { makeHeavyReadCache } from "@pe/host-core/cache";
import { Effect, Layer } from "effect";
import { desktopCacheDbLayer } from "../src/local/cache-db.ts";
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
  run: (store: ReturnType<typeof makeScheduleHeavyStore>) => Promise<A>,
  interrupt = false,
) {
  const db = desktopCacheDbLayer(join(root, "cache.db"), root);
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
  ).pipe(
    Layer.provide(db),
    Layer.merge(
      Layer.effect(
        CacheBlobStore,
        Effect.map(CacheBlobStore, (pool) => pool),
      ),
    ),
    Layer.provide(db),
  );
  // effect-edge: island, phase 5
  return Effect.runPromise(
    makeHeavyReadCache.pipe(
      Effect.flatMap((cache) => Effect.promise(() => run(makeScheduleHeavyStore(cache)))),
      Effect.provide(interrupt ? writer : db),
    ),
  );
}

if (process.argv[2] === "--interrupt-cache") {
  await withStore(process.argv[3]!, (store) => store.saveSchedule(reading(999)), true);
}
