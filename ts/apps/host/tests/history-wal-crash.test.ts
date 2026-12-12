import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { documentKeySchema, type DocumentKey, type StatelessRead } from "@pe/host-contracts/agent";
import { BlobStore, CheckpointHistory, HeavyReadCache, sha256Hex } from "@pe/host-core";
import {
  HEAVY_READ_KINDS,
  cacheKey,
  heavyReadCacheLayer,
  jsonCacheCodec,
} from "@pe/host-core/cache";
import { checkpointHistoryLayer } from "@pe/host-core/history";
import { createCasStore } from "@pe/host-internal/cas";
import { openPeDb } from "@pe/host-internal/sqlite";
import { Context, Effect, Layer, Option } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import {
  desktopAuthorityDbLayer,
  desktopBlobStoreLayer,
  desktopCacheDbLayer,
} from "../src/local/index.ts";
import { settle } from "./effect-test.ts";

const hostDir = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Stated upper bound for pe.db-wal during sustained checkpoint capture. */
const WAL_BOUND_BYTES = 16 * 1024 * 1024;

const fileSize = (filePath: string): number => (existsSync(filePath) ? statSync(filePath).size : 0);
const makeTempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const docKey = (name: string): DocumentKey => documentKeySchema.parse(`doc:${name}`);

const makeAnswer = (value: unknown, seq: number, evaluation: string): StatelessRead => ({
  value,
  seq,
  deps: [],
  ranOn: { kind: "fixture", name: "wal-crash" },
  evaluation,
});

const desktopServicesLayer = (dir: string, walCheckpointInterval?: `${number} millis` | null) => {
  const dbPath = join(dir, "pe.db");
  const cachePath = join(dir, "cache.db");
  const base = Layer.mergeAll(
    desktopAuthorityDbLayer(dbPath, {
      ...(walCheckpointInterval !== undefined ? { walCheckpointInterval } : {}),
    }),
    desktopCacheDbLayer(cachePath),
    desktopBlobStoreLayer(dir),
  );
  return Layer.mergeAll(heavyReadCacheLayer, checkpointHistoryLayer).pipe(Layer.provideMerge(base));
};

