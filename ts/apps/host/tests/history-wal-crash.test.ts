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
import { eq } from "drizzle-orm";
import { Cause, Context, Effect, Exit, Layer, Option, Schema, Scope } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { address, type HistoryPose } from "@pe/host-contracts/agent";
import { createCasStore } from "@pe/host-internal/cas";
import { CurrentInputConsumption } from "@pe/host-internal/input-occurrence";
import {
  captured,
  captureInput,
  type RecordingWriter,
  type Taking,
} from "@pe/host-internal/input-recording";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { openCacheDbSync, reading } from "@pe/host-internal/sqlite";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { HostInputReadSets } from "../src/input-occurrence.ts";
import {
  nativeCatalogIdentity,
  openRecordingReader,
  openRecordingWriter,
} from "../src/native-recording.ts";
import { History } from "../src/reads/history.ts";
import type { Answered } from "../src/reads/history.ts";
import { settle, settleExit } from "./effect-test.ts";

const hostDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const identity = { build: "h1-wal-crash", catalog: nativeCatalogIdentity() };
/** Stated upper bound for cache.db-wal during sustained 10k-taking capture. */
const WAL_BOUND_BYTES = 16 * 1024 * 1024;

const fileSize = (filePath: string): number => (existsSync(filePath) ? statSync(filePath).size : 0);

const makeTempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const withReader = async <T>(
  dir: string,
  bounds: { readonly maxBytes: number; readonly maxTakings: number },
  use: (reader: Effect.Success<ReturnType<typeof openRecordingReader>>) => Promise<T>,
): Promise<T> => {
  const scope = await settle(Scope.make());
  try {
    const reader = await settle(
      openRecordingReader(dir, identity, bounds).pipe(Effect.provideService(Scope.Scope, scope)),
    );
    return await use(reader);
  } finally {
    await settle(Scope.close(scope, Exit.void));
  }
};

const blobShaForTaking = (bundleDir: string, taking: Taking): string => {
  if (taking.outcome.kind !== "answered" && taking.outcome.kind !== "observed") {
    throw Error(`Taking ${taking.id} holds no observation`);
  }
  const db = openCacheDbSync(join(bundleDir, "cache.db"));
  try {
    const row = db.db
      .select({ blobSha: reading.blobSha })
      .from(reading)
      .where(eq(reading.id, `recording:obs:${taking.outcome.observation}`))
      .limit(1)
      .get();
    if (!row?.blobSha) throw Error(`Missing obs row for ${taking.outcome.observation}`);
    return row.blobSha;
  } finally {
    db.close();
  }
};

