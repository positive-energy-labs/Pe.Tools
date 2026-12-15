/**
 * Stop at the desktop host's live `@pe/host-core` doors (ADR 0038, P-024), with zero mocks:
 * - Real `RunRegistry` + `writer()` + `WorkWrite` + real `/actions/blobs` HTTP route (`blobUploadRoute`)
 * - Real `ActionJournal` + `RevitFleet` + `desktopRevitTransportLayer` over a real loopback HTTP+SSE bridge
 *   and a tmpdir `pe.db` with a write gate on `AuthorityDb.tx`
 *
 * Proves:
 * 1. A stopped or ended Pea turn never writes Work or stages an upload (`run.closed` / `run.none` 403),
 *    while a human and an open Pea turn succeed.
 * 2. Stop sends `POST /op/:id/cancel` over the wire to Revit IMMEDIATELY while `AuthorityDb`'s write lock is held.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { expect, test } from "vite-plus/test";
import type { Caller } from "@pe/host-contracts/agent";
import { BridgeWireCodes, BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import {
  ActionJournal,
  AuthorityDb,
  hostCoreLayer,
  RequestIdentity,
  RevitFleet,
  RunRegistry,
  WorkWrite,
  writer,
  type RequestIdentityValue,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { desktopHostLayer, localPortsLayer } from "../src/compose.ts";
import { blobUploadRoute } from "../src/call-route.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import type { SdkBridgeSession } from "../src/local/revit-discovery.ts";
import { effectTest, settle, settleSync } from "./effect-test.ts";

const human: Caller = { kind: "human", via: "local" };
const turnOf = (thread: string, turn: string): Caller => {
  const run = { thread, turn };
  return { kind: "pea", context: `ctx-${thread}`, thread, run, root: run };
};
const idOf = (caller: Caller): RequestIdentityValue => ({
  requestId: `req-${caller.kind}-${randomUUID()}`,
  caller,
  readOnly: false,
});
/** Lets every fiber and Promise queued now run before the test looks again. */
const settleTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

effectTest(
  "P-024: a stopped or ended Pea turn is refused at the core Work door and the live /actions/blobs HTTP door",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pe-stop-admission-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(root, { recursive: true, force: true })),
      );
      const config = resolveDesktopHostConfig();
      const coreLayer = desktopHostLayer(config, {
        ports: {
          authorityDb: { path: join(root, "pe.db"), walCheckpointInterval: null },
          cacheDb: { path: join(root, "cache.db") },
          blobs: { rootDir: join(root, "blobs") },
        },
      });
      const ctx = yield* Layer.build(coreLayer);
      const runs = Context.get(ctx, RunRegistry);
      const workWrite = Context.get(ctx, WorkWrite);

      let activeCaller: Caller = human;
      const identity = HttpRouter.middleware<{ provides: RequestIdentity }>()(
        (handler) =>
          Effect.suspend(() => Effect.provideService(handler, RequestIdentity, idOf(activeCaller))),
        { global: true },
      );
      const { handler, dispose } = HttpRouter.toWebHandler(
        blobUploadRoute.pipe(Layer.provide(identity), Layer.provide(Layer.succeedContext(ctx))),
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const upload = (as: Caller) => {
        activeCaller = as;
        return Effect.promise(() =>
          handler(
            new Request("http://pe.test/actions/blobs", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ fileName: "note.txt", base64: btoa("hello") }),
            }),
            ctx as never,
          ),
        );
      };
      const workRefusal = (as: Caller) =>
        Effect.gen(function* () {
          const by = yield* writer(idOf(as));
          yield* workWrite.put(
            {
              binding: "file",
              route: "settings",
              file: { home: "user", path: "probe.json" },
            },
            { doc: { value: 1 }, expectedRevision: 0 } as never,
            by,
          );
          return undefined;
        }).pipe(
          Effect.provideService(RunRegistry, runs),
          Effect.catch((error) => Effect.succeed(error)),
        );

      const stopped = turnOf("t-stop", "turn-1");
      const ended = turnOf("t-end", "turn-1");
      const open = turnOf("t-open", "turn-1");
      for (const pea of [stopped, ended, open])
        if (pea.kind === "pea" && pea.run) yield* runs.open(pea.run, [], false);

      // While the turns are open, both doors admit them.
      expect(
        yield* Effect.exit(writer(idOf(stopped)).pipe(Effect.provideService(RunRegistry, runs))),
      ).toSatisfy(Exit.isSuccess);
      expect((yield* upload(stopped)).status).toBe(200);

      yield* runs.apply({ type: "stop-requested", thread: "t-stop", turn: "turn-1" });
      yield* runs.apply({
        type: "ended",
        thread: "t-end",
        turn: "turn-1",
        reason: "completed",
      });

      const expectedRefusals = [
        [stopped, "run.stopped", 409] as const,
        [ended, "run.closed", 409] as const,
      ];
      for (const [pea, problem, status] of expectedRefusals) {
        const workErr = yield* workRefusal(pea);
        expect(workErr).toMatchObject({ status, problem });
        const blobs = yield* upload(pea);
        expect(blobs.status).toBe(status);
        expect(blobs.headers.get("x-pe-refusal")).toBe(problem);
      }

      // A turn with no run is refused too; a person and an untouched turn are not.
      const loose: Caller = { kind: "pea", context: "ctx-loose", thread: "t-loose" };
      expect(yield* workRefusal(loose)).toMatchObject({ status: 403, problem: "run.none" });
      const looseBlobs = yield* upload(loose);
      expect(looseBlobs.status).toBe(403);
      expect(looseBlobs.headers.get("x-pe-refusal")).toBe("run.none");

      expect((yield* upload(human)).status).toBe(200);
      expect((yield* upload(open)).status).toBe(200);
    }),
);