describe("CheckpointHistory & HeavyReadCache WAL bound and torn-blob crash safety (BACKLOG H1)", () => {
  test("bounded off-path checkpoint keeps pe.db-wal under 16 MiB across sustained captures", async () => {
    const root = makeTempDir("pe-history-wal-bound-");
    const doc = docKey("wal-bound");
    const basePayload = "x".repeat(4096);
    const totalPoints = 400;
    try {
      for (const stream of ["repeat", "distinct"] as const) {
        const dir = join(root, stream);
        mkdirSync(dir, { recursive: true });
        const dbPath = join(dir, "pe.db");
        const walPath = `${dbPath}-wal`;
        let peakWalBytes = 0;

        await settle(
          Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(desktopServicesLayer(dir, "100 millis"));
              const history = Context.get(ctx, CheckpointHistory);

              for (let i = 0; i < totalPoints; i++) {
                const payload =
                  stream === "repeat"
                    ? { stream, body: basePayload }
                    : { stream, seq: i, body: basePayload };
                yield* history.keep(doc, {
                  read: "ducts.snapshot",
                  argsKey: `{"stream":"${stream}"}`,
                  answer: makeAnswer(payload, i + 1, `eval-${stream}-${i}`),
                });
                yield* history.record(doc, { kind: "captured" });
                if ((i + 1) % 50 === 0) {
                  const walBytes = fileSize(walPath);
                  if (walBytes > peakWalBytes) peakWalBytes = walBytes;
                }
              }

              const points = yield* history.list(doc);
              expect(points).toHaveLength(totalPoints);
              const walBeforeClose = fileSize(walPath);
              if (walBeforeClose > peakWalBytes) peakWalBytes = walBeforeClose;
              expect(
                peakWalBytes,
                `${stream}: peak WAL ${peakWalBytes} bytes exceeded ${WAL_BOUND_BYTES} byte bound`,
              ).toBeLessThanOrEqual(WAL_BOUND_BYTES);
            }),
          ),
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("idle off-path checkpoint flushes bursts into pe.db while host stays open", async () => {
    const dir = makeTempDir("pe-history-wal-idle-");
    const doc = docKey("wal-idle");
    const dbPath = join(dir, "pe.db");
    try {
      await settle(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(desktopServicesLayer(dir, "150 millis"));
            const history = Context.get(ctx, CheckpointHistory);
            const initialDbBytes = fileSize(dbPath);

            for (let i = 0; i < 30; i++) {
              yield* history.keep(doc, {
                read: "idle.probe",
                argsKey: `{"seq":${i}}`,
                answer: makeAnswer(
                  { seq: i, body: "idle-checkpoint-payload-".repeat(120) },
                  i + 1,
                  `idle-${i}`,
                ),
              });
              yield* history.record(doc, { kind: "captured" });
            }

            // Wait for off-thread idle PASSIVE checkpoint without closing the database.
            let grew = false;
            const deadline = Date.now() + 4000;
            while (Date.now() < deadline) {
              if (fileSize(dbPath) > initialDbBytes) {
                grew = true;
                break;
              }
              yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));
            }
            expect(grew, `pe.db stayed at ${fileSize(dbPath)} bytes while idle`).toBe(true);
          }),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("torn/missing/zero/truncated/garbage CAS blobs refuse cleanly on read and heal on recapture (P43)", async () => {
    const dir = makeTempDir("pe-history-torn-blob-");
    const doc = docKey("torn-blob");
    const faultKinds = ["intact", "missing", "zero", "truncated", "garbage"] as const;
    type FaultKind = (typeof faultKinds)[number];

    const codec = jsonCacheCodec<{ readonly label: FaultKind; readonly payload: string }>();

    try {
      const cas = createCasStore(dir);
      const cases = new Map<
        FaultKind,
        {
          readonly pointId: string;
          readonly answer: StatelessRead;
          readonly blobSha: string;
          readonly blobPath: string;
          readonly cacheBlobPath: string;
          readonly digestKey: ReturnType<typeof cacheKey>;
        }
      >();

      // Phase 1: Write checkpoints and heavy cache entries to real disk SQLite + CAS.
      await settle(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(desktopServicesLayer(dir, null));
            const history = Context.get(ctx, CheckpointHistory);
            const cache = Context.get(ctx, HeavyReadCache);

            let version = 1;
            for (const label of faultKinds) {
              const payload = { label, payload: `payload-${label}-`.repeat(120) };
              const answer = makeAnswer(payload, version, `eval-${label}-${version}`);
              version++;

              yield* history.keep(doc, {
                read: "main",
                argsKey: "{}",
                answer,
              });
              const point = yield* history.record(doc, { kind: "captured" });

              const answerBytes = new TextEncoder().encode(JSON.stringify(answer));
              const blobSha = sha256Hex(answerBytes);

              const digestKey = cacheKey(HEAVY_READ_KINDS.takeoff, doc, `takeoff-${label}`);
              const cached = yield* cache.put(digestKey, codec, payload);

              cases.set(label, {
                pointId: point.id,
                answer,
                blobSha,
                blobPath: cas.pathOf(blobSha),
                cacheBlobPath: cas.pathOf(cached.blob.sha256),
                digestKey,
              });
            }
          }),
        ),
      );

      // Phase 2: Corrupt CAS blobs on disk for all 4 power-loss failure modes.
      const corruptFile = (label: Exclude<FaultKind, "intact">, targetPath: string) => {
        if (label === "missing") {
          unlinkSync(targetPath);
        } else if (label === "zero") {
          writeFileSync(targetPath, Buffer.alloc(0));
        } else if (label === "truncated") {
          const orig = readFileSync(targetPath);
          writeFileSync(targetPath, orig.subarray(0, Math.floor(orig.length / 2)));
        } else {
          const orig = readFileSync(targetPath);
          const flipped = Buffer.from(orig);
          for (let i = 0; i < flipped.length; i++) flipped[i] = flipped[i]! ^ 0xff;
          writeFileSync(targetPath, flipped);
        }
      };

      for (const label of ["missing", "zero", "truncated", "garbage"] as const) {
        const entry = cases.get(label)!;
        corruptFile(label, entry.blobPath);
        corruptFile(label, entry.cacheBlobPath);
      }

      // Phase 3: Reopen cold — intact entry serves exact data; every torn entry returns Option.none().
      await settle(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(desktopServicesLayer(dir, null));
            const history = Context.get(ctx, CheckpointHistory);
            const cache = Context.get(ctx, HeavyReadCache);

            const intact = cases.get("intact")!;
            const intactSnap = yield* history.at(intact.pointId);
            expect(Option.isSome(intactSnap)).toBe(true);
            if (Option.isSome(intactSnap)) {
              const pub = intactSnap.value.publications.find((p) => p.read === "main");
              expect(pub?.answer.evaluation).toBe(intact.answer.evaluation);
            }
            expect(Option.isSome(yield* cache.get(intact.digestKey, codec))).toBe(true);

            // Torn/missing/zero/truncated/garbage entries NEVER serve corrupt bytes.
            for (const label of ["missing", "zero", "truncated", "garbage"] as const) {
              const target = cases.get(label)!;
              expect(
                Option.isNone(yield* history.at(target.pointId)),
                `${label}: CheckpointHistory.at refuses corrupt blob`,
              ).toBe(true);
              expect(
                Option.isNone(yield* cache.get(target.digestKey, codec)),
                `${label}: HeavyReadCache.get treats corrupt blob as miss`,
              ).toBe(true);
            }

            // `list` never crashes on torn entries.
            const listed = yield* history.list(doc);
            expect(listed.length).toBe(faultKinds.length);
          }),
        ),
      );

      // Phase 4 (P43): Recapture the same bytes into BlobStore -> heals zero + truncated CAS blobs on disk!
      await settle(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(desktopServicesLayer(dir, null));
            const blobs = Context.get(ctx, BlobStore);
            const history = Context.get(ctx, CheckpointHistory);

            for (const label of ["zero", "truncated"] as const) {
              const target = cases.get(label)!;
              const bytes = new TextEncoder().encode(JSON.stringify(target.answer));
              yield* blobs.put(bytes, true);
              const healed = yield* history.at(target.pointId);
              expect(Option.isSome(healed), `${label}: healed after recapture`).toBe(true);
            }
          }),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("real child-process SIGKILL mid-capture leaves PRAGMA integrity_check ok and zero corrupt points", async () => {
    const dir = makeTempDir("pe-history-sigkill-");
    const kills = 10;
    const childScript = `
      import { writeSync } from "node:fs";
      import { join } from "node:path";
      import { Context, Effect, Layer } from "effect";
      import { documentKeySchema } from "@pe/host-contracts/agent";
      import { CheckpointHistory } from "@pe/host-core";
      import { checkpointHistoryLayer } from "@pe/host-core/history";
      import { desktopAuthorityDbLayer } from "./src/local/authority-db.ts";
      import { desktopBlobStoreLayer } from "./src/local/blob-store.ts";

      const [dir, runIdStr, targetWritesStr] = process.argv.slice(1);
      const runId = Number(runIdStr);
      const targetWrites = Number(targetWritesStr);
      const doc = documentKeySchema.parse("doc:sigkill");

      const layer = checkpointHistoryLayer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            desktopAuthorityDbLayer(join(dir, "pe.db"), { walCheckpointInterval: "50 millis" }),
            desktopBlobStoreLayer(dir),
          ),
        ),
      );

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(layer);
            const history = Context.get(ctx, CheckpointHistory);
            let seq = 0;
            for (;;) {
              const payload = { runId, seq, tag: \`r\${runId}-s\${seq}\`, body: "k".repeat(4096) };
              yield* history.keep(doc, {
                read: "sigkill.stream",
                argsKey: "{}",
                answer: {
                  value: payload,
                  seq: seq + 1,
                  deps: [],
                  ranOn: { kind: "fixture", name: "sigkill" },
                  evaluation: \`r\${runId}-s\${seq}\`,
                },
              });
              yield* history.record(doc, { kind: "captured" });
              seq++;
              if (seq === targetWrites) {
                writeSync(1, "KILL_NOW\\n");
              }
            }
          }),
        ),
      );
    `;

    let totalPointsChecked = 0;
    let totalIntactServed = 0;
    let totalCleanMisses = 0;
    let totalCorruptServed = 0;

    try {
      const doc = docKey("sigkill");
      for (let k = 0; k < kills; k++) {
        const killAt = 8 + ((k * 7) % 25);
        await new Promise<void>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", childScript, dir, String(k), String(killAt)],
            { cwd: hostDir, stdio: ["ignore", "pipe", "pipe"] },
          );
          let out = "";
          let errOut = "";
          let sent = false;
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(Error(`kill ${k} timed out before KILL_NOW: ${errOut}`));
          }, 20_000);
          child.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString();
            if (!sent && out.includes("KILL_NOW\n")) {
              sent = true;
              child.kill("SIGKILL");
            }
          });
          child.stderr.on("data", (chunk: Buffer) => {
            errOut += chunk.toString();
          });
          child.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.once("exit", (code, signal) => {
            clearTimeout(timer);
            if (sent && signal === "SIGKILL") resolve();
            else reject(Error(`kill ${k} exited unexpectedly (${signal ?? code}): ${errOut}`));
          });
        });

        // Verify SQLite integrity after SIGKILL.
        const peDb = openPeDb(join(dir, "pe.db"));
        try {
          const check = peDb.raw.prepare("PRAGMA integrity_check").get() as
            | { readonly integrity_check?: unknown }
            | undefined;
          expect(check?.integrity_check, `kill ${k}: sqlite integrity_check`).toBe("ok");
        } finally {
          peDb.close();
        }

        // Verify every committed checkpoint serves intact payload or refuses cleanly (zero corrupt served).
        await settle(
          Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(desktopServicesLayer(dir, null));
              const history = Context.get(ctx, CheckpointHistory);
              const points = yield* history.list(doc);
              for (const pt of points) {
                totalPointsChecked++;
                const snap = yield* history.at(pt.id);
                if (Option.isNone(snap)) {
                  totalCleanMisses++;
                  continue;
                }
                const pub = snap.value.publications[0];
                const val = pub?.answer.value as
                  | {
                      readonly runId?: unknown;
                      readonly seq?: unknown;
                      readonly tag?: unknown;
                      readonly body?: unknown;
                    }
                  | undefined;
                const valid =
                  typeof val?.runId === "number" &&
                  typeof val?.seq === "number" &&
                  val.tag === `r${val.runId}-s${val.seq}` &&
                  typeof val.body === "string" &&
                  val.body.length === 4096;
                if (valid) totalIntactServed++;
                else totalCorruptServed++;
              }
            }),
          ),
        );
      }

      console.log(
        `SIGKILL_SUMMARY kills=${kills} pointsChecked=${totalPointsChecked} intactServed=${totalIntactServed} cleanMisses=${totalCleanMisses} corruptServed=${totalCorruptServed}`,
      );
      expect(totalPointsChecked).toBeGreaterThan(0);
      expect(totalIntactServed).toBeGreaterThan(0);
      expect(totalCorruptServed).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