describe("History WAL bound and torn-blob crash safety (BACKLOG H1)", () => {
  test("bounded off-path checkpoint keeps cache.db-wal under 16 MiB across 10k repeat and 10k distinct captures", async () => {
    const root = makeTempDir("pe-history-wal-bound-");
    const bounds = { maxBytes: 256 * 1024 * 1024, maxTakings: 10_000 };
    const basePayload = "x".repeat(4096);
    try {
      for (const stream of ["repeat", "distinct"] as const) {
        const dir = join(root, stream);
        mkdirSync(dir, { recursive: true });
        const dbPath = join(dir, "cache.db");
        const walPath = `${dbPath}-wal`;
        const writer = await settle(openRecordingWriter(stateFixture(dir), identity, bounds));
        let peakWalBytes = 0;
        let samples = 0;
        try {
          for (let i = 0; i < 10_000; i++) {
            const payload =
              stream === "repeat"
                ? ({ stream, body: basePayload } as Schema.Json)
                : ({ stream, seq: i, body: basePayload } as Schema.Json);
            await settle(
              captured(writer, "history.wal-test", Effect.succeed(payload), (exit) =>
                Effect.succeed(
                  exit._tag === "Success"
                    ? {
                        input: {
                          input: { kind: "publication", key: `wal.${stream}` },
                          scope: stream,
                          outputVersion: "publication-1",
                        },
                        outcome: { kind: "observed", value: exit.value },
                      }
                    : null,
                ),
              ),
            );
            await new Promise((resolve) => setImmediate(resolve));
            if ((i + 1) % 250 === 0) {
              await settle(writer.flush);
              const walBytes = fileSize(walPath);
              if (walBytes > peakWalBytes) peakWalBytes = walBytes;
              samples++;
            }
          }
          await settle(writer.flush);
          const walBeforeClose = fileSize(walPath);
          if (walBeforeClose > peakWalBytes) peakWalBytes = walBeforeClose;
          const dbBeforeClose = fileSize(dbPath);
          expect(writer.takingCursor(), `${stream}: kept 10k takings`).toBe(10_000);
          expect(samples).toBe(40);
          expect(
            peakWalBytes,
            `${stream}: peak WAL ${peakWalBytes} bytes exceeded ${WAL_BOUND_BYTES} byte bound`,
          ).toBeLessThanOrEqual(WAL_BOUND_BYTES);
          expect(
            dbBeforeClose,
            `${stream}: cache.db (${dbBeforeClose} B) stayed uncheckpointed before close`,
          ).toBeGreaterThan(64 * 1024);
        } finally {
          await settle(writer.close);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("idle off-path checkpoint flushes small bursts into cache.db while writer stays open", async () => {
    const dir = makeTempDir("pe-history-wal-idle-");
    const bounds = { maxBytes: 16 * 1024 * 1024, maxTakings: 1000 };
    const dbPath = join(dir, "cache.db");
    const writer = await settle(openRecordingWriter(stateFixture(dir), identity, bounds));
    try {
      const initialDbBytes = fileSize(dbPath);
      for (let i = 0; i < 20; i++) {
        const value = { seq: i, body: "idle-checkpoint-payload-".repeat(200) } as Schema.Json;
        await settle(
          captured(writer, "history.idle-test", Effect.succeed(value), (exit) =>
            Effect.succeed(
              exit._tag === "Success"
                ? {
                    input: {
                      input: { kind: "publication", key: "idle.probe" },
                      scope: "idle",
                      outputVersion: "publication-1",
                    },
                    outcome: { kind: "observed", value: exit.value },
                  }
                : null,
            ),
          ),
        );
      }
      await settle(writer.flush);
      // Wait for idle PASSIVE checkpoint without closing the writer.
      let grew = false;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (fileSize(dbPath) > initialDbBytes) {
          grew = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(grew, `cache.db stayed at ${fileSize(dbPath)} bytes while idle`).toBe(true);
    } finally {
      await settle(writer.close);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("torn/missing/zero/garbage CAS blobs refuse cleanly on read and heal on recapture (P43)", async () => {
    const dir = makeTempDir("pe-history-torn-blob-");
    const bounds = { maxBytes: 16 * 1024 * 1024, maxTakings: 1000 };
    const docPath = address("C:/Models/torn-blob.rvt");
    const docKey = fixtureDocumentKey(docPath);
    const fence = fixtureFence({ openId: "torn-open" });
    const pose: HistoryPose = { instance: "pane-1", route: "/ducts", page: {}, href: "/ducts" };

    const faultKinds = ["intact", "missing", "zero", "truncated", "garbage"] as const;
    type FaultKind = (typeof faultKinds)[number];

    const recordCase = async (
      writer: RecordingWriter,
      history: History,
      label: FaultKind,
      version: number,
    ) => {
      const readSets = await settle(
        Layer.build(HostInputReadSets.layer({ kind: "live", captureStore: writer })).pipe(
          Effect.map((ctx) => Context.get(ctx, HostInputReadSets)),
          Effect.scoped,
        ),
      );
      const root = await settle(
        readSets.open({ key: "history.torn", input: { label }, scope: "{}" }, null),
      );
      const selector = JSON.stringify(["document", docKey]);
      await settle(
        captureInput(
          writer,
          { kind: "document", scope: selector },
          selector,
          Schema.Unknown,
          Effect.succeed({ key: docKey, session: "s1", fence, address: docPath }),
        ).pipe(Effect.provideService(CurrentInputConsumption, root)),
      );
      await settle(writer.flush);
      await settle(root.seal);
      await settle(root.close);

      const pub: Answered = {
        read: "main",
        key: `pub.${label}`,
        inputs: root.id,
        answer: {
          value: { label, payload: `payload-${label}-`.repeat(120) },
          seq: version,
          deps: [],
          ranOn: { kind: "fixture", name: "wal-crash" },
          evaluation: `eval-${label}-${version}`,
        },
      };
      const commit = await history.record(pub, pose, docKey);
      commit();
      const point = await history.capture(docKey, { kind: "captured" });
      await settle(writer.flush);
      const takingId = point.history.publications.find((b) => b.key === pub.key)!.taking;
      const taking = writer.taking(takingId)!;
      return { label, pub, point, taking };
    };

    try {
      const writer1 = await settle(openRecordingWriter(stateFixture(dir), identity, bounds));
      const history1 = new History(writer1, settle, writer1);
      const cases = new Map<
        FaultKind,
        Awaited<ReturnType<typeof recordCase>> & { blobSha: string; blobPath: string }
      >();
      const cas = createCasStore(dir);
      try {
        let version = 1;
        for (const label of faultKinds) {
          const entry = await recordCase(writer1, history1, label, version++);
          const blobSha = blobShaForTaking(dir, entry.taking);
          cases.set(label, { ...entry, blobSha, blobPath: cas.pathOf(blobSha) });
        }
      } finally {
        await history1.close();
        await settle(writer1.close);
      }

      // Simulate every power-loss CAS blob failure mode on disk.
      unlinkSync(cases.get("missing")!.blobPath);
      writeFileSync(cases.get("zero")!.blobPath, Buffer.alloc(0));
      const truncPath = cases.get("truncated")!.blobPath;
      const truncOrig = readFileSync(truncPath);
      writeFileSync(truncPath, truncOrig.subarray(0, Math.floor(truncOrig.length / 2)));
      const garbagePath = cases.get("garbage")!.blobPath;
      const garbageOrig = readFileSync(garbagePath);
      const corrupted = Buffer.from(garbageOrig);
      for (let i = 0; i < corrupted.length; i++) corrupted[i] = corrupted[i]! ^ 0xff;
      writeFileSync(garbagePath, corrupted);

      // Reopen read-only: intact entry serves exact data; every torn entry refuses cleanly.
      await withReader(dir, bounds, async (reader) => {
        const cold = new History(reader, settle);

        const intact = cases.get("intact")!;
        const servedIntact = await cold.publication(
          intact.point.id,
          pose.instance,
          "main",
          intact.pub.key,
        );
        expect(servedIntact).toMatchObject({ evaluation: intact.pub.answer.evaluation });

        for (const label of ["missing", "zero", "truncated", "garbage"] as const) {
          const target = cases.get(label)!;
          const obsExit = await settleExit(reader.observation(target.taking));
          expect(obsExit._tag, `${label}: observation refused`).toBe("Failure");
          if (obsExit._tag === "Failure") {
            const failure = Option.getOrUndefined(Cause.findErrorOption(obsExit.cause));
            expect(failure, `${label}: typed InvalidRead failure`).toBeInstanceOf(InvalidRead);
            expect(failure?.problem).toMatch(/^recording\.(tamper|miss)$/);
          }
          await expect(
            cold.publication(target.point.id, pose.instance, "main", target.pub.key),
            `${label}: History.publication refuses with InvalidRead`,
          ).rejects.toSatisfy(
            (error: unknown) =>
              error instanceof InvalidRead &&
              (error.problem === "recording.tamper" || error.problem === "recording.miss"),
          );
        }

        // History.list never crashes on torn entries; marks them unavailable while keeping intact points.
        const listed = await cold.list(docKey);
        expect(listed.points.length).toBeGreaterThanOrEqual(faultKinds.length);
        const unavailablePoints = new Set(listed.unavailable.map((u) => u.point));
        expect(unavailablePoints.has(intact.point.id)).toBe(false);
        for (const label of ["missing", "zero", "truncated", "garbage"] as const) {
          expect(
            unavailablePoints.has(cases.get(label)!.point.id),
            `${label} marked unavailable in History.list`,
          ).toBe(true);
        }
      });

      // P43: Reopen writer and recapture the same bytes for zero + truncated blobs -> heals on disk!
      const writer2 = await settle(openRecordingWriter(stateFixture(dir), identity, bounds));
      try {
        for (const label of ["zero", "truncated"] as const) {
          const target = cases.get(label)!;
          await settle(
            writer2.append(
              {
                input: target.taking.input,
                scope: target.taking.scope,
                outputVersion: target.taking.outputVersion,
              },
              {
                kind: "observed",
                value: JSON.parse(JSON.stringify(target.pub.answer)) as Schema.Json,
              },
            ),
          );
        }
        await settle(writer2.flush);
      } finally {
        await settle(writer2.close);
      }

      await withReader(dir, bounds, async (readerAfterHeal) => {
        const coldAfterHeal = new History(readerAfterHeal, settle);
        for (const label of ["zero", "truncated"] as const) {
          const target = cases.get(label)!;
          const healed = await coldAfterHeal.publication(
            target.point.id,
            pose.instance,
            "main",
            target.pub.key,
          );
          expect(healed, `${label}: healed after recapture`).toMatchObject({
            evaluation: target.pub.answer.evaluation,
          });
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("real child-process SIGKILL mid-capture leaves zero served corrupt entries", async () => {
    const dir = makeTempDir("pe-history-sigkill-");
    const bounds = { maxBytes: 256 * 1024 * 1024, maxTakings: 10_000 };
    const kills = 10;
    const childScript = `
      import { writeSync } from "node:fs";
      import { Effect } from "effect";
      import { captured } from "@pe/host-internal/input-recording";
      import { stateTree } from "@pe/host-contracts/node/service-identity";
      import { nativeCatalogIdentity, openRecordingWriter } from "./src/native-recording.ts";

      const [dir, runIdStr, targetWritesStr] = process.argv.slice(1);
      const runId = Number(runIdStr);
      const targetWrites = Number(targetWritesStr);
      const storage = stateTree(dir).directory("sigkill-bundle");
      const bounds = { maxBytes: 256 * 1024 * 1024, maxTakings: 10000 };
      const id = { build: "h1-wal-crash", catalog: nativeCatalogIdentity() };

      await Effect.runPromise(Effect.gen(function* () {
        const writer = yield* openRecordingWriter(storage, id, bounds);
        let seq = 0;
        for (;;) {
          const payload = { runId, seq, tag: \`r\${runId}-s\${seq}\`, body: "k".repeat(4096) };
          yield* captured(writer, "history.sigkill", Effect.succeed(payload), (exit) =>
            Effect.succeed(
              exit._tag === "Success"
                ? {
                    input: {
                      input: { kind: "publication", key: "sigkill.stream" },
                      scope: "sigkill",
                      outputVersion: "publication-1",
                    },
                    outcome: { kind: "observed", value: exit.value },
                  }
                : null,
            ),
          );
          seq++;
          yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
          if (seq === targetWrites) {
            writeSync(1, "KILL_NOW\\n");
          }
        }
      }));
    `;

    const bundleDir = join(dir, "state", "sigkill-bundle");
    let totalEntriesChecked = 0;
    let totalIntactServed = 0;
    let totalCleanRefusals = 0;
    let totalCorruptServed = 0;

    try {
      for (let k = 0; k < kills; k++) {
        // Vary kill timing across small bursts and checkpoint boundaries.
        const killAt = 15 + ((k * 23) % 140);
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

        // Verify SQLite integrity and every committed entry after SIGKILL.
        const db = openCacheDbSync(join(bundleDir, "cache.db"));
        try {
          const check = db.raw.prepare("PRAGMA integrity_check").get() as
            | { readonly integrity_check?: unknown }
            | undefined;
          expect(check?.integrity_check, `kill ${k}: sqlite integrity_check`).toBe("ok");
        } finally {
          db.close();
        }

        await withReader(bundleDir, bounds, async (reader) => {
          const count = reader.takingCursor();
          for (let cursor = 0; cursor < count; cursor++) {
            const taking = reader.takingAt(cursor);
            if (!taking) continue;
            totalEntriesChecked++;
            const obsExit = await settleExit(reader.observation(taking));
            if (obsExit._tag === "Success") {
              const val = obsExit.value as {
                readonly runId?: unknown;
                readonly seq?: unknown;
                readonly tag?: unknown;
                readonly body?: unknown;
              };
              const valid =
                typeof val?.runId === "number" &&
                typeof val?.seq === "number" &&
                val.tag === `r${val.runId}-s${val.seq}` &&
                typeof val.body === "string" &&
                val.body.length === 4096;
              if (valid) totalIntactServed++;
              else totalCorruptServed++;
            } else {
              const failure = Option.getOrUndefined(Cause.findErrorOption(obsExit.cause));
              if (
                failure instanceof InvalidRead &&
                (failure.problem === "recording.tamper" || failure.problem === "recording.miss")
              ) {
                totalCleanRefusals++;
              } else {
                totalCorruptServed++;
              }
            }
          }
        });
      }

      console.log(
        `SIGKILL_SUMMARY kills=${kills} entriesChecked=${totalEntriesChecked} intactServed=${totalIntactServed} cleanRefusals=${totalCleanRefusals} corruptServed=${totalCorruptServed}`,
      );
      expect(totalEntriesChecked).toBeGreaterThan(0);
      expect(totalIntactServed).toBeGreaterThan(0);
      expect(totalCorruptServed).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("reaching the byte cap stops atomically with zero ready takings missing their observation (HOLD #4)", async () => {
    const dir = makeTempDir("pe-history-cap-atomic-");
    // Fill close to maxBytes in one batch so the next distinct taking crosses the byte cap
    // (the exact failure shape of distinct-default taking #2989 at 41aabfb24).
    const bounds = { maxBytes: 22_000, maxTakings: 100 };
    const writer = await settle(openRecordingWriter(stateFixture(dir), identity, bounds));
    try {
      for (let i = 0; i < 8; i++) {
        const value = { seq: i, body: String(i).repeat(5000) } as Schema.Json;
        await settle(
          captured(writer, "history.cap-atomic", Effect.succeed(value), (exit) =>
            Effect.succeed(
              exit._tag === "Success"
                ? {
                    input: {
                      input: { kind: "publication", key: "cap.distinct" },
                      scope: "cap",
                      outputVersion: "publication-1",
                    },
                    outcome: { kind: "observed", value: exit.value },
                  }
                : null,
            ),
          ),
        );
      }
      await settle(writer.flush);
      expect(writer.truncation?.reason).toBe("full");
    } finally {
      await settle(writer.close);
    }

    await withReader(dir, bounds, async (reader) => {
      const kept = reader.takingCursor();
      expect(kept).toBeGreaterThan(0);
      expect(kept).toBeLessThan(8);
      for (let cursor = 0; cursor < kept; cursor++) {
        const taking = reader.takingAt(cursor);
        expect(taking, `taking at cursor ${cursor} exists`).toBeDefined();
        const obs = await settle(reader.observation(taking!));
        expect(obs, `taking at cursor ${cursor} has intact observation`).toMatchObject({
          seq: cursor,
        });
      }
    });
    rmSync(dir, { recursive: true, force: true });
  });
});
