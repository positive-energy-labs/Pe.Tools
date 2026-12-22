import { spawn } from "node:child_process";
import {
  chmodSync,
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
import {
  bindWork,
  documentKeySchema,
  workKey,
  type DocumentKey,
  type StatelessRead,
} from "@pe/host-contracts/agent";
import { NO_INPUTS, workInput } from "@pe/host-core/selection";
import {
  AuthorityDb,
  BlobError,
  BlobStore,
  CheckpointHistory,
  HeavyReadCache,
  hostCoreLayer,
  RequestIdentity,
  Refused,
  sha256Hex,
  type Sha256,
  FactClock,
} from "@pe/host-core";
import {
  HEAVY_READ_KINDS,
  cacheKey,
  heavyReadCacheLayer,
  jsonCacheCodec,
} from "@pe/host-core/cache";
import {
  checkpointHistoryLayer,
  checkpointHistoryLayerWith,
  historyKv,
  historySubject,
  type CheckpointHistoryLimitsConfig,
} from "@pe/host-core/history";
import { workRoutesLayer } from "@pe/host-core/journal";
import { spaceObservationsLayer } from "@pe/host-core/space";
import { createCasStore } from "@pe/host-internal/cas";
import { closeSharedPeDb, openPeDb } from "@pe/host-internal/sqlite";
import { and, eq, gte, lt } from "drizzle-orm";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import {
  desktopAuthorityDbLayer,
  desktopBlobStoreLayer,
  desktopCacheDbLayer,
} from "../src/local/index.ts";
import { settle } from "./effect-test.ts";
import { historyRoutes, keepHistoryPose } from "../src/reads/history-routes.ts";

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

// Each call runs a fresh service scope. Close the shared authority after its worker and
// cache finish, before the next reopen. The isolated-home fixture owns root removal.
const desktopSession = (
  dir: string,
  walCheckpointInterval: `${number} millis` | null = null,
  historyLimits?: Partial<CheckpointHistoryLimitsConfig>,
) => {
  const dbPath = join(dir, "pe.db");
  const cachePath = join(dir, "cache.db");
  const base = Layer.mergeAll(
    desktopAuthorityDbLayer(dbPath, { walCheckpointInterval }),
    desktopCacheDbLayer(cachePath),
    desktopBlobStoreLayer(dir),
    workRoutesLayer,
    FactClock.layer(),
  );
  const history = (
    historyLimits ? checkpointHistoryLayerWith(historyLimits) : checkpointHistoryLayer
  ).pipe(Layer.provideMerge(spaceObservationsLayer));
  const services = Layer.mergeAll(heavyReadCacheLayer, history).pipe(Layer.provideMerge(base));
  return <A, E>(
    body: Effect.Effect<A, E, CheckpointHistory | AuthorityDb | HeavyReadCache | BlobStore>,
  ) => settle(body.pipe(Effect.provide(services))).finally(() => closeSharedPeDb(dbPath));
};

describe("CheckpointHistory & HeavyReadCache WAL bound and torn-blob crash safety (BACKLOG H1)", () => {
  test("bounded off-path checkpoint keeps pe.db-wal under 16 MiB across sustained captures pushing >16 MiB SQLite volume", async () => {
    const root = makeTempDir("pe-history-wal-bound-");
    const doc = docKey("wal-bound");
    const basePayload = "x".repeat(4096);
    // This proves the WAL bound, not per-ask cost (each ask is a synced commit; BACKLOG
    // w4-history-ask-sync-cost). 400 points × ~16 KiB kv rows write ~60 MiB per stream through the
    // WAL and leave a ~13 MiB pe.db, sampled 40 times (2,000 × 2 KiB measured ~180 MiB, 4× the time).
    const argsPad = "a".repeat(16_384);
    const totalPoints = 400;
    const sampleEvery = 10;
    for (const stream of ["repeat", "distinct"] as const) {
      const dir = join(root, stream);
      const open = desktopSession(dir, "100 millis");
      mkdirSync(dir, { recursive: true });
      const dbPath = join(dir, "pe.db");
      const walPath = `${dbPath}-wal`;
      let peakWalBytes = 0;
      let samples = 0;

      await open(
        Effect.gen(function* () {
          const history = yield* CheckpointHistory;

          for (let i = 0; i < totalPoints; i++) {
            const payload =
              stream === "repeat"
                ? { stream, body: basePayload }
                : { stream, seq: i, body: basePayload };
            yield* history.keep(
              doc,
              {
                read: "ducts.snapshot",
                argsKey: `{"stream":"${stream}","pad":"${argsPad}"}`,
                answer: makeAnswer(payload, i + 1, `eval-${stream}-${i}`),
                inputs: NO_INPUTS,
              },
              [],
            );
            yield* history.record(doc, { kind: "captured" });
            if ((i + 1) % sampleEvery === 0) {
              yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
              const walBytes = fileSize(walPath);
              if (walBytes > peakWalBytes) peakWalBytes = walBytes;
              samples++;
            }
          }

          const points = yield* history.list(doc);
          expect(points, `${stream}: kept all ${totalPoints} points`).toHaveLength(totalPoints);
          expect(samples, `${stream}: collected 40 WAL samples`).toBe(40);
          const walBeforeClose = fileSize(walPath);
          if (walBeforeClose > peakWalBytes) peakWalBytes = walBeforeClose;
          const dbBeforeClose = fileSize(dbPath);
          expect(
            peakWalBytes,
            `${stream}: peak WAL ${peakWalBytes} bytes exceeded ${WAL_BOUND_BYTES} byte bound`,
          ).toBeLessThanOrEqual(WAL_BOUND_BYTES);
          expect(
            dbBeforeClose,
            `${stream}: pe.db (${dbBeforeClose} B) stayed uncheckpointed before close`,
          ).toBeGreaterThan(64 * 1024);
        }),
      );
    }
  }, 120_000);

  test("idle off-path checkpoint flushes bursts into pe.db while host stays open", async () => {
    const dir = makeTempDir("pe-history-wal-idle-");
    const doc = docKey("wal-idle");
    const open = desktopSession(dir, "150 millis");
    const dbPath = join(dir, "pe.db");
    await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        const initialDbBytes = fileSize(dbPath);

        for (let i = 0; i < 30; i++) {
          yield* history.keep(
            doc,
            {
              read: "idle.probe",
              argsKey: `{"seq":${i}}`,
              answer: makeAnswer(
                { seq: i, body: "idle-checkpoint-payload-".repeat(120) },
                i + 1,
                `idle-${i}`,
              ),
              inputs: NO_INPUTS,
            },
            [],
          );
          yield* history.record(doc, { kind: "captured" });
        }

        // Wait ≤ 3 s for off-thread idle PASSIVE checkpoint without closing the database.
        let grew = false;
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          if (fileSize(dbPath) > initialDbBytes) {
            grew = true;
            break;
          }
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));
        }
        expect(grew, `pe.db stayed at ${fileSize(dbPath)} bytes while idle`).toBe(true);
      }),
    );
  }, 15_000);

  test.each(["answer", "consumed Work"])(
    "a refused durable %s put leaves a named History gap across restart and retry",
    async (blocked) => {
      const dir = makeTempDir("pe-history-contention-");
      const doc = docKey("contention");
      const cas = createCasStore(dir);
      const work = Buffer.from('{"flow":42}');
      const input = {
        key: { binding: "document" as const, route: "duct-systems", target: doc },
        revision: 1,
        sha256: sha256Hex(work),
        sizeBytes: work.byteLength,
      };
      // Exercise both a first ask and a re-ask that must end a standing answer.
      const old = {
        read: blocked === "answer" ? "other" : "main",
        argsKey: "{}",
        answer: makeAnswer(1, 1, "old"),
        inputs: NO_INPUTS,
      };
      const next = {
        ...old,
        read: "main",
        answer: makeAnswer(2, 2, "next"),
        inputs: { work: [input] },
      };
      const peer = { ...old, read: "other" };
      const bytes = blocked === "answer" ? Buffer.from(JSON.stringify(next.answer)) : work;
      const path = cas.pathOf(sha256Hex(bytes));
      const open = desktopSession(dir);
      // Windows refuses r+ on an intact read-only winner. On POSIX a directory at the
      // target refuses publication even under root, without changing file permissions.
      if (process.platform === "win32") {
        await cas.putBytesAsync(bytes, { sync: false });
        chmodSync(path, 0o444);
      } else mkdirSync(path, { recursive: true });
      const first = await open(
        Effect.gen(function* () {
          const history = yield* CheckpointHistory;
          yield* history.keep(doc, old, []);
          const point = yield* history.record(doc, { kind: "captured" });
          yield* history.keep(doc, next, [work]);
          yield* history.keep(doc, peer, []);
          return point;
        }),
      ).finally(() => {
        // Release before sealing, including on failure so the fixture can be removed.
        if (process.platform === "win32") chmodSync(path, 0o666);
        else rmSync(path, { recursive: true });
      });
      // Neither readable bytes nor a later successful retry can retroactively turn
      // the failed keep into a durable publication.
      const gap = await open(
        Effect.gen(function* () {
          const history = yield* CheckpointHistory;
          const point = yield* history.record(doc, { kind: "captured" });
          expect(Option.getOrThrow(yield* history.at(first.id)).publications).toEqual([old]);
          expect(Option.getOrThrow(yield* history.at(point.id))).toMatchObject({
            publications: [peer],
            gaps: [{ role: "publication", subject: "main", reason: "missing" }],
          });
          // Only the intact answer shared by the first point and its peer is pinned.
          const pins = yield* (yield* AuthorityDb).read((db) =>
            db
              .select({ key: historyKv.key })
              .from(historyKv)
              .where(eq(historyKv.ns, "history_blob_ref"))
              .all(),
          );
          expect(pins).toEqual([{ key: sha256Hex(JSON.stringify(old.answer)) }]);
          yield* history.keep(doc, next, [work]);
          const recovered = yield* history.record(doc, { kind: "captured" });
          expect(Option.getOrThrow(yield* history.at(recovered.id))).toMatchObject({
            publications: [next, peer],
            gaps: [],
          });
          return point;
        }),
      );
      const reopened = Option.getOrThrow(
        await open(Effect.flatMap(CheckpointHistory, (h) => h.at(gap.id))),
      );
      expect(reopened.publications).toEqual([peer]);
      expect(reopened.gaps).toEqual([{ role: "publication", subject: "main", reason: "missing" }]);
    },
  );

  test("torn/missing/zero/truncated/garbage CAS blobs refuse cleanly on read and heal via CheckpointHistory recapture (P43)", async () => {
    const dir = makeTempDir("pe-history-torn-blob-");
    const doc = docKey("torn-blob");
    const open = desktopSession(dir);
    const faultKinds = ["intact", "missing", "zero", "truncated", "garbage"] as const;
    type FaultKind = (typeof faultKinds)[number];

    const codec = jsonCacheCodec<{ readonly label: FaultKind; readonly payload: string }>();

    const cas = createCasStore(dir);
    // HeavyReadCache bytes live in the disposable pool beside cache.db, never in the authority CAS.
    const cachePool = createCasStore(join(dir, "disposable"));
    const cases = new Map<
      FaultKind,
      {
        readonly pointId: string;
        readonly payload: { readonly label: FaultKind; readonly payload: string };
        readonly answer: StatelessRead;
        readonly blobSha: Sha256;
        readonly blobPath: string;
        readonly cacheBlobPath: string;
        readonly digestKey: ReturnType<typeof cacheKey>;
      }
    >();

    // Phase 1: Write checkpoints and heavy cache entries to real disk SQLite + CAS.
    await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        const cache = yield* HeavyReadCache;

        let version = 1;
        for (const label of faultKinds) {
          const payload = { label, payload: `payload-${label}-`.repeat(120) };
          const answer = makeAnswer(payload, version, `eval-${label}-${version}`);
          version++;

          yield* history.keep(
            doc,
            {
              read: "main",
              argsKey: "{}",
              answer,
              inputs: NO_INPUTS,
            },
            [],
          );
          const point = yield* history.record(doc, { kind: "captured" });

          const answerBytes = new TextEncoder().encode(JSON.stringify(answer));
          const blobSha = sha256Hex(answerBytes);

          const digestKey = cacheKey(HEAVY_READ_KINDS.takeoff, doc, `takeoff-${label}`);
          const cached = yield* cache.put(digestKey, codec, payload);

          cases.set(label, {
            pointId: point.id,
            payload,
            answer,
            blobSha,
            blobPath: cas.pathOf(blobSha),
            cacheBlobPath: cachePool.pathOf(cached.blob.sha256),
            digestKey,
          });
        }
      }),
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

    // Phase 3: Reopen cold — intact entry serves exact data; every torn entry refuses with
    // verified BlobStore corruption/absence and never serves corrupt bytes.
    await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        const cache = yield* HeavyReadCache;
        const blobs = yield* BlobStore;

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
          const blobExit = yield* Effect.exit(blobs.get(target.blobSha));
          if (label === "missing") {
            expect(Exit.isSuccess(blobExit)).toBe(true);
            if (Exit.isSuccess(blobExit)) expect(Option.isNone(blobExit.value)).toBe(true);
          } else {
            expect(Exit.isFailure(blobExit), `${label}: BlobStore detects hash mismatch`).toBe(
              true,
            );
            if (Exit.isFailure(blobExit)) {
              const err = Option.getOrUndefined(Cause.findErrorOption(blobExit.cause));
              expect(err).toBeInstanceOf(BlobError);
              expect(err?.code).toBe("corrupt");
            }
          }
          // The point still opens; only the torn answer is a named gap, never its bytes.
          const torn = Option.getOrThrow(yield* history.at(target.pointId));
          expect(torn.publications, `${label}: no torn answer served`).toEqual([]);
          expect(torn.gaps).toEqual([
            {
              role: "publication",
              reason: label === "missing" ? "missing" : "corrupt",
              subject: "main",
            },
          ]);
          expect(
            Option.isNone(yield* cache.get(target.digestKey, codec)),
            `${label}: HeavyReadCache.get treats corrupt blob as miss`,
          ).toBe(true);
        }

        // `list` never crashes on torn entries.
        const listed = yield* history.list(doc);
        expect(listed.length).toBe(faultKinds.length);
      }),
    );

    // Phase 4 (P43): Recapture through CheckpointHistory's own keep() + record() path (and
    // HeavyReadCache.put()) -> heals zero + truncated CAS blobs on disk!
    await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        const cache = yield* HeavyReadCache;

        for (const label of ["zero", "truncated"] as const) {
          const target = cases.get(label)!;
          yield* history.keep(
            doc,
            {
              read: "main",
              argsKey: "{}",
              answer: target.answer,
              inputs: NO_INPUTS,
            },
            [],
          );
          yield* history.record(doc, { kind: "captured" });
          yield* cache.put(target.digestKey, codec, target.payload);
        }
      }),
    );

    // Phase 5: Cold reopen verifies the original historical points & cache entries are healed.
    await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        const cache = yield* HeavyReadCache;

        for (const label of ["zero", "truncated"] as const) {
          const target = cases.get(label)!;
          const healed = yield* history.at(target.pointId);
          expect(Option.isSome(healed), `${label}: healed after CheckpointHistory recapture`).toBe(
            true,
          );
          if (Option.isSome(healed)) {
            expect(healed.value.gaps).toEqual([]);
            const pub = healed.value.publications.find((p) => p.read === "main");
            expect(pub?.answer.evaluation).toBe(target.answer.evaluation);
          }
          const healedCache = yield* cache.get(target.digestKey, codec);
          expect(Option.isSome(healedCache), `${label}: cache healed after recapture`).toBe(true);
        }
      }),
    );
  }, 30_000);

  test("real child-process SIGKILL mid-capture leaves PRAGMA integrity_check ok and zero corrupt points", async () => {
    const dir = makeTempDir("pe-history-sigkill-");
    const kills = 10;
    const open = desktopSession(dir);
    const childScript = `
      import { writeSync } from "node:fs";
      import { join } from "node:path";
      import { Context, Effect, Layer } from "effect";
      import { documentKeySchema } from "@pe/host-contracts/agent";
      import { NO_INPUTS } from "@pe/host-core/selection";
      import { spaceObservationsLayer } from "@pe/host-core/space";
      import { CheckpointHistory, FactClock } from "@pe/host-core";
      import { checkpointHistoryLayer } from "@pe/host-core/history";
      import { workRoutesLayer } from "@pe/host-core/journal";
      import { desktopAuthorityDbLayer } from "./src/local/authority-db.ts";
      import { desktopBlobStoreLayer } from "./src/local/blob-store.ts";

      const [dir, runIdStr, targetWritesStr] = process.argv.slice(1);
      const runId = Number(runIdStr);
      const targetWrites = Number(targetWritesStr);
      const doc = documentKeySchema.parse("doc:sigkill");

      const layer = checkpointHistoryLayer.pipe(
      Layer.provideMerge(spaceObservationsLayer),
        Layer.provideMerge(
          Layer.mergeAll(
            desktopAuthorityDbLayer(join(dir, "pe.db"), { walCheckpointInterval: "50 millis" }),
            desktopBlobStoreLayer(dir),
            workRoutesLayer,
            FactClock.layer(),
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
                }, inputs: NO_INPUTS }, []);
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
    let totalCleanRefusals = 0;
    let totalCorruptServed = 0;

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

      // Verify SQLite integrity after SIGKILL and read stored publication refs for refusal checks.
      const pubShaBySeq = new Map<number, Sha256>();
      const peDb = openPeDb(join(dir, "pe.db"));
      try {
        const check = peDb.raw.prepare("PRAGMA integrity_check").get() as
          | { readonly integrity_check?: unknown }
          | undefined;
        expect(check?.integrity_check, `kill ${k}: sqlite integrity_check`).toBe("ok");

        const pubRows = peDb.db
          .select({ key: historyKv.key, value: historyKv.value })
          .from(historyKv)
          .where(eq(historyKv.ns, "history_answer"))
          .all();
        // Answer keys end in the zero-padded seq of the point that first showed the answer.
        for (const row of pubRows) {
          const seq = Number(row.key.slice(row.key.lastIndexOf("\0") + 1));
          const parsed = JSON.parse(row.value) as { readonly blobSha?: string };
          if (parsed.blobSha) pubShaBySeq.set(seq, parsed.blobSha as Sha256);
        }
      } finally {
        peDb.close();
      }

      // Verify every committed checkpoint serves intact payload or has a specifically verified
      // missing/corrupt CAS blob refusal (never accepting unexplained empty answers).
      await open(
        Effect.gen(function* () {
          const history = yield* CheckpointHistory;
          const blobs = yield* BlobStore;
          const points = yield* history.list(doc);
          for (const pt of points) {
            totalPointsChecked++;
            const snap = yield* history.at(pt.id);
            if (Option.isNone(snap)) {
              const sha = pubShaBySeq.get(pt.seq);
              if (!sha) {
                totalCorruptServed++;
                continue;
              }
              const blobExit = yield* Effect.exit(blobs.get(sha));
              const isVerifiedMissing = Exit.isSuccess(blobExit) && Option.isNone(blobExit.value);
              const isVerifiedCorrupt =
                Exit.isFailure(blobExit) &&
                Option.getOrUndefined(Cause.findErrorOption(blobExit.cause)) instanceof BlobError &&
                Option.getOrUndefined(Cause.findErrorOption(blobExit.cause))?.code === "corrupt";
              if (isVerifiedMissing || isVerifiedCorrupt) totalCleanRefusals++;
              else totalCorruptServed++;
              continue;
            }
            if (snap.value.publications.length !== 1) {
              totalCorruptServed++;
              continue;
            }
            const pub = snap.value.publications[0]!;
            const val = pub.answer.value as
              | {
                  readonly runId?: unknown;
                  readonly seq?: unknown;
                  readonly tag?: unknown;
                  readonly body?: unknown;
                }
              | undefined;
            const valid =
              snap.value.point.id === pt.id &&
              typeof val?.runId === "number" &&
              typeof val?.seq === "number" &&
              val.tag === `r${val.runId}-s${val.seq}` &&
              pub.answer.evaluation === val.tag &&
              typeof val.body === "string" &&
              val.body.length === 4096;
            if (valid) totalIntactServed++;
            else totalCorruptServed++;
          }
        }),
      );
    }

    console.log(
      `SIGKILL_SUMMARY kills=${kills} pointsChecked=${totalPointsChecked} intactServed=${totalIntactServed} cleanRefusals=${totalCleanRefusals} corruptServed=${totalCorruptServed}`,
    );
    expect(totalPointsChecked).toBeGreaterThan(0);
    expect(totalIntactServed).toBeGreaterThan(0);
    expect(totalCorruptServed).toBe(0);
  }, 60_000);

  test("a refused multi-eviction preserves pending inputs, then retry reclaims and re-pins shared Work", async () => {
    const dir = makeTempDir("pe-history-retry-");
    const doc = docKey("retry");
    const key = bindWork("rooms", doc);
    const original = { name: "Räumchen", flow: 400 };
    const changed = { ...original, flow: 900 };
    const input = workInput(key, 1, original);
    const answer = makeAnswer({ flow: 400 }, 1, "shared");
    const pose = {
      instance: "rooms-1",
      route: "rooms",
      page: { level: 2 },
      href: "/rooms?level=2",
    };
    const rows = Effect.flatMap(AuthorityDb, (db) =>
      db.read((tx) =>
        tx
          .select()
          .from(historyKv)
          .orderBy(historyKv.ns, historyKv.key)
          .all()
          .filter((r) => r.ns.startsWith("history_") && r.ns !== "history_stopped"),
      ),
    );
    const seed = await desktopSession(dir, null, { maxPointsPerDocument: 3 })(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        const db = yield* AuthorityDb;
        const write = (revision: number, work: typeof original) =>
          db.tx("change-work", (tx) => {
            const value = { revision, docJson: JSON.stringify(work), updatedMs: revision };
            tx.insert(historySubject)
              .values({
                kind: key.route,
                scopeKey: workKey(key),
                schemaVersion: 1,
                sink: "work",
                ...value,
              })
              .onConflictDoUpdate({
                target: [historySubject.kind, historySubject.scopeKey],
                set: value,
              })
              .run();
          });
        const ask = (read: string) =>
          history.keep(
            doc,
            {
              read,
              argsKey: "{}",
              answer,
              inputs: { work: [input.ref] },
            },
            [input.bytes],
          );
        const capture = () => history.record(doc, { kind: "captured" });
        yield* write(1, original);
        yield* keepHistoryPose(history, doc, pose);
        yield* ask("rooms.flow");
        // This superseded answer alone buys enough space for the retry once pruning runs.
        yield* history.keep(
          doc,
          {
            read: "rooms.summary",
            argsKey: "{}",
            answer: makeAnswer("x".repeat(4096), 1, "old"),
            inputs: NO_INPUTS,
          },
          [],
        );
        const first = yield* capture();
        const second = yield* capture();
        yield* write(2, changed);
        yield* history.withdraw(doc, "rooms.flow", "{}");
        yield* history.withdraw(doc, "rooms.summary", "{}");
        const survivor = yield* capture();
        yield* write(3, original);
        yield* ask("rooms.flow");
        yield* ask("rooms.summary");
        yield* history.settled;
        return {
          first,
          second,
          survivor,
          before: yield* rows,
          view: yield* history.at(survivor.id),
        };
      }),
    );
    const { first, second, survivor, before, view } = seed;
    expect(before.filter((r) => r.ns === "history_pending")).toHaveLength(2);
    expect(before).toContainEqual({
      ns: "history_blob_ref",
      key: input.ref.sha256,
      value: `3:${input.bytes.length}`,
    });

    // Two victims are known, but a returned refusal commits, so even their rows must be unchanged.
    await desktopSession(dir, null, { maxPointsPerDocument: 2, maxBytes: 1 })(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        expect(yield* rows).toEqual(before);
        const error = yield* Effect.flip(history.record(doc, { kind: "captured" }));
        expect(error).toMatchObject({ problem: "history.storage-full", status: 507 });
        expect(yield* rows).toEqual(before);
      }),
    );

    // The lower bound without pruning exceeds the cap. The authoritative pass must release first.
    const maxBytes = Number(before.find((r) => r.ns === "history_meta")?.value);
    expect(maxBytes).toBeGreaterThan(4096);
    const open = desktopSession(dir, null, { maxPointsPerDocument: 2, maxBytes });
    const after = await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        expect(yield* rows).toEqual(before);
        expect(Option.getOrThrow(yield* history.stopped(doc))).toContain("history.storage-full");
        const retry = yield* history.record(doc, { kind: "captured" });
        expect(retry.seq).toBe(4);
        expect(yield* history.stopped(doc)).toEqual(Option.none());
        expect(yield* history.at(first.id)).toEqual(Option.none());
        expect(yield* history.at(second.id)).toEqual(Option.none());
        return { retry, committed: yield* rows };
      }),
    );

    await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        const persisted = yield* rows;
        expect(persisted).toEqual(after.committed);
        const values = (ns: string) => persisted.filter((r) => r.ns === ns).map((r) => r.value);
        expect(values("history_doc_seq")).toEqual(["4"]);
        expect(values("history_doc_count")).toEqual(["2"]);
        expect(values("history_pending")).toEqual([]);
        expect(values("history_work")).toHaveLength(2);
        expect(values("history_answer")).toHaveLength(3);
        const pins = persisted.filter((r) => r.ns === "history_blob_ref");
        const count = (sha: string) => pins.find((r) => r.key === sha)?.value.split(":")[0];
        expect(pins).toHaveLength(4);
        expect(count(input.ref.sha256)).toBe("3");
        expect(count(sha256Hex(JSON.stringify(answer)))).toBe("2");
        const metadata = ["history_point", "history_answer", "history_work"].flatMap(values);
        const cas = createCasStore(dir);
        const charged =
          metadata.reduce((sum, text) => sum + Buffer.byteLength(text), 0) +
          pins.reduce((sum, pin) => sum + statSync(cas.pathOf(pin.key as Sha256)).size, 0);
        expect(charged).toBeLessThan(maxBytes);
        expect(values("history_meta")).toEqual([String(charged)]);
        expect(yield* history.list(doc)).toEqual([after.retry, survivor]);
        expect(yield* history.at(survivor.id)).toEqual(view);
        expect(Option.getOrThrow(yield* history.consumedWork(input.ref))).toEqual(original);
        const latest = Option.getOrThrow(yield* history.at(after.retry.id));
        expect(latest.work).toMatchObject([{ revision: 3, doc: original }]);
        expect(
          latest.publications.filter((p) => p.read.startsWith("rooms.")).map((p) => p.inputs),
        ).toEqual([{ work: [input.ref] }, { work: [input.ref] }]);

        // Exercise the real route projection in-process. Only sibling routes use the in-memory host.
        const web = HttpRouter.toWebHandler(
          historyRoutes(history).pipe(
            Layer.provide(hostCoreLayer().pipe(Layer.provide(createInMemoryTestLayer().layer))),
          ),
        );
        yield* Effect.promise(async () => {
          try {
            const response = await web.handler(
              new Request(`http://pe.test/pe/history?at=${survivor.id}`),
              Context.make(RequestIdentity, {
                caller: { kind: "human", via: "local" },
                requestId: "retry",
                readOnly: true,
              }),
            );
            expect(await response.json()).toMatchObject({
              point: { id: survivor.id, history: { poses: [pose], publications: [] } },
              work: [{ revision: 2, doc: changed }],
              gaps: [],
            });
          } finally {
            await web.dispose();
          }
        });
      }),
    );
  });

  test("reaching the byte cap stops atomically with zero partial points or missing blobs (HOLD #4)", async () => {
    const dir = makeTempDir("pe-history-cap-atomic-");
    const doc = docKey("cap-atomic");
    // Fill close to maxBytes so the next distinct checkpoint crosses the byte cap.
    const limits: Partial<CheckpointHistoryLimitsConfig> = {
      maxBytes: 22_000,
      maxPointsPerDocument: 100,
    };
    const open = desktopSession(dir, null, limits);

    let kept = 0;
    let refused = 0;

    await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;

        for (let i = 0; i < 8; i++) {
          const value = { seq: i, body: String(i).repeat(5000) };
          yield* history.keep(
            doc,
            {
              read: "cap.distinct",
              argsKey: "{}",
              answer: makeAnswer(value, i + 1, `cap-${i}`),
              inputs: NO_INPUTS,
            },
            [],
          );
          const exit = yield* Effect.exit(history.record(doc, { kind: "captured" }));
          if (Exit.isSuccess(exit)) {
            expect(refused, "once full, no later oversized checkpoint slips past the cap").toBe(0);
            kept++;
          } else {
            refused++;
            const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
            expect(err).toBeInstanceOf(Refused);
            expect(err?.status).toBe(507);
            expect(err?.problem).toBe("history.storage-full");
          }
        }
      }),
    );

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(8);
    expect(refused).toBe(8 - kept);

    // Reopen cold and verify every kept point has an intact publication blob and zero partial rows exist.
    await open(
      Effect.gen(function* () {
        const history = yield* CheckpointHistory;
        const points = yield* history.list(doc);
        expect(points).toHaveLength(kept);

        const ordered = [...points].reverse();
        for (let i = 0; i < kept; i++) {
          const pt = ordered[i]!;
          expect(pt.seq).toBe(i + 1);
          const snap = yield* history.at(pt.id);
          expect(Option.isSome(snap), `point seq=${pt.seq} has intact snapshot`).toBe(true);
          if (Option.isSome(snap)) {
            expect(snap.value.publications).toHaveLength(1);
            expect(snap.value.publications[0]?.answer.value).toMatchObject({ seq: i });
          }
        }
      }),
    );

    // Verify raw pe.db rows contain zero orphaned point/publication rows and seq did not advance on refusal.
    const peDb = openPeDb(join(dir, "pe.db"));
    try {
      const pointRows = peDb.db
        .select({ key: historyKv.key })
        .from(historyKv)
        .where(eq(historyKv.ns, "history_point"))
        .all();
      const docPointRows = peDb.db
        .select({ key: historyKv.key })
        .from(historyKv)
        .where(
          and(
            eq(historyKv.ns, "history_doc_point"),
            gte(historyKv.key, `${doc}\0`),
            lt(historyKv.key, `${doc}\x01`),
          ),
        )
        .all();
      // One answer row per kept point; a refused seal writes none, not even a `withdrawn` one.
      const answerRows = peDb.db
        .select({ key: historyKv.key })
        .from(historyKv)
        .where(eq(historyKv.ns, "history_answer"))
        .all();
      const seqRow = peDb.db
        .select({ value: historyKv.value })
        .from(historyKv)
        .where(and(eq(historyKv.ns, "history_doc_seq"), eq(historyKv.key, doc)))
        .limit(1)
        .get();
      expect(pointRows).toHaveLength(kept);
      expect(docPointRows).toHaveLength(kept);
      expect(answerRows).toHaveLength(kept);
      expect(seqRow?.value).toBe(String(kept));
    } finally {
      peDb.close();
    }
  }, 30_000);
});
