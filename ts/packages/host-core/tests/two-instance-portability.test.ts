import { eq } from "drizzle-orm";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Scope,
  Stream,
} from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect } from "vite-plus/test";
import {
  ActionJournal,
  AuthorityDb,
  BlobStore,
  CacheDb,
  CheckpointHistory,
  ContentStore,
  Credentials,
  HeavyReadCache,
  HomeRead,
  HomesService,
  HostConfig,
  HostContributions,
  hostCoreLayer,
  identify,
  makeInProcDoor,
  PagePreviewCapturer,
  PrincipalVerifier,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RevitTransport,
  RhvacRunner,
  RunRegistry,
  sha256Hex,
  WorkRead,
  WorkWrite,
  type ContentAddress,
  type RevitSessionRef,
  type RunLifecycle,
} from "../src/index.ts";
import { effectTest } from "./effect-test.ts";
import {
  cacheDbSchema,
  createInMemoryTestLayer,
  decodeWireJson,
  peDbSchema,
} from "./in-memory-layer.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const makeSession = (sessionId: string, pid: number): RevitSessionRef => ({
  sessionId,
  process: { id: pid, startUtcUnixMs: 1_700_000_000_000, instanceId: `inst-${sessionId}` },
  year: 2026,
  sdkSessionId: `sdk-${sessionId}`,
  buildStamp: "test-stamp",
  selector: { lane: "test", serviceName: sessionId, sourceRoot: null, installedRoot: null },
});

const bootTwoHosts = Effect.gen(function* () {
  const a = createInMemoryTestLayer({ serviceName: "host-a" });
  const b = createInMemoryTestLayer({ serviceName: "host-b" });
  const [ctxA, ctxB] = yield* Effect.all([Layer.build(a.layer), Layer.build(b.layer)], {
    concurrency: "unbounded",
  });
  return {
    a: { ctx: ctxA, controls: a.controls },
    b: { ctx: ctxB, controls: b.controls },
  };
});

