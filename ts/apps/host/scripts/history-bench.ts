/** Times one live read with History capture off vs on (ADR 0066 falsifier: MAP.md `wb-history-bench`).
 * Capture goes through the production writer (`openRecordingWriter`: cache.db WAL + CAS) and the
 * production wrapper (`captured`), keeping the same publication taking `History.keep` appends.
 * The reading is the real recorded Revit snapshot `driver-ducts.snapshot.walk.json` (91 KB).
 *
 *   node --import jiti/register scripts/history-bench.ts [--takings 10000] [--stream distinct|repeat]
 *     [--max-bytes 268435456] [--dir <ext4 dir>]
 *
 * `distinct` changes the reading every time (a new CAS blob per taking); `repeat` keeps one reading.
 * Prints per-window p50/p95/p99/max for the live read alone and for the captured read, the event
 * loop's max block, and where capture stopped. Exits 0; the verdict is the numbers. */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Effect, Schema } from "effect";
import { captured } from "@pe/host-internal/input-recording";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { nativeCatalogIdentity, openRecordingWriter } from "../src/native-recording.ts";

const { values } = parseArgs({
  options: {
    takings: { type: "string", default: "10000" },
    stream: { type: "string", default: "distinct" },
    "max-bytes": { type: "string", default: String(256 * 1024 * 1024) },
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
const raw = JSON.parse(readFileSync(snapshotPath, "utf8").replace(/^﻿/, ""));
const snapshot = Schema.decodeUnknownSync(Schema.Json)(raw.result ?? raw);
const reading = (i: number) =>
  values.stream === "repeat" ? snapshot : ({ seq: i, snapshot } as Schema.Json);
// The live read: decode the recorded reading as the native lane does with its wire body.
const live = (i: number) =>
  Effect.sync(() => JSON.parse(JSON.stringify(reading(i))) as Schema.Json);

const storage = stateTree(values.dir).directory("history-bench", values.stream);
const bundle = storage.path;
rmSync(bundle, { recursive: true, force: true });
mkdirSync(bundle, { recursive: true });
// Production bounds (host-program.ts hostInputs) unless --max-bytes widens them to see growth.
const bounds = { maxBytes: Number(values["max-bytes"]), maxTakings: 10_000 };
const stats = (ms: number[]) => {
  const s = ms.toSorted((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!.toFixed(2);
  return `p50 ${q(0.5)} p95 ${q(0.95)} p99 ${q(0.99)} max ${s.at(-1)!.toFixed(2)}`;
};
/** Wall time of one effect, in ms. */
const timed = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const start = performance.now();
    yield* effect;
    return performance.now() - start;
  });

const bench = Effect.gen(function* () {
  const writer = yield* openRecordingWriter(
    storage,
    { build: "bench", catalog: nativeCatalogIdentity() },
    bounds,
  );
  const walPath = join(bundle, "cache.db-wal");
  const walSize = () => (existsSync(walPath) ? statSync(walPath).size : 0);
  const window = Math.max(1, Math.floor(takings / 10));
  const loop = monitorEventLoopDelay({ resolution: 1 });
  let off: number[] = [];
  let on: number[] = [];
  let stalls = 0;
  let peakWalBytes = 0;
  const sampleWal = () => {
    const bytes = walSize();
    if (bytes > peakWalBytes) peakWalBytes = bytes;
  };
  console.log(
    `stream=${values.stream} takings=${takings} maxBytes=${bounds.maxBytes} bundle=${bundle}`,
  );
  loop.enable();
  for (let i = 0; i < takings; i++) {
    off.push(yield* timed(live(i)));
    const ms = yield* timed(
      captured(writer, "history.bench", live(i), (exit) =>
        Effect.succeed(
          exit._tag === "Success"
            ? {
                input: {
                  input: { kind: "publication", key: "ducts.snapshot" },
                  scope: "bench",
                  outputVersion: "publication-1",
                },
                outcome: { kind: "observed", value: exit.value },
              }
            : null,
        ),
      ),
    );
    on.push(ms);
    if (ms > 50) stalls++;
    // Let the loop turn so its delay histogram samples the block.
    yield* Effect.promise(() => new Promise((turn) => setImmediate(turn)));
    if ((i & 31) === 31) sampleWal();
    if ((i + 1) % window === 0) {
      sampleWal();
      console.log(
        `[${i + 1 - window}..${i + 1}) off ${stats(off)} | on ${stats(on)} | kept ${writer.takingCursor()} | peakWal ${(peakWalBytes / 1048576).toFixed(2)} MB`,
      );
      off = [];
      on = [];
    }
  }
  const drainStart = performance.now();
  yield* writer.flush;
  const drainMs = performance.now() - drainStart;
  sampleWal();
  const kept = writer.takingCursor();
  const stopped = writer.truncation;
  loop.disable();
  const closeStart = performance.now();
  yield* writer.close;
  const closeMs = performance.now() - closeStart;
  console.log(
    `stalls>50ms ${stalls} | event-loop max block ${(loop.max / 1e6).toFixed(1)} ms | peakWal ${(peakWalBytes / 1048576).toFixed(2)} MB | drain ${drainMs.toFixed(1)} ms | close ${closeMs.toFixed(1)} ms | kept ${kept} | stopped ${JSON.stringify(stopped)}`,
  );
});

// effect-edge: cli-main
await Effect.runPromise(bench);
