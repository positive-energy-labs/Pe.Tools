import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  BridgeWireRoutes,
  type OpReceiptResponseResult,
  type OpStateResult,
} from "@pe/host-contracts/pe-revit-contract";
import {
  AuthorityDb,
  BlobStore,
  CacheDb,
  ContentStore,
  Credentials,
  PrincipalVerifier,
  RequestIdentity,
  RevitTransport,
  sha256Hex,
  type ContentAddress,
  type RunLifecycle,
  type Sha256,
} from "@pe/host-core";
import { createCasStore } from "@pe/host-internal/cas";
import {
  blob as cacheBlob,
  classifySqliteErrorCode,
  closeSharedPeDb,
  peDbSchema,
} from "@pe/host-internal/sqlite";
import { eq } from "drizzle-orm";
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import type { T3McpSession, T3RunLifecycleEvent } from "../src/control.ts";
import { classifyRevitCliOpState, classifyRevitCliReply } from "../src/local/contributions.ts";
import {
  desktopAuthorityDbLayer,
  desktopBlobStoreLayer,
  desktopCacheDbLayer,
  desktopContentStoreLayer,
  desktopCredentialsLayer,
  desktopPrincipalVerifierLayer,
  desktopRevitTransportLayer,
  makeLocalMcpTools,
  makeRevitLaunchStep,
} from "../src/local/index.ts";
import { SdkBridgeDiscovery, type SdkBridgeSession } from "../src/sdk-bridge-discovery.ts";
import { SDK_REQUEST_ID } from "../src/sdk-dispatch.ts";
import { effectTest } from "./effect-test.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const tempDirs: string[] = [];
const openedPeDbPaths: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pe-port-conformance-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const path of openedPeDbPaths.splice(0)) {
    closeSharedPeDb(path);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── Shared fixture builder parameterized over { in-memory, desktop } ─────────────────────── */

type AdapterKind = "in-memory" | "desktop";

interface ConformanceHarness {
  readonly kind: AdapterKind;
  readonly layer: Layer.Layer<
    AuthorityDb | CacheDb | BlobStore | ContentStore | PrincipalVerifier | Credentials
  >;
  readonly corruptBlob: (sha256: Sha256, bytes: Uint8Array) => void;
  readonly emitRunLifecycle: (event: RunLifecycle) => Effect.Effect<void>;
  readonly setAuthOutage: () => void;
  readonly seedStagingTempFile?: (relDir: string, fileName: string) => void;
  readonly desktopStateBlobsDir?: string;
}

function buildConformanceHarness(kind: AdapterKind): ConformanceHarness {
  if (kind === "in-memory") {
    const inMem = createInMemoryTestLayer({ serviceName: "conformance-mem" });
    inMem.controls.credentials.setSlot("openai.api-key", {
      header: "authorization",
      value: "Bearer sk-conformance-12345678",
    });
    return {
      kind,
      layer: inMem.layer,
      corruptBlob: (sha256, bytes) => inMem.controls.blobs.corrupt(sha256, bytes),
      emitRunLifecycle: (event) => inMem.controls.principal.emitRun(event),
      setAuthOutage: () =>
        inMem.controls.principal.setVerifier(() => {
          throw new Error("auth backend outage");
        }),
    };
  }

  const root = makeTempDir("desktop");
  const peDbPath = join(root, "authority", "pe.db");
  openedPeDbPaths.push(peDbPath);
  const cacheDbPath = join(root, "cache", "cache.db");
  const blobsRoot = join(root, "blobs");
  const userHome = join(root, "homes", "user");
  const firmHome = join(root, "homes", "firm");
  const stateRootDir = join(root, "machine-state");
  const cas = createCasStore(blobsRoot);
  const tree = stateTree(stateRootDir);

  let authOutage = false;
  let lifecycleListener: ((event: T3RunLifecycleEvent) => void) | undefined;

  const layer = Layer.mergeAll(
    desktopAuthorityDbLayer(peDbPath, { walCheckpointInterval: null }),
    desktopCacheDbLayer(cacheDbPath),
    desktopBlobStoreLayer(blobsRoot),
    desktopContentStoreLayer({
      resolveHomes: async () => [
        { tier: "user", root: userHome, label: "User", writable: true },
        { tier: "firm", root: firmHome, label: "Firm", writable: true },
      ],
      locateProject: async () => null,
      subscribeChanges: () => () => {},
      stateRoot: () => tree,
    }),
    desktopPrincipalVerifierLayer({
      port: 4123,
      authenticateRequest: async () => {
        if (authOutage) throw new Error("t3 auth backend down");
        return { kind: "absent" };
      },
      onRunLifecycle: (cb) => {
        lifecycleListener = cb;
        return () => {
          lifecycleListener = undefined;
        };
      },
    }),
    desktopCredentialsLayer({
      env: { OPENAI_API_KEY: "sk-conformance-12345678" },
      stateRoot: () => tree,
      readAnalyticsConfig: () => null,
      readApertureGateway: () => null,
    }),
  );

  return {
    kind,
    layer,
    corruptBlob: (sha256, bytes) => {
      writeFileSync(cas.pathOf(sha256), bytes);
    },
    emitRunLifecycle: (event) =>
      Effect.sync(() => {
        lifecycleListener?.(event);
      }),
    setAuthOutage: () => {
      authOutage = true;
    },
    seedStagingTempFile: (relDir, fileName) => {
      const target = join(userHome, relDir, fileName);
      writeFileSync(target, "staging-bytes");
    },
    desktopStateBlobsDir: join(tree.blobs, "sha256"),
  };
}

function openFdCount(): number | null {
  if (process.platform !== "linux") return null;
  try {
    return readdirSync("/proc/self/fd").length;
  } catch {
    return null;
  }
}

/* ── 1. Shared Port-Contract Conformance Suite ({ InMemory, Desktop }) ────────────────────── */

describe.each<AdapterKind>(["in-memory", "desktop"])("Port conformance (%s)", (kind) => {
  effectTest(
    "AuthorityDb + CacheDb: sync tx, rollback on throw, and immutable outcome trigger",
    () =>
      Effect.gen(function* () {
        const harness = buildConformanceHarness(kind);
        const ctx = yield* Layer.build(harness.layer);
        const authority = Context.get(ctx, AuthorityDb);
        const cache = Context.get(ctx, CacheDb);

        expect(authority.incarnation.length).toBeGreaterThan(0);
        expect(yield* authority.fence).toEqual({ open: true, discardedAt: null });

        const intentSha = sha256Hex("intent-conformance");
        const evidenceSha = sha256Hex("wire-evidence-1");

        // Commit a command + settled native attempt with evidence.
        yield* authority.tx("seed-settled-attempt", (tx) => {
          tx.insert(peDbSchema.command)
            .values({
              id: "cmd-1",
              receiptId: "rcpt-1",
              revision: 1,
              key: "revit.op",
              intentSha,
              runRef: null,
              state: "running",
              dispatchedMs: 1000,
              receiptJson: "{}",
              firstSeq: 1,
              createdMs: 1000,
              updatedMs: 1000,
            })
            .returning({ id: peDbSchema.command.id })
            .all();
          tx.insert(peDbSchema.opAttempt)
            .values({
              commandId: "cmd-1",
              id: "att-1",
              ord: 0,
              kind: "native",
              opKey: "revit.op",
              incarnation: authority.incarnation,
              state: "succeeded",
              dispatchedMs: 1000,
              evidenceSha,
            })
            .returning({ id: peDbSchema.opAttempt.id })
            .all();
        });

        // Application throw inside tx rolls back and surfaces as a defect (never DbError).
        const rollbackExit = yield* Effect.exit(
          authority.tx("rollback-check", (tx) => {
            tx.insert(peDbSchema.kv)
              .values({ ns: "test", key: "must-rollback", value: "1" })
              .returning({ key: peDbSchema.kv.key })
              .all();
            throw new Error("app-throw");
          }),
        );
        expect(Exit.isFailure(rollbackExit)).toBe(true);
        if (Exit.isFailure(rollbackExit)) {
          expect(Cause.hasDies(rollbackExit.cause)).toBe(true);
        }
        expect(
          yield* authority.read((db) =>
            db.select().from(peDbSchema.kv).where(eq(peDbSchema.kv.key, "must-rollback")).all(),
          ),
        ).toHaveLength(0);

        // Real `op_attempt_outcome_immutable` trigger rejects mutating a settled native outcome (kills G3-M3).
        const immutableFailure = yield* Effect.result(
          authority.tx("mutate-settled-outcome", (tx) =>
            tx
              .update(peDbSchema.opAttempt)
              .set({ state: "failed" })
              .where(eq(peDbSchema.opAttempt.id, "att-1"))
              .returning({ id: peDbSchema.opAttempt.id })
              .all(),
          ),
        );
        expect(immutableFailure._tag).toBe("Failure");
        if (immutableFailure._tag === "Failure") {
          expect(immutableFailure.failure._tag).toBe("DbError");
          expect(immutableFailure.failure.db).toBe("authority");
          expect(immutableFailure.failure.code).toBe("constraint");
        }

        // CacheDb sync tx + read work independently.
        const blobSha = sha256Hex("cache-entry");
        yield* cache.tx("seed-cache", (tx) =>
          tx
            .insert(cacheBlob)
            .values({
              sha256: blobSha,
              kind: "capture",
              sizeBytes: 42,
              createdMs: 1000,
              lastSeenMs: 1000,
            })
            .returning({ sha256: cacheBlob.sha256 })
            .all(),
        );
        expect(yield* cache.read((db) => db.select().from(cacheBlob).all())).toHaveLength(1);
      }),
  );

  effectTest(
    "BlobStore: put/get/stat/stream, early stream interruption fd cleanup, and corrupt detection",
    () =>
      Effect.gen(function* () {
        const harness = buildConformanceHarness(kind);
        const ctx = yield* Layer.build(harness.layer);
        const blobs = Context.get(ctx, BlobStore);

        // Multi-chunk (>256 KiB) payload so `Stream.take(1)` interrupts mid-stream on desktop fs.
        const payload = new Uint8Array(256 * 1024);
        for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
        const expectedSha = sha256Hex(payload);

        const ref = yield* blobs.put(payload, true);
        expect(ref).toEqual({ sha256: expectedSha, sizeBytes: payload.byteLength });

        const st = yield* blobs.stat(expectedSha);
        expect(st).toEqual(Option.some(ref));

        const got = yield* blobs.get(expectedSha);
        expect(Option.isSome(got)).toBe(true);
        if (Option.isSome(got)) expect(sha256Hex(got.value)).toBe(expectedSha);

        // Full stream collects identical bytes.
        const chunks = yield* Stream.runCollect(blobs.stream(expectedSha));
        const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
        expect(total).toBe(payload.byteLength);

        // Missing blob fails `unavailable` before first chunk.
        const missingSha = sha256Hex("does-not-exist");
        expect(Option.isNone(yield* blobs.get(missingSha))).toBe(true);
        const missingStream = yield* Effect.result(Stream.runCollect(blobs.stream(missingSha)));
        expect(missingStream._tag).toBe("Failure");
        if (missingStream._tag === "Failure") {
          expect(missingStream.failure._tag).toBe("BlobError");
          expect(missingStream.failure.op).toBe("stream");
          expect(missingStream.failure.code).toBe("unavailable");
        }

        // Repeated early stream interruption (`Stream.take(1)`) must NOT leak FileHandle fds (P-020).
        const beforeFds = openFdCount();
        for (let i = 0; i < 40; i++) {
          const firstChunk = yield* Stream.runCollect(
            blobs.stream(expectedSha).pipe(Stream.take(1)),
          );
          expect(firstChunk.length).toBe(1);
        }
        const afterFds = openFdCount();
        if (beforeFds !== null && afterFds !== null) {
          expect(afterFds - beforeFds).toBeLessThan(10);
        }

        // Tampering stored bytes causes `get` to fail `corrupt`.
        harness.corruptBlob(expectedSha, encoder.encode("tampered"));
        const corrupt = yield* Effect.result(blobs.get(expectedSha));
        expect(corrupt._tag).toBe("Failure");
        if (corrupt._tag === "Failure") {
          expect(corrupt.failure._tag).toBe("BlobError");
          expect(corrupt.failure.code).toBe("corrupt");
        }
      }),
  );

  effectTest(
    "ContentStore: CAS write, conflict actualSha256, staging .tmp filter, remove + read",
    () =>
      Effect.gen(function* () {
        const harness = buildConformanceHarness(kind);
        const ctx = yield* Layer.build(harness.layer);
        const content = Context.get(ctx, ContentStore);

        const homes = yield* content.homes;
        const user = homes.find((h) => h.tier === "user")!;
        expect(user).toBeDefined();
        expect(user.homeId).toMatch(/^home_[0-9a-f]{16}$/);

        const addr: ContentAddress = {
          tier: "user",
          homeId: user.homeId,
          relPath: "Settings/ui.json",
        };

        // First-save create (`priorSha256: null`).
        const v1Bytes = encoder.encode('{"v":1}');
        const created = yield* content.write(addr, v1Bytes, { priorSha256: null });
        expect(created.priorSha256).toBeNull();
        expect(created.sha256).toBe(sha256Hex(v1Bytes));

        // Concurrent creator (`priorSha256: null` on existing file) fails `conflict` with `actualSha256`.
        const conflictCreate = yield* Effect.result(
          content.write(addr, encoder.encode('{"v":2}'), { priorSha256: null }),
        );
        expect(conflictCreate._tag).toBe("Failure");
        if (conflictCreate._tag === "Failure") {
          expect(conflictCreate.failure.code).toBe("conflict");
          expect(conflictCreate.failure.actualSha256).toBe(created.sha256);
        }

        // CAS overwrite succeeds and (on desktop) rests prior bytes in the ADR 0037 rule-7 blob store (P-016).
        const v2Bytes = encoder.encode('{"v":2}');
        const updated = yield* content.write(addr, v2Bytes, { priorSha256: created.sha256 });
        expect(updated.priorSha256).toBe(created.sha256);
        expect(updated.sha256).toBe(sha256Hex(v2Bytes));
        if (harness.desktopStateBlobsDir) {
          const restedPath = join(harness.desktopStateBlobsDir, created.sha256);
          expect(readFileSync(restedPath, "utf8")).toBe('{"v":1}');
        }

        // Seed both `name.<uuid>.tmp` (writeHome staging) and `.name.<uuid>.tmp` files on desktop; `list` must exclude both (P-016).
        harness.seedStagingTempFile?.(
          "Settings",
          "ui.json.11111111-2222-3333-4444-555555555555.tmp",
        );
        harness.seedStagingTempFile?.(
          "Settings",
          ".ui.json.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp",
        );

        const listed = yield* content.list({ tier: "user", homeId: user.homeId, relPath: "" });
        expect(listed.map((e) => e.address.relPath)).toEqual(["Settings/ui.json"]);

        // `remove` rejects stale precondition with `conflict` + `actualSha256`, then deletes on match.
        const badRemove = yield* Effect.result(
          content.remove(addr, { priorSha256: created.sha256 }),
        );
        expect(badRemove._tag).toBe("Failure");
        if (badRemove._tag === "Failure") {
          expect(badRemove.failure.code).toBe("conflict");
          expect(badRemove.failure.actualSha256).toBe(updated.sha256);
        }
        yield* content.remove(addr, { priorSha256: updated.sha256 });
        expect(Option.isNone(yield* content.read(addr))).toBe(true);
      }),
  );

  effectTest(
    "PrincipalVerifier + Credentials: outage fails closed, runs stream, credential attach",
    () =>
      Effect.gen(function* () {
        const harness = buildConformanceHarness(kind);
        const ctx = yield* Layer.build(harness.layer);
        const verifier = Context.get(ctx, PrincipalVerifier);
        const creds = Context.get(ctx, Credentials);

        // Auth outage must resolve to `{ kind: "rejected" }`, never fail or return `"absent"`.
        harness.setAuthOutage();
        const verdict = yield* verifier.verify(
          new Request("http://127.0.0.1:4123/pe/status"),
          "local",
        );
        expect(verdict).toEqual({ kind: "rejected" });

        // `runs` lifecycle stream delivers events.
        const seenRuns = yield* Queue.unbounded<RunLifecycle>();
        yield* Stream.runForEach(verifier.runs, (ev) => Queue.offer(seenRuns, ev)).pipe(
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* harness.emitRunLifecycle({ type: "stop-requested", thread: "t-9", turn: "turn-3" });
        expect(yield* Queue.take(seenRuns)).toEqual({
          type: "stop-requested",
          thread: "t-9",
          turn: "turn-3",
        });

        // Credentials present vs absent.
        expect(yield* creds.status("openai.api-key")).toBe("present");
        expect(yield* creds.status("unknown.slot")).toBe("absent");
        const req = new Request("https://api.openai.com/v1/responses");
        const authorized = yield* creds.authorize("openai.api-key", req);
        expect(authorized.headers.get("authorization")).toBe("Bearer sk-conformance-12345678");
        expect(req.headers.has("authorization")).toBe(false);
      }),
  );
});

/* ── 2. Desktop Security, Data Integrity & Wire Invariants (P-013–P-020) ──────────────────── */

describe("Desktop adapter invariants (P-013 to P-020)", () => {
  effectTest(
    "P-013: PrincipalVerifier enforces initiatingRole and direct-loopback bearer admission",
    () =>
      Effect.gen(function* () {
        const sessions = new Map<string, T3McpSession>([
          [
            "tok-owner",
            {
              thread: "th-1",
              turn: "tu-1",
              stopRequested: false,
              ancestors: [],
              initiatingRole: "owner",
            },
          ],
          [
            "tok-client",
            {
              thread: "th-2",
              turn: "tu-2",
              stopRequested: false,
              ancestors: [{ thread: "th-root", turn: "tu-root" }],
              initiatingRole: "client",
            },
          ],
          [
            "tok-guest",
            {
              thread: "th-3",
              turn: null,
              stopRequested: false,
              ancestors: [],
              initiatingRole: "guest",
            },
          ],
        ]);

        const rawMap = new WeakMap<Request, IncomingMessage>();
        const ctx = yield* Layer.build(
          desktopPrincipalVerifierLayer({
            port: 4123,
            resolveMcpSession: async (bearer) => {
              if (bearer === "tok-boom") throw new Error("t3 session lookup failed");
              return sessions.get(bearer);
            },
            rawRequestOf: (req) => rawMap.get(req),
          }),
        );
        const verifier = Context.get(ctx, PrincipalVerifier);

        const loopbackReq = (token: string, extraHeaders: Record<string, string> = {}) =>
          new Request("http://127.0.0.1:4123/pe/mcp", {
            headers: {
              host: "127.0.0.1:4123",
              authorization: `Bearer ${token}`,
              ...extraHeaders,
            },
          });

        // Valid direct-loopback client turn MUST keep `initiator: "client"` (kills initiatingRole -> "owner" mutant!).
        const clientVerdict = yield* verifier.verify(loopbackReq("tok-client"), "local");
        expect(clientVerdict).toEqual({
          kind: "agent",
          thread: "th-2",
          turn: "tu-2",
          stopRequested: false,
          ancestors: [{ thread: "th-root", turn: "tu-root" }],
          initiator: "client",
        });

        // Guest initiatingRole MUST NOT escalate to "owner".
        const guestVerdict = yield* verifier.verify(loopbackReq("tok-guest"), "local");
        expect(guestVerdict).toMatchObject({ kind: "agent", initiator: "guest" });

        // Valid owner turn succeeds on direct loopback.
        const ownerVerdict = yield* verifier.verify(loopbackReq("tok-owner"), "local");
        expect(ownerVerdict).toMatchObject({ kind: "agent", initiator: "owner" });

        // Forwarding/proxy headers on loopback MUST BE REJECTED (Tailscale Serve / reverse proxy).
        const proxyHeaders: ReadonlyArray<Record<string, string>> = [
          { "x-forwarded-for": "100.64.0.2" },
          { forwarded: "for=100.64.0.2" },
          { via: "1.1 tailscale-serve" },
          { "x-real-ip": "100.64.0.2" },
          { "tailscale-user-login": "alice@example.com" },
        ];
        for (const proxyHeader of proxyHeaders) {
          expect(yield* verifier.verify(loopbackReq("tok-owner", proxyHeader), "local")).toEqual({
            kind: "rejected",
          });
        }

        // Wrong Host or missing Host MUST BE REJECTED.
        for (const badHost of ["localhost:4123", "127.0.0.1:9999", "evil.example:4123"]) {
          expect(
            yield* verifier.verify(loopbackReq("tok-owner", { host: badHost }), "local"),
          ).toEqual({ kind: "rejected" });
        }
        expect(
          yield* verifier.verify(
            new Request("http://127.0.0.1:4123/pe/mcp", {
              headers: { authorization: "Bearer tok-owner" },
            }),
            "local",
          ),
        ).toEqual({ kind: "rejected" });

        // Browser headers (`origin`, `sec-fetch-site`) MUST BE REJECTED.
        expect(
          yield* verifier.verify(
            loopbackReq("tok-owner", { origin: "http://127.0.0.1:4123" }),
            "local",
          ),
        ).toEqual({ kind: "rejected" });
        expect(
          yield* verifier.verify(
            loopbackReq("tok-owner", { "sec-fetch-site": "same-origin" }),
            "local",
          ),
        ).toEqual({ kind: "rejected" });

        // Non-local `via` or non-loopback raw socket peer MUST BE REJECTED.
        expect(yield* verifier.verify(loopbackReq("tok-owner"), "tailnet")).toEqual({
          kind: "rejected",
        });
        const spoofedSocketReq = loopbackReq("tok-owner");
        rawMap.set(spoofedSocketReq, {
          headers: { host: "127.0.0.1:4123", authorization: "Bearer tok-owner" },
          socket: { remoteAddress: "100.64.0.5" },
        } as unknown as IncomingMessage);
        expect(yield* verifier.verify(spoofedSocketReq, "local")).toEqual({ kind: "rejected" });

        // Auth outage on resolveMcpSession returns `{ kind: "rejected" }`.
        expect(yield* verifier.verify(loopbackReq("tok-boom"), "local")).toEqual({
          kind: "rejected",
        });

        // Missing or unknown `initiatingRole` at runtime MUST fail closed to `{ kind: "rejected" }` (kills P013-M3).
        const badRoleCtx = yield* Layer.build(
          desktopPrincipalVerifierLayer({
            port: 4123,
            resolveMcpSession: async (bearer) =>
              ({
                thread: "th-bad",
                turn: "tu-bad",
                stopRequested: false,
                ancestors: [],
                initiatingRole: bearer === "tok-missing-role" ? undefined : "admin",
              }) as unknown as T3McpSession,
          }),
        );
        const badRoleVerifier = Context.get(badRoleCtx, PrincipalVerifier);
        expect(yield* badRoleVerifier.verify(loopbackReq("tok-missing-role"), "local")).toEqual({
          kind: "rejected",
        });
        expect(yield* badRoleVerifier.verify(loopbackReq("tok-unknown-role"), "local")).toEqual({
          kind: "rejected",
        });

        // Missing `port` option fails closed on bearer admission.
        const noPortCtx = yield* Layer.build(
          desktopPrincipalVerifierLayer({
            resolveMcpSession: async (b) => sessions.get(b),
          }),
        );
        expect(
          yield* Context.get(noPortCtx, PrincipalVerifier).verify(
            loopbackReq("tok-owner"),
            "local",
          ),
        ).toEqual({ kind: "rejected" });
      }),
  );

  test("P-014: classifyRevitCliReply + classifyRevitCliOpState enforce sdk-dispatch safety invariants", () => {
    const rawArgv = ["session", "start", "--request-id", SDK_REQUEST_ID];
    const args = ["session", "start", "--request-id", "req-1"];

    // 1. Mismatched or missing requestId on every terminal state MUST map to `unknown` (kills P014-M1).
    for (const terminalResult of [
      { state: "ok", requestId: "req-OTHER" },
      { state: "failed", requestId: "req-OTHER" },
      { state: "cancelled", requestId: "req-OTHER" },
      { state: "refused", requestId: "req-OTHER", legs: [{ step: "launch" }] },
      { state: "ok" },
    ]) {
      expect(
        classifyRevitCliReply(rawArgv, args, "req-1", {
          exitCode: terminalResult.state === "ok" ? 0 : 1,
          diagnostics: [],
          result: terminalResult,
        }),
      ).toMatchObject({ kind: "unknown", dispatched: true });
    }

    // Matching requestId on terminal `ok` settles as `succeeded`.
    expect(
      classifyRevitCliReply(rawArgv, args, "req-1", {
        exitCode: 0,
        diagnostics: [],
        result: { state: "ok", requestId: "req-1", value: 42 },
      }),
    ).toEqual({ kind: "succeeded", result: { state: "ok", requestId: "req-1", value: 42 } });

    // 2. Legless `refused`/`bad-invocation` without `doc` or explicit `NOT_DISPATCHED` MUST map to `unknown`.
    expect(
      classifyRevitCliReply(rawArgv, args, "req-1", {
        exitCode: 1,
        diagnostics: [{ code: "session.some-unknown-refusal", detail: "ambiguous" }],
        result: { state: "refused", requestId: "req-1", legs: [] },
      }),
    ).toMatchObject({ kind: "unknown", dispatched: false });

    expect(
      classifyRevitCliReply(rawArgv, args, "req-1", {
        exitCode: 1,
        diagnostics: [],
        result: { state: "bad-invocation", requestId: "req-1" },
      }),
    ).toMatchObject({ kind: "unknown", dispatched: false });

    // 3. Legless `refused` WITH explicit `NOT_DISPATCHED` or `doc` maps to `refused` (unless requestId mismatches!).
    expect(
      classifyRevitCliReply(rawArgv, args, "req-1", {
        exitCode: 1,
        diagnostics: [{ code: "op.stale-expectation", detail: "session exists" }],
        result: { state: "refused", requestId: "req-1" },
      }),
    ).toMatchObject({ kind: "refused" });

    expect(
      classifyRevitCliReply(rawArgv, args, "req-1", {
        exitCode: 1,
        diagnostics: [{ code: "op.stale-expectation", detail: "wrong id" }],
        result: { state: "refused", requestId: "req-OTHER" },
      }),
    ).toMatchObject({ kind: "unknown", dispatched: false });

    expect(
      classifyRevitCliReply(
        ["doc", "open", "--request-id", SDK_REQUEST_ID],
        ["doc", "open", "--request-id", "req-1"],
        "req-1",
        {
          exitCode: 1,
          diagnostics: [{ code: "doc.locked", detail: "busy" }],
          result: { state: "refused", requestId: "req-1" },
        },
      ),
    ).toMatchObject({ kind: "refused" });

    // 4. `refused` WITH legs maps to terminal `failed` (409), never retryable `refused`.
    expect(
      classifyRevitCliReply(rawArgv, args, "req-1", {
        exitCode: 1,
        diagnostics: [{ code: "op.stale-expectation", detail: "after leg" }],
        result: { state: "refused", requestId: "req-1", legs: [{ step: "launch" }] },
      }),
    ).toMatchObject({ kind: "failed", status: 409 });

    // 5. `opState` MUST NOT treat `failed`/`refused` as terminal without `response` (except `op.unknown-request`).
    const stateOnly = (state: OpStateResult["state"]): OpStateResult => ({
      requestId: "req-1",
      state,
      dialogs: null,
    });

    expect(
      classifyRevitCliOpState("req-1", {
        exitCode: 1,
        diagnostics: [],
        result: stateOnly("failed"),
      }),
    ).toMatchObject({ kind: "unknown", dispatched: true });

    expect(
      classifyRevitCliOpState("req-1", {
        exitCode: 1,
        diagnostics: [],
        result: stateOnly("refused"),
      }),
    ).toMatchObject({ kind: "unknown", dispatched: true });

    expect(
      classifyRevitCliOpState("req-1", {
        exitCode: 1,
        diagnostics: [{ code: "op.unknown-request", detail: "not admitted" }],
        result: stateOnly("refused"),
      }),
    ).toMatchObject({ kind: "refused" });

    // 6. `opState` with mismatched requestId MUST map to `unknown`.
    expect(
      classifyRevitCliOpState("req-1", {
        exitCode: 0,
        diagnostics: [],
        result: { ...stateOnly("ok"), requestId: "req-OTHER" },
      }),
    ).toMatchObject({ kind: "unknown", dispatched: true });

    // 7. `opState` with `abandoned` + `op.process-dead`: doc op -> 410 failed; supervisor -> unknown.
    expect(
      classifyRevitCliOpState("req-1", {
        exitCode: 1,
        diagnostics: [{ code: "op.process-dead", detail: "revit exited" }],
        result: stateOnly("abandoned"),
      }),
    ).toMatchObject({ kind: "failed", status: 410 });

    const supervisorAbandoned = {
      requestId: "req-1",
      state: "abandoned",
      receipt: {
        requestId: "req-1",
        key: "session.start",
        verdict: "abandoned",
      },
    } as unknown as OpReceiptResponseResult;
    expect(
      classifyRevitCliOpState("req-1", {
        exitCode: 1,
        diagnostics: [{ code: "op.process-dead", detail: "cli exited" }],
        result: supervisorAbandoned,
      }),
    ).toMatchObject({ kind: "unknown", dispatched: true });

    // 8. `opState` with `failed` + non-null `response` -> terminal `failed` (502).
    const failedWithResponse = {
      requestId: "req-1",
      state: "failed",
      receipt: {
        requestId: "req-1",
        key: "doc.sync",
        verdict: "failed",
      },
      response: { code: "doc.boom", detail: "failed" },
    } as unknown as OpReceiptResponseResult;
    expect(
      classifyRevitCliOpState("req-1", {
        exitCode: 1,
        diagnostics: [],
        result: failedWithResponse,
      }),
    ).toMatchObject({ kind: "failed", status: 502 });
  });

  effectTest("P-014: makeRevitLaunchStep rejects invalid step input as refused", () =>
    Effect.gen(function* () {
      const step = makeRevitLaunchStep();
      const outcome = yield* step.dispatch({ requestId: "req-1", key: "bad", input: {} });
      expect(outcome.kind).toBe("refused");
    }),
  );

  effectTest(
    "P-015: desktopAuthorityDbLayer reuses sharedPeDb incarnation without flipping dispatched attempts",
    () =>
      Effect.gen(function* () {
        const dir = makeTempDir("p015");
        const dbPath = join(dir, "pe.db");
        openedPeDbPaths.push(dbPath);

        const ctx1 = yield* Layer.build(desktopAuthorityDbLayer(dbPath));
        const auth1 = Context.get(ctx1, AuthorityDb);
        const intentSha = sha256Hex("p015-intent");

        yield* auth1.tx("seed-dispatched", (tx) => {
          tx.insert(peDbSchema.command)
            .values({
              id: "cmd-p015",
              receiptId: "rcpt-p015",
              revision: 1,
              key: "revit.run",
              intentSha,
              runRef: null,
              state: "running",
              dispatchedMs: 1000,
              receiptJson: "{}",
              firstSeq: 1,
              createdMs: 1000,
              updatedMs: 1000,
            })
            .returning({ id: peDbSchema.command.id })
            .all();
          tx.insert(peDbSchema.opAttempt)
            .values({
              commandId: "cmd-p015",
              id: "att-p015",
              ord: 0,
              kind: "native",
              opKey: "revit.run",
              incarnation: auth1.incarnation,
              state: "dispatched",
              dispatchedMs: 1000,
              evidenceSha: null,
            })
            .returning({ id: peDbSchema.opAttempt.id })
            .all();
        });

        // Building a second desktopAuthorityDbLayer for the same path MUST reuse the singleton handle & incarnation.
        const ctx2 = yield* Layer.build(desktopAuthorityDbLayer(dbPath));
        const auth2 = Context.get(ctx2, AuthorityDb);
        expect(auth2.incarnation).toBe(auth1.incarnation);

        const rows = yield* auth2.read((db) =>
          db
            .select()
            .from(peDbSchema.opAttempt)
            .where(eq(peDbSchema.opAttempt.id, "att-p015"))
            .all(),
        );
        expect(rows[0]?.state).toBe("dispatched");
      }),
  );

  effectTest(
    "P-017: desktopRevitTransportLayer honors eventsSilenceTimeout over real loopback HTTP server",
    () =>
      Effect.gen(function* () {
        const token = "secret-bridge-token";
        const sseServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: Server; readonly port: number }>((resolve) => {
                const server = createServer((req, res) => {
                  if (req.headers[BridgeWireRoutes.TokenHeader.toLowerCase()] !== token) {
                    res.writeHead(401);
                    res.end("unauthorized");
                    return;
                  }
                  if (req.url === "/op/run" && req.method === "POST") {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ verdict: "ok" }));
                    return;
                  }
                  if (req.url === "/events-hang-headers") {
                    // Intentionally hold headers open to prove `eventsSilenceTimeout` (not hardcoded 7s) fires.
                    return;
                  }
                  if (req.url === "/events-one-then-silent") {
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    res.write('data: {"seq":1}\n\n');
                    return;
                  }
                  res.writeHead(404);
                  res.end();
                });
                server.listen(0, "127.0.0.1", () => {
                  resolve({ server, port: (server.address() as AddressInfo).port });
                });
              }),
          ),
          ({ server }) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.closeAllConnections();
                  server.close(() => resolve());
                }),
            ),
        );

        const session: SdkBridgeSession = {
          sessionId: "sess-loopback",
          sdkSessionId: "sdk-loopback",
          processId: 4242,
          processStartUtc: "2026-12-12T00:00:00.000Z",
          processStartUtcUnixMs: Date.parse("2026-12-12T00:00:00.000Z"),
          year: 2026,
          instanceId: "inst-loopback",
          port: sseServer.port,
          token,
        };

        const discoveryLayer = Layer.succeed(
          SdkBridgeDiscovery,
          Effect.succeed({ sessions: [session], unreadable: new Set<string>(), complete: true }),
        );
        const ctx = yield* Layer.build(
          desktopRevitTransportLayer({
            pollInterval: "60 seconds",
            eventsSilenceTimeout: "150 millis",
          }).pipe(Layer.provide(discoveryLayer)),
        );
        const transport = Context.get(ctx, RevitTransport);

        // Exchange attaches private token header and returns status + body.
        const reply = yield* transport.exchange("sess-loopback", {
          method: "POST",
          path: "/op/run",
          body: JSON.stringify({ requestId: "r1" }),
        });
        expect(reply.status).toBe(200);
        expect(JSON.parse(decoder.decode(reply.body))).toEqual({ verdict: "ok" });

        // Hanging SSE connect MUST honor `eventsSilenceTimeout` (150ms), NOT hardcoded 7s.
        const hangFiber = yield* Stream.runCollect(
          transport.events("sess-loopback", "/events-hang-headers"),
        ).pipe(Effect.result, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("150 millis");
        const hangResult = yield* Fiber.join(hangFiber);
        expect(hangResult._tag).toBe("Failure");
        if (hangResult._tag === "Failure") {
          expect(hangResult.failure._tag).toBe("TransportLost");
          expect(hangResult.failure.sent).toBe("uncertain");
        }

        // Live SSE delivers first event, then fails `TransportLost` after `eventsSilenceTimeout` of silence.
        const seen = yield* Queue.unbounded<string>();
        const sseFiber = yield* Stream.runForEach(
          transport.events("sess-loopback", "/events-one-then-silent"),
          (ev) => Queue.offer(seen, ev),
        ).pipe(Effect.result, Effect.forkChild);
        expect(yield* Queue.take(seen)).toBe('{"seq":1}');
        yield* TestClock.adjust("150 millis");
        const sseResult = yield* Fiber.join(sseFiber);
        expect(sseResult._tag).toBe("Failure");
        if (sseResult._tag === "Failure") {
          expect(sseResult.failure._tag).toBe("TransportLost");
        }
      }),
  );

  effectTest(
    "P-017: desktopCredentialsLayer avoids live Aperture probes and fake POSTHOG_API_KEY env",
    () =>
      Effect.gen(function* () {
        const dir = makeTempDir("p017-creds");
        const ctx = yield* Layer.build(
          desktopCredentialsLayer({
            // Even if POSTHOG_API_KEY is in env, PostHog comes only from analyticsConfig (never env).
            env: { POSTHOG_API_KEY: "phc_fake_12345678" },
            stateRoot: () => stateTree(dir),
            readAnalyticsConfig: () => null,
            // Unreachable origin: status("aperture") must NOT probe the network.
            readApertureGateway: () => "http://127.0.0.1:1",
          }),
        );
        const creds = Context.get(ctx, Credentials);

        expect(yield* creds.status("posthog.api-key")).toBe("absent");
        expect(yield* creds.status("aperture")).toBe("present");
        expect(yield* creds.status("aperture.gateway")).toBe("present");

        const rewritten = yield* creds.authorize(
          "aperture",
          new Request("https://api.anthropic.com/v1/messages?beta=true"),
        );
        expect(rewritten.url).toBe("http://127.0.0.1:1/v1/messages?beta=true");
      }),
  );

  effectTest(
    "P-017: makeLocalMcpTools derives writes metadata and runs inside withInvocationContext",
    () =>
      Effect.gen(function* () {
        let observedContextHeader: string | undefined;
        const loopback = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: Server; readonly port: number }>((resolve) => {
                const server = createServer((req, res) => {
                  const header = req.headers["x-pe-context"];
                  observedContextHeader = Array.isArray(header) ? header.join(",") : header;
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(JSON.stringify({ ok: true, title: "Snapshot" }));
                });
                server.listen(0, "127.0.0.1", () => {
                  resolve({ server, port: (server.address() as AddressInfo).port });
                });
              }),
          ),
          ({ server }) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.closeAllConnections();
                  server.close(() => resolve());
                }),
            ),
        );

        const tools = makeLocalMcpTools({
          hostBaseUrl: `http://127.0.0.1:${loopback.port}`,
          headers: { "x-pe-context": "ctx-local-mcp-1" },
        });
        const byName = new Map(tools.map((t) => [t.name, t]));
        expect(byName.get("revit_docs_search")?.writes).toBe(false);
        expect(byName.get("read_document")?.writes).toBe(false);
        expect(byName.get("browser_snapshot")?.writes).toBe(false);
        expect(byName.get("browser_open")?.writes).toBe(true);
        expect(byName.get("browser_act")?.writes).toBe(true);

        const snapshotTool = byName.get("browser_snapshot")!;
        const result = yield* snapshotTool.run({}).pipe(
          Effect.provideService(RequestIdentity, {
            requestId: "req-mcp-1",
            caller: { kind: "human", via: "local" },
            readOnly: false,
          }),
        );
        expect(result).toEqual({ ok: true, title: "Snapshot" });
        expect(observedContextHeader).toBe("ctx-local-mcp-1");
      }),
  );

  test("SQLite error classifier does not misclassify table names mentioning op_attempt_ as constraint", () => {
    expect(
      classifySqliteErrorCode({
        code: "ERR_SQLITE_ERROR",
        errcode: 1,
        message: "no such table: op_attempt_x",
      }),
    ).toBe("unknown");
    expect(
      classifySqliteErrorCode({
        code: "ERR_SQLITE_ERROR",
        errcode: 1,
        message: "no such column: command_dispatch_sticky",
      }),
    ).toBe("unknown");
    expect(
      classifySqliteErrorCode({
        code: "ERR_SQLITE_ERROR",
        errcode: 1811,
        message: "op_attempt_outcome_immutable: a settled native outcome is final",
      }),
    ).toBe("constraint");
  });

  effectTest("P-018: InMemoryTestLayer built twice yields two completely isolated instances", () =>
    Effect.gen(function* () {
      const { layer } = createInMemoryTestLayer();
      const ctx1 = yield* Layer.build(layer);
      const ctx2 = yield* Layer.build(layer);

      // AuthorityDb: distinct incarnations + isolated tables.
      const auth1 = Context.get(ctx1, AuthorityDb);
      const auth2 = Context.get(ctx2, AuthorityDb);
      expect(auth1.incarnation).not.toBe(auth2.incarnation);
      yield* auth1.tx("write-1", (tx) =>
        tx
          .insert(peDbSchema.kv)
          .values({ ns: "iso", key: "k", value: "v1" })
          .returning({ key: peDbSchema.kv.key })
          .all(),
      );
      expect(yield* auth2.read((db) => db.select().from(peDbSchema.kv).all())).toHaveLength(0);

      // BlobStore: blob put into ctx1 is invisible in ctx2.
      const blobs1 = Context.get(ctx1, BlobStore);
      const blobs2 = Context.get(ctx2, BlobStore);
      const ref = yield* blobs1.put(encoder.encode("only-in-1"));
      expect(Option.isSome(yield* blobs1.get(ref.sha256))).toBe(true);
      expect(Option.isNone(yield* blobs2.get(ref.sha256))).toBe(true);

      // ContentStore: distinct homeIds + isolated files.
      const content1 = Context.get(ctx1, ContentStore);
      const content2 = Context.get(ctx2, ContentStore);
      const user1 = (yield* content1.homes).find((h) => h.tier === "user")!;
      const user2 = (yield* content2.homes).find((h) => h.tier === "user")!;
      expect(user1.homeId).not.toBe(user2.homeId);

      yield* content1.write(
        { tier: "user", homeId: user1.homeId, relPath: "Settings/only1.json" },
        encoder.encode("{}"),
        { priorSha256: null },
      );
      expect(
        yield* content2.list({ tier: "user", homeId: user2.homeId, relPath: "" }),
      ).toHaveLength(0);
    }),
  );
});