describe("Gate 3: two-instance portability harness", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url)) {
        throw new Error(`Gate 3 forbids loopback self-HTTP: ${url}`);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  effectTest(
    "1. Database isolation, sync tx rollback, CHECK/trigger enforcement, and CacheDb isolation",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts;
        const authA = Context.get(a.ctx, AuthorityDb);
        const authB = Context.get(b.ctx, AuthorityDb);
        const cacheA = Context.get(a.ctx, CacheDb);
        const cacheB = Context.get(b.ctx, CacheDb);

        // Distinct incarnations & independent discard fence states.
        expect(authA.incarnation).not.toBe(authB.incarnation);
        yield* a.controls.authority.setFence({ open: false, reason: "host-a fenced" });
        expect(yield* authA.fence).toEqual({ open: false, reason: "host-a fenced" });
        expect(yield* authB.fence).toEqual({ open: true, discardedAt: null });

        // Write command, subject (work), and home_write rows in Host A; invisible in Host B.
        const intentSha = sha256Hex("intent-a");
        const fileSha = sha256Hex("file-a");
        yield* authA.tx("seed-a", (tx) => {
          tx.insert(peDbSchema.command)
            .values({
              id: "cmd-a",
              receiptId: "rcpt-a",
              revision: 1,
              key: "work.save",
              intentSha,
              runRef: null,
              state: "running",
              dispatchedMs: 1000,
              receiptJson: JSON.stringify({ id: "rcpt-a" }),
              firstSeq: 1,
              createdMs: 1000,
              updatedMs: 1000,
            })
            .returning({ id: peDbSchema.command.id })
            .all();
          tx.insert(peDbSchema.subject)
            .values({
              kind: "rooms",
              scopeKey: "rooms/doc-1",
              revision: 1,
              schemaVersion: 1,
              sink: "work",
              docJson: JSON.stringify({ rooms: [] }),
              updatedMs: 1000,
            })
            .returning({ id: peDbSchema.subject.id })
            .all();
          tx.insert(peDbSchema.homeWrite)
            .values({
              tier: "user",
              homeId: "home_a",
              relPath: "Settings/ui.json",
              sha256: fileSha,
              priorSha256: null,
              atMs: 1000,
              byJson: JSON.stringify({ kind: "human", via: "local" }),
              state: "applied",
            })
            .returning({ seq: peDbSchema.homeWrite.seq })
            .all();
        });

        expect(yield* authA.read((db) => db.select().from(peDbSchema.command).all())).toHaveLength(
          1,
        );
        expect(yield* authB.read((db) => db.select().from(peDbSchema.command).all())).toHaveLength(
          0,
        );
        expect(yield* authB.read((db) => db.select().from(peDbSchema.subject).all())).toHaveLength(
          0,
        );
        expect(
          yield* authB.read((db) => db.select().from(peDbSchema.homeWrite).all()),
        ).toHaveLength(0);

        // Application throw inside tx rolls back and surfaces as a defect.
        const rollbackExit = yield* Effect.exit(
          authA.tx("rollback-me", (tx) => {
            tx.insert(peDbSchema.kv)
              .values({ ns: "test", key: "rolled-back", value: "1" })
              .returning({ key: peDbSchema.kv.key })
              .all();
            throw new Error("boom-rollback");
          }),
        );
        expect(Exit.isFailure(rollbackExit)).toBe(true);
        if (Exit.isFailure(rollbackExit)) {
          expect(Cause.hasDies(rollbackExit.cause)).toBe(true);
        }
        expect(
          yield* authA.read((db) =>
            db.select().from(peDbSchema.kv).where(eq(peDbSchema.kv.key, "rolled-back")).all(),
          ),
        ).toHaveLength(0);

        // Real SQLite CHECK constraint enforcement -> DbError(code: "constraint").
        const checkFailure = yield* Effect.result(
          authA.tx("bad-check", (tx) =>
            tx
              .insert(peDbSchema.command)
              .values({
                id: "cmd-bad",
                receiptId: "rcpt-bad",
                revision: 1,
                key: "work.save",
                intentSha: "short-not-64-hex",
                runRef: null,
                state: "running",
                dispatchedMs: null,
                receiptJson: "{}",
                firstSeq: 2,
                createdMs: 1000,
                updatedMs: 1000,
              })
              .returning({ id: peDbSchema.command.id })
              .all(),
          ),
        );
        expect(checkFailure._tag).toBe("Failure");
        if (checkFailure._tag === "Failure") {
          expect(checkFailure.failure._tag).toBe("DbError");
          expect(checkFailure.failure.db).toBe("authority");
          expect(checkFailure.failure.code).toBe("constraint");
        }

        // Real pe.db trigger enforcement (command_dispatch_sticky) -> DbError(code: "constraint").
        const triggerFailure = yield* Effect.result(
          authA.tx("clear-dispatch", (tx) =>
            tx
              .update(peDbSchema.command)
              .set({ dispatchedMs: null })
              .where(eq(peDbSchema.command.id, "cmd-a"))
              .returning({ id: peDbSchema.command.id })
              .all(),
          ),
        );
        expect(triggerFailure._tag).toBe("Failure");
        if (triggerFailure._tag === "Failure") {
          expect(triggerFailure.failure.code).toBe("constraint");
        }

        // CacheDb isolation between Host A and Host B.
        yield* cacheA.tx("cache-seed", (tx) =>
          tx
            .insert(cacheDbSchema.blob)
            .values({
              sha256: fileSha,
              kind: "capture",
              sizeBytes: 12,
              createdMs: 1000,
              lastSeenMs: 1000,
            })
            .returning({ sha256: cacheDbSchema.blob.sha256 })
            .all(),
        );
        expect(yield* cacheA.read((db) => db.select().from(cacheDbSchema.blob).all())).toHaveLength(
          1,
        );
        expect(yield* cacheB.read((db) => db.select().from(cacheDbSchema.blob).all())).toHaveLength(
          0,
        );
      }),
  );

  effectTest(
    "2. BlobStore honesty, isolation, missing stream failure, and corruption detection",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts;
        const blobsA = Context.get(a.ctx, BlobStore);
        const blobsB = Context.get(b.ctx, BlobStore);

        const payload = encoder.encode("portable-blob-payload");
        const expectedSha = sha256Hex(payload);

        const ref1 = yield* blobsA.put(payload, true);
        const ref2 = yield* blobsA.put(payload, false);
        expect(ref1.sha256).toBe(expectedSha);
        expect(ref2).toEqual(ref1);
        expect(ref1.sizeBytes).toBe(payload.byteLength);

        // Present in Host A, absent in Host B.
        const gotA = yield* blobsA.get(expectedSha);
        expect(Option.isSome(gotA)).toBe(true);
        if (Option.isSome(gotA)) expect(decoder.decode(gotA.value)).toBe("portable-blob-payload");
        expect(Option.isNone(yield* blobsB.get(expectedSha))).toBe(true);
        expect(Option.isSome(yield* blobsA.stat(expectedSha))).toBe(true);
        expect(Option.isNone(yield* blobsB.stat(expectedSha))).toBe(true);

        // Stream succeeds on Host A, fails `unavailable` before first chunk on Host B.
        const streamedA = yield* Stream.runCollect(blobsA.stream(expectedSha));
        expect(streamedA.length).toBe(1);
        expect(decoder.decode(streamedA[0]!)).toBe("portable-blob-payload");

        const missingStream = yield* Effect.result(Stream.runCollect(blobsB.stream(expectedSha)));
        expect(missingStream._tag).toBe("Failure");
        if (missingStream._tag === "Failure") {
          expect(missingStream.failure._tag).toBe("BlobError");
          expect(missingStream.failure.op).toBe("stream");
          expect(missingStream.failure.code).toBe("unavailable");
        }

        // Corrupting stored bytes causes `get` to fail `corrupt`.
        a.controls.blobs.corrupt(expectedSha, encoder.encode("tampered-bytes"));
        const corruptRead = yield* Effect.result(blobsA.get(expectedSha));
        expect(corruptRead._tag).toBe("Failure");
        if (corruptRead._tag === "Failure") {
          expect(corruptRead.failure._tag).toBe("BlobError");
          expect(corruptRead.failure.code).toBe("corrupt");
        }
      }),
  );

  effectTest(
    "3. ContentStore CAS, opaque homeIds, path validation, and isolated change streams",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts;
        const contentA = Context.get(a.ctx, ContentStore);
        const contentB = Context.get(b.ctx, ContentStore);

        const osPointer = "C:\\Shared\\Projects\\Snowdon\\Pe.Tools";
        a.controls.content.registerPointer(osPointer, { label: "Snowdon" });

        const locatedA = yield* contentA.locate(osPointer);
        const locatedB = yield* contentB.locate(osPointer);
        expect(Option.isSome(locatedA)).toBe(true);
        expect(Option.isNone(locatedB)).toBe(true);
        if (Option.isNone(locatedA)) throw new Error("expected project home on Host A");
        expect(locatedA.value.tier).toBe("project");
        expect(locatedA.value.homeId).not.toContain("C:");
        expect(locatedA.value.homeId).not.toContain("Snowdon");

        const homesA = yield* contentA.homes;
        const userA = homesA.find((h) => h.tier === "user")!;
        const userB = (yield* contentB.homes).find((h) => h.tier === "user")!;
        expect(userA.homeId).not.toBe(userB.homeId);

        // Subscribe to changes on both hosts before writing on Host A.
        const seenA = yield* Queue.unbounded<ContentAddress>();
        const seenB = yield* Queue.unbounded<ContentAddress>();
        yield* Stream.runForEach(contentA.changes, (addr) => Queue.offer(seenA, addr)).pipe(
          Effect.forkScoped,
        );
        yield* Stream.runForEach(contentB.changes, (addr) => Queue.offer(seenB, addr)).pipe(
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const addrA: ContentAddress = {
          tier: "user",
          homeId: userA.homeId,
          relPath: "Settings/ui.json",
        };
        const v1Bytes = encoder.encode('{"theme":"light"}');
        const created = yield* contentA.write(addrA, v1Bytes, { priorSha256: null });
        expect(created.priorSha256).toBeNull();
        expect(created.sha256).toBe(sha256Hex(v1Bytes));

        // Stale precondition (`priorSha256: null` on existing file) fails `conflict` with `actualSha256`.
        const conflict = yield* Effect.result(
          contentA.write(addrA, encoder.encode('{"theme":"dark"}'), { priorSha256: null }),
        );
        expect(conflict._tag).toBe("Failure");
        if (conflict._tag === "Failure") {
          expect(conflict.failure.code).toBe("conflict");
          expect(conflict.failure.actualSha256).toBe(created.sha256);
        }

        // Invalid paths fail `invalid-path`.
        for (const badPath of ["../escape", "a\\b", "C:\\foo", "/leading/slash", "a/../b"]) {
          const res = yield* Effect.result(
            contentA.read({ tier: "user", homeId: userA.homeId, relPath: badPath }),
          );
          expect(res._tag).toBe("Failure");
          if (res._tag === "Failure") {
            expect(res.failure.code).toBe("invalid-path");
          }
        }

        // List and read stay isolated between Host A and Host B.
        const listedA = yield* contentA.list({ tier: "user", homeId: userA.homeId, relPath: "" });
        const listedB = yield* contentB.list({ tier: "user", homeId: userB.homeId, relPath: "" });
        expect(listedA.map((e) => e.address.relPath)).toEqual(["Settings/ui.json"]);
        expect(listedB).toEqual([]);

        // Change hint reached Host A only, never Host B.
        const changeA = yield* Queue.take(seenA);
        expect(changeA).toEqual(addrA);
        yield* Effect.yieldNow;
        expect(yield* Queue.size(seenB)).toBe(0);
      }),
  );

  effectTest(
    "4. RevitTransport concurrent cancel, dedupe, TransportLost + recovery, and isolated roster/SSE",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts;
        const revitA = Context.get(a.ctx, RevitTransport);
        const revitB = Context.get(b.ctx, RevitTransport);

        const sessionA = makeSession("sess-a", 1001);
        const sessionB = makeSession("sess-b", 2002);
        yield* a.controls.revit.addSession(sessionA);
        yield* b.controls.revit.addSession(sessionB);

        // Rosters are completely isolated between Host A and Host B.
        const firstRosterA = yield* Stream.runHead(revitA.roster);
        const firstRosterB = yield* Stream.runHead(revitB.roster);
        expect(Option.getOrThrow(firstRosterA).sessions.map((s) => s.sessionId)).toEqual([
          "sess-a",
        ]);
        expect(Option.getOrThrow(firstRosterB).sessions.map((s) => s.sessionId)).toEqual([
          "sess-b",
        ]);

        // Concurrent cancel: start POST /op/run held mid-flight, send POST /op/:id/cancel concurrently.
        const opId = "op-concurrent-1";
        const hold = yield* a.controls.revit.holdOp(opId);
        const runFiber = yield* revitA
          .exchange("sess-a", {
            method: "POST",
            path: "/op/run",
            body: JSON.stringify({ requestId: opId, key: "duct.size", body: {} }),
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(hold.started);

        // Cancel returns IMMEDIATELY while POST /op/run is still blocked on `hold`!
        const cancelReply = yield* revitA.exchange("sess-a", {
          method: "POST",
          path: `/op/${opId}/cancel`,
        });
        expect(cancelReply.status).toBe(200);
        expect(decodeWireJson<{ verdict: string }>(cancelReply.body).verdict).toBe("cancelled");

        // Release the held run and confirm it reflects cancellation.
        yield* hold.release();
        const runReply = yield* Fiber.join(runFiber);
        expect(decodeWireJson<{ verdict: string }>(runReply.body).verdict).toBe("cancelled");

        // Idempotent requestId dedupe: second POST /op/run with same id does not re-execute.
        const dedupeId = "op-dedupe-1";
        const first = yield* revitA.exchange("sess-a", {
          method: "POST",
          path: "/op/run",
          body: JSON.stringify({ requestId: dedupeId, key: "room.read", body: {} }),
        });
        const second = yield* revitA.exchange("sess-a", {
          method: "POST",
          path: "/op/run",
          body: JSON.stringify({ requestId: dedupeId, key: "room.read", body: {} }),
        });
        expect(decodeWireJson(first.body)).toEqual(decodeWireJson(second.body));
        expect(a.controls.revit.executionCount("sess-a", dedupeId)).toBe(1);

        // TransportLost (sent: "uncertain") followed by GET /op/:id recovery read.
        const recoveryId = "op-recover-1";
        a.controls.revit.failNextExchange("sess-a", "uncertain", { admitBeforeFail: true });
        const lost = yield* Effect.result(
          revitA.exchange("sess-a", {
            method: "POST",
            path: "/op/run",
            body: JSON.stringify({ requestId: recoveryId, key: "sheet.create", body: {} }),
          }),
        );
        expect(lost._tag).toBe("Failure");
        if (lost._tag === "Failure") {
          expect(lost.failure._tag).toBe("TransportLost");
          expect(lost.failure.sent).toBe("uncertain");
        }
        const recovered = yield* revitA.exchange("sess-a", {
          method: "GET",
          path: `/op/${recoveryId}`,
        });
        expect(recovered.status).toBe(200);
        expect(
          decodeWireJson<{ verdict: string; result: { recovered: boolean } }>(recovered.body),
        ).toMatchObject({ verdict: "ok", result: { recovered: true } });

        // Isolated SSE /events between Host A and Host B + 25s silence timeout on TestClock.
        const eventsA = yield* Queue.unbounded<string>();
        const eventsB = yield* Queue.unbounded<string>();
        const streamFiberA = yield* Stream.runForEach(revitA.events("sess-a", "/events"), (ev) =>
          Queue.offer(eventsA, ev),
        ).pipe(Effect.exit, Effect.forkScoped);
        yield* Stream.runForEach(revitB.events("sess-b", "/events"), (ev) =>
          Queue.offer(eventsB, ev),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        yield* a.controls.revit.pushEvent("sess-a", JSON.stringify({ seq: 1, event: "snapshot" }));
        expect(yield* Queue.take(eventsA)).toBe('{"seq":1,"event":"snapshot"}');
        yield* Effect.yieldNow;
        expect(yield* Queue.size(eventsB)).toBe(0);

        // 25s silence fails with TransportLost deterministically via TestClock.
        yield* TestClock.adjust("25 seconds");
        const streamExitA = yield* Fiber.join(streamFiberA);
        expect(Exit.isFailure(streamExitA)).toBe(true);
        if (Exit.isFailure(streamExitA)) {
          const failure = Option.getOrUndefined(Cause.findErrorOption(streamExitA.cause));
          expect(failure?._tag).toBe("TransportLost");
          expect(failure?.sent).toBe("uncertain");
        }
      }),
  );

  effectTest(
    "5. PrincipalVerifier, Credentials, HostConfig, HostContributions, and optional desktop layers",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* bootTwoHosts;
        const verifierA = Context.get(a.ctx, PrincipalVerifier);
        const verifierB = Context.get(b.ctx, PrincipalVerifier);
        const credsA = Context.get(a.ctx, Credentials);
        const credsB = Context.get(b.ctx, Credentials);
        const configA = Context.get(a.ctx, HostConfig);
        const configB = Context.get(b.ctx, HostConfig);
        const contribA = Context.get(a.ctx, HostContributions);
        const previewA = Context.get(a.ctx, PagePreviewCapturer);
        const rhvacA = Context.get(a.ctx, RhvacRunner);

        expect(configA.serviceName).toBe("host-a");
        expect(configB.serviceName).toBe("host-b");
        expect(contribA).toEqual(HostContributions.none);

        // PrincipalVerifier roles & agent fields (`initiator`, `stopRequested`, `ancestors`).
        a.controls.principal.setVerifier((req) => {
          const role = req.headers.get("x-test-role");
          if (role === "owner") return { kind: "person", role: "owner", login: "alice" };
          if (role === "client") return { kind: "person", role: "client", login: "bob" };
          if (role === "agent") {
            return {
              kind: "agent",
              thread: "t-1",
              turn: "turn-2",
              stopRequested: true,
              ancestors: [{ thread: "t-0", turn: "turn-1" }],
              initiator: "owner",
            };
          }
          return { kind: "absent" };
        });

        const owner = yield* verifierA.verify(
          new Request("https://pe.example/api", { headers: { "x-test-role": "owner" } }),
          "local",
        );
        const client = yield* verifierA.verify(
          new Request("https://pe.example/api", { headers: { "x-test-role": "client" } }),
          "tailnet",
        );
        const agent = yield* verifierA.verify(
          new Request("https://pe.example/api", { headers: { "x-test-role": "agent" } }),
          "local",
        );
        const bDefault = yield* verifierB.verify(new Request("https://pe.example/api"), "local");

        expect(owner).toEqual({ kind: "person", role: "owner", login: "alice" });
        expect(client).toEqual({ kind: "person", role: "client", login: "bob" });
        expect(agent).toEqual({
          kind: "agent",
          thread: "t-1",
          turn: "turn-2",
          stopRequested: true,
          ancestors: [{ thread: "t-0", turn: "turn-1" }],
          initiator: "owner",
        });
        expect(bDefault).toEqual({ kind: "absent" });

        // RunLifecycle stream isolation between Host A and Host B.
        const runsA = yield* Queue.unbounded<RunLifecycle>();
        const runsB = yield* Queue.unbounded<RunLifecycle>();
        yield* Stream.runForEach(verifierA.runs, (ev) => Queue.offer(runsA, ev)).pipe(
          Effect.forkScoped,
        );
        yield* Stream.runForEach(verifierB.runs, (ev) => Queue.offer(runsB, ev)).pipe(
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        yield* a.controls.principal.emitRun({
          type: "stop-requested",
          thread: "t-1",
          turn: "turn-2",
        });
        expect(yield* Queue.take(runsA)).toEqual({
          type: "stop-requested",
          thread: "t-1",
          turn: "turn-2",
        });
        yield* Effect.yieldNow;
        expect(yield* Queue.size(runsB)).toBe(0);

        // Credentials header injection & isolation (`absent` on Host B).
        a.controls.credentials.setSlot("openai.api-key", {
          header: "authorization",
          value: "Bearer secret-host-a",
        });
        expect(yield* credsA.status("openai.api-key")).toBe("present");
        expect(yield* credsB.status("openai.api-key")).toBe("absent");

        const authorized = yield* credsA.authorize(
          "openai.api-key",
          new Request("https://api.openai.com/v1/responses"),
        );
        expect(authorized.headers.get("authorization")).toBe("Bearer secret-host-a");

        const missingCred = yield* Effect.result(
          credsB.authorize("openai.api-key", new Request("https://api.openai.com/v1/responses")),
        );
        expect(missingCred._tag).toBe("Failure");
        if (missingCred._tag === "Failure") {
          expect(missingCred.failure._tag).toBe("CredentialError");
          expect(missingCred.failure.code).toBe("absent");
        }

        // Optional desktop layers refuse as `unavailable`.
        const previewRes = yield* Effect.result(
          previewA.capture({
            pageKey: "page:@pages/test",
            html: "<html></html>",
            width: 800,
            origin: "https://pe.example",
            library: () => null,
          }),
        );
        expect(previewRes._tag).toBe("Failure");
        if (previewRes._tag === "Failure") expect(previewRes.failure.code).toBe("unavailable");

        const rhvacRes = yield* Effect.result(rhvacA.run({ op: "open", input: { path: "a.r10" } }));
        expect(rhvacRes._tag).toBe("Failure");
        if (rhvacRes._tag === "Failure") expect(rhvacRes.failure.code).toBe("unavailable");
      }),
  );

  effectTest("6. Loopback fetch poisoner throws on 127.0.0.1 and localhost", () =>
    Effect.sync(() => {
      expect(() => globalThis.fetch("http://127.0.0.1:1234/pe/test")).toThrow(
        /forbids loopback self-HTTP/,
      );
      expect(() => globalThis.fetch("http://localhost:1234/pe/test")).toThrow(
        /forbids loopback self-HTTP/,
      );
    }),
  );

  effectTest(
    "7. Building one InMemoryTestLayer twice yields two completely isolated instances",
    () =>
      Effect.gen(function* () {
        const { layer } = createInMemoryTestLayer();
        const [ctx1, ctx2] = yield* Effect.all([Layer.build(layer), Layer.build(layer)], {
          concurrency: "unbounded",
        });

        const auth1 = Context.get(ctx1, AuthorityDb);
        const auth2 = Context.get(ctx2, AuthorityDb);
        expect(auth1.incarnation).not.toBe(auth2.incarnation);

        const blobs1 = Context.get(ctx1, BlobStore);
        const blobs2 = Context.get(ctx2, BlobStore);
        const ref = yield* blobs1.put(encoder.encode("instance-1-only"));
        expect(Option.isSome(yield* blobs1.get(ref.sha256))).toBe(true);
        expect(Option.isNone(yield* blobs2.get(ref.sha256))).toBe(true);

        const content1 = Context.get(ctx1, ContentStore);
        const content2 = Context.get(ctx2, ContentStore);
        const user1 = (yield* content1.homes).find((h) => h.tier === "user")!;
        const user2 = (yield* content2.homes).find((h) => h.tier === "user")!;
        expect(user1.homeId).not.toBe(user2.homeId);

        yield* content1.write(
          { tier: "user", homeId: user1.homeId, relPath: "Settings/solo.json" },
          encoder.encode('{"solo":true}'),
          { priorSha256: null },
        );
        expect(
          yield* content2.list({ tier: "user", homeId: user2.homeId, relPath: "" }),
        ).toHaveLength(0);
      }),
  );

  effectTest(
    "8. Composed hostCoreLayer + makeInProcDoor boots two isolated hosts through ONE shared MemoMap",
    () =>
      Effect.gen(function* () {
        const memo = yield* Layer.makeMemoMap;
        const scope = yield* Scope.Scope;

        const buildComposed = (serviceName: string) =>
          Effect.gen(function* () {
            const memory = createInMemoryTestLayer({ serviceName });
            const ctx = yield* Layer.buildWithMemoMap(
              hostCoreLayer().pipe(Layer.provideMerge(memory.layer)),
              memo,
              scope,
            );
            const routes = HttpRouter.add(
              "GET",
              "/pe/homes",
              Effect.gen(function* () {
                const id = yield* RequestIdentity;
                const config = yield* HostConfig;
                const homes = yield* (yield* ContentStore).homes.pipe(Effect.orDie);
                return HttpServerResponse.jsonUnsafe({
                  serviceName: config.serviceName,
                  requestId: id.requestId,
                  userHomeId: homes.find((h) => h.tier === "user")?.homeId ?? null,
                });
              }),
            );
            const door = yield* makeInProcDoor(routes).pipe(Effect.provide(ctx));
            return { ctx, door, controls: memory.controls };
          });

        const [hostA, hostB] = yield* Effect.all(
          [buildComposed("composed-a"), buildComposed("composed-b")],
          { concurrency: "unbounded" },
        );

        // Every composed CoreService is strictly distinct across Host A and Host B despite one shared MemoMap.
        const coreTags = [
          RevitFleet,
          RevitRead,
          ActionJournal,
          RunRegistry,
          WorkRead,
          WorkWrite,
          HeavyReadCache,
          CheckpointHistory,
          ReadDoor,
          HomesService,
          HomeRead,
        ] as const;
        for (const tag of coreTags) {
          const svcA = Context.get(hostA.ctx, tag as never);
          const svcB = Context.get(hostB.ctx, tag as never);
          expect(svcA === svcB, `${tag.key} must not be shared across hosts`).toBe(false);
        }

        const idA = yield* identify({ kind: "person", role: "owner" }, "req-a", "local").pipe(
          Effect.provide(hostA.ctx),
        );
        const idB = yield* identify({ kind: "person", role: "owner" }, "req-b", "local").pipe(
          Effect.provide(hostB.ctx),
        );

        const [resA, resB] = yield* Effect.all(
          [
            Effect.promise(() =>
              hostA.door.client(idA).response("homes.get", { params: undefined, query: {} }),
            ).pipe(Effect.flatMap((r) => Effect.promise(() => r.json()))),
            Effect.promise(() =>
              hostB.door.client(idB).response("homes.get", { params: undefined, query: {} }),
            ).pipe(Effect.flatMap((r) => Effect.promise(() => r.json()))),
          ],
          { concurrency: "unbounded" },
        );

        expect(resA).toMatchObject({ serviceName: "composed-a", requestId: "req-a" });
        expect(resB).toMatchObject({ serviceName: "composed-b", requestId: "req-b" });
        expect((resA as { userHomeId: string }).userHomeId).not.toBe(
          (resB as { userHomeId: string }).userHomeId,
        );
      }),
  );
});
