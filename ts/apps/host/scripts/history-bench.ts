/**
 * Times live reads with off-path `CheckpointHistory.keep()` capture on vs off over real desktop
 * `AuthorityDb` (pe.db WAL) + `BlobStore` (CAS).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { documentKeySchema, type StatelessRead } from "@pe/host-contracts/agent";
import { NO_INPUTS } from "@pe/host-core/selection";
import { CheckpointHistory, FactClock } from "@pe/host-core";
import { checkpointHistoryLayer } from "@pe/host-core/history";
import { workRoutesLayer } from "@pe/host-core/journal";
import { spaceObservationsLayer } from "@pe/host-core/space";
import { Context, Effect, Layer } from "effect";
import { desktopAuthorityDbLayer, desktopBlobStoreLayer } from "../src/local/index.ts";

const { values } = parseArgs({
  options: {
    takings: { type: "string", default: "1000" },
    stream: { type: "string", default: "distinct" },
    dir: {
      type: "string",
      default: join(import.meta.dirname, "../../../../.artifacts/history-bench"),
    },
  },
});

const takings = Number(values.takings);
const snapshotPath = fileURLToPath(
  import.meta.resolve("@pe/ducts-host/tests/native-recordings/driver-ducts.snapshot.walk.json"),
);
const raw = JSON.parse(readFileSync(snapshotPath, "utf8").replace(/^\uFEFF/, "")) as {
  result?: unknown;
};
const snapshot = raw.result ?? raw;
const reading = (i: number) => (values.stream === "repeat" ? snapshot : { seq: i, snapshot });
const live = (i: number) => Effect.sync(() => JSON.parse(JSON.stringify(reading(i))) as unknown);

const bundle = join(values.dir, "history-bench", values.stream);
rmSync(bundle, { recursive: true, force: true });
mkdirSync(bundle, { recursive: true });

const stats = (ms: number[]) => {
  const s = ms.toSorted((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!.toFixed(2);
  return `p50 ${q(0.5)} p95 ${q(0.95)} p99 ${q(0.99)} max ${s.at(-1)!.toFixed(2)}`;
};

const timed = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const start = performance.now();
    yield* effect;
    return performance.now() - start;
  });

const bench = Effect.scoped(
  Effect.gen(function* () {
    const layer = checkpointHistoryLayer.pipe(
      Layer.provideMerge(spaceObservationsLayer),
      Layer.provideMerge(
        Layer.mergeAll(
          desktopAuthorityDbLayer(join(bundle, "pe.db"), { walCheckpointInterval: "250 millis" }),
          desktopBlobStoreLayer(bundle),
          workRoutesLayer,
          FactClock.layer(),
        ),
      ),
    );
    const ctx = yield* Layer.build(layer);
    const history = Context.get(ctx, CheckpointHistory);
    const doc = documentKeySchema.parse("doc:bench");

    const walPath = join(bundle, "pe.db-wal");
    const walSize = () => (existsSync(walPath) ? statSync(walPath).size : 0);
    const window = Math.max(1, Math.floor(takings / 10));
    const loop = monitorEventLoopDelay({ resolution: 1 });
    let off: number[] = [];
    let on: number[] = [];
    let peakWalBytes = 0;

    loop.enable();
    for (let i = 0; i < takings; i++) {
      off.push(yield* timed(live(i)));
      const ms = yield* timed(
        Effect.gen(function* () {
          const val = yield* live(i);
          const answer: StatelessRead = {
            value: val,
            seq: i + 1,
            deps: [],
            ranOn: { kind: "fixture", name: "bench" },
            evaluation: `bench-${i}`,
          };
          yield* history.keep(
            doc,
            { read: "ducts.snapshot", argsKey: "{}", answer, inputs: NO_INPUTS },
            [],
          );
        }),
      );
      on.push(ms);
      yield* Effect.promise(() => new Promise((turn) => setImmediate(turn)));
      if ((i + 1) % window === 0) {
        const wal = walSize();
        if (wal > peakWalBytes) peakWalBytes = wal;
        console.log(
          `[${i + 1 - window}..${i + 1}) off ${stats(off)} | on ${stats(on)} | peakWal ${(peakWalBytes / 1048576).toFixed(2)} MB`,
        );
        off = [];
        on = [];
      }
    }
    const point = yield* history.record(doc, { kind: "captured" });
    loop.disable();
    console.log(
      `event-loop max block ${(loop.max / 1e6).toFixed(1)} ms | peakWal ${(peakWalBytes / 1048576).toFixed(2)} MB | point ${point.id}`,
    );
  }),
);

// effect-edge: cli-main
await Effect.runPromise(bench);