test("P-024: Stop sends POST /op/:id/cancel over the wire while AuthorityDb's write gate is held", async ({
  onTestFailed,
}) => {
  // SCT-80: phase names, counts and booleans only. The runner reads this when it fails the test
  // (a timeout included, when the body never resumes); it decorates the failure, never replaces it.
  const [body, td]: string[][] = [[], []];
  const ev = { found: false, polls: 0, runs: 0, cancels: 0, held: 0, body, td };
  onTestFailed(({ task }) => {
    const failure = task.result?.errors?.[0];
    if (failure) failure.message += `\nSCT-80 evidence ${JSON.stringify(ev)}`;
  });
  await settle(
    Effect.scoped(
      Effect.gen(function* () {
        const root = mkdtempSync(join(tmpdir(), "pe-stop-lock-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            td.push("rm");
            rmSync(root, { recursive: true, force: true });
            td.push("rm-ok");
          }),
        );
        const config = resolveDesktopHostConfig();
        const dbFile = join(root, "pe.db");

        let gate: Promise<void> | null = null;
        let openGate = () => {};
        let held = 0;

        const entered = yield* Deferred.make<string>();
        const released = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => openGate()).pipe(Effect.andThen(Deferred.succeed(released, undefined))),
        );

        const cancels: string[] = [];
        const token = `tok-${randomUUID()}`;
        const sseStreams = new Set<ServerResponse>();
        const tokenHeader = BridgeWireRoutes.TokenHeader.toLowerCase();
        const server = createServer((req, res) => {
          if (req.headers[tokenHeader] !== token) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ verdict: "refused", code: BridgeWireCodes.Unauthorized }));
            return;
          }
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          if (req.method === "GET" && url.pathname === BridgeWireRoutes.Events) {
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            });
            sseStreams.add(res);
            res.on("close", () => sseStreams.delete(res));
            res.write(
              `event: snapshot\nid: inc-stop-lock:0\ndata: ${JSON.stringify({
                incarnationId: "inc-stop-lock",
                seq: 0,
                documents: [],
                lineage: [],
                modal: null,
              })}\n\n`,
            );
            return;
          }
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            if (req.method === "POST" && url.pathname === BridgeWireRoutes.OpRun) {
              const parsed = JSON.parse(raw) as { requestId: string; key: string };
              ev.runs++;
              settleSync(Deferred.succeed(entered, parsed.requestId));
              void settle(Deferred.await(released)).then(() => {
                if (!res.writableEnded) {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      requestId: parsed.requestId,
                      key: parsed.key,
                      verdict: "cancelled",
                    }),
                  );
                }
              });
              return;
            }
            const cancelMatch = /^\/op\/([^/]+)\/cancel$/.exec(url.pathname);
            if (req.method === "POST" && cancelMatch) {
              const id = decodeURIComponent(cancelMatch[1]!);
              cancels.push(id);
              ev.cancels++;
              settleSync(Deferred.succeed(released, undefined));
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ requestId: id, verdict: "cancelled" }));
              return;
            }
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ verdict: "refused", code: BridgeWireCodes.UnknownRequest }));
          });
        });

        yield* Effect.promise(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", r)));
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            td.push("server");
            for (const s of sseStreams) s.end();
            server.closeAllConnections();
            await new Promise<void>((r) => server.close(() => r()));
          }),
        );
        const { port } = server.address() as AddressInfo;
        const now = Date.now();
        const endpoint: SdkBridgeSession = {
          sessionId: `bridge-stop-lock-${randomUUID()}`,
          sdkSessionId: `sdk-${randomUUID()}`,
          processId: process.pid,
          processStartUtc: new Date(now).toISOString(),
          processStartUtcUnixMs: now,
          year: 2026,
          instanceId: `inst-${randomUUID()}`,
          buildStamp: "test-stamp",
          port,
          token,
        };

        const gatedAuthorityLayer = Layer.effect(
          AuthorityDb,
          Effect.gen(function* () {
            const inner = yield* AuthorityDb;
            const wrapped: AuthorityDb["Service"] = {
              ...inner,
              tx: (label, fn) =>
                Effect.gen(function* () {
                  if (gate) {
                    ev.held = ++held;
                    yield* Effect.promise(() => gate!);
                  }
                  return yield* inner.tx(label, fn);
                }),
            };
            return wrapped;
          }),
        ).pipe(Layer.provide(desktopAuthorityDbLayer(dbFile, { walCheckpointInterval: null })));

        const basePorts = localPortsLayer(config, {
          authorityDb: { path: dbFile, walCheckpointInterval: null },
          cacheDb: { path: join(root, "cache.db") },
          blobs: { rootDir: join(root, "blobs") },
          revitTransport: {
            discover: Effect.succeed({
              sessions: [endpoint],
              unreadable: new Set<string>(),
              complete: true,
            }),
            pollInterval: "50 millis",
          },
        });
        const ports = Layer.merge(basePorts, gatedAuthorityLayer);
        const coreLayer = hostCoreLayer().pipe(Layer.provideMerge(ports));
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => (td.push("scope"), Scope.close(scope, Exit.void))),
        );
        const ctx = yield* Layer.buildWithScope(coreLayer, scope);
        const runs = Context.get(ctx, RunRegistry);
        const journal = Context.get(ctx, ActionJournal);
        const fleet = Context.get(ctx, RevitFleet);

        // Wait until RevitFleet has attached the loopback bridge session.
        for (let i = 0; i < 100; i++) {
          const roster = yield* fleet.roster;
          ev.polls = i + 1;
          if (roster.sessions.some((s) => s.sessionId === endpoint.sessionId)) {
            ev.found = true;
            break;
          }
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        }

        const pea = turnOf("t-stop", "turn-1");
        if (pea.kind === "pea" && pea.run) yield* runs.open(pea.run, [], false);
        const peaWriter = yield* writer(idOf(pea)).pipe(Effect.provideService(RunRegistry, runs));
        const humanWriter = yield* writer(idOf(human)).pipe(
          Effect.provideService(RunRegistry, runs),
        );

        const sessionCmd = (key: string) => ({
          key,
          bind: () =>
            Effect.succeed({
              prepared: null,
              claims: [],
              consumes: [],
              footprint: [],
              target: { kind: "session" as const, session: endpoint.sessionId },
            }),
          run: (_p: null, step: import("@pe/host-core").StepRunner) =>
            step
              .native({ key, sessionId: endpoint.sessionId, body: {}, target: null })
              .pipe(Effect.as({})),
        });

        yield* journal
          .execute(sessionCmd("test.stop.write"), {}, peaWriter, {
            id: "stop-1",
            target: { kind: "session", session: endpoint.sessionId },
            wait: false,
          })
          .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx));
        body.push("admitted");
        const stepId = yield* Deferred.await(entered);
        body.push("entered");

        // Hold AuthorityDb's write gate: a second admission waits on the gate.
        gate = new Promise<void>((resolve) => {
          openGate = resolve;
        });
        const queuedFiber = yield* Effect.forkChild(
          journal
            .execute(sessionCmd("test.quick"), {}, humanWriter, {
              id: "queued-1",
              target: { kind: "session", session: endpoint.sessionId },
              wait: false,
            })
            .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(ctx)),
        );
        for (let i = 0; i < 50 && held === 0; i++) yield* settleTurn;
        expect(held).toBeGreaterThan(0);
        body.push("gate-held");

        // Stop must send POST /op/:id/cancel over the wire IMMEDIATELY while AuthorityDb's write gate is still held.
        const stopFiber = yield* Effect.forkChild(
          runs.apply({ type: "stop-requested", thread: "t-stop", turn: "turn-1" }),
        );
        body.push("stop-forked");
        for (let i = 0; i < 100 && cancels.length === 0; i++) {
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 15)));
        }
        expect(cancels).toEqual([stepId]);
        const parked = held;
        yield* settleTurn;
        expect(held).toBe(parked);
        body.push("cancel-seen");

        openGate();
        gate = null;
        body.push("gate-opened");
        yield* Fiber.await(stopFiber);
        body.push("stop-settled");
        yield* Fiber.await(queuedFiber);
        body.push("queued-settled");
        const settled = yield* journal.wait("stop-1");
        body.push("journal-waited");
        expect(settled.state).not.toBe("running");
        expect(settled.cancellationRequested).toBe(true);
      }),
    ),
  );
}, 15_000);
