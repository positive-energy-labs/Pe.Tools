/**
 * Stop at the desktop host's doors (ADR 0038), with no mocks: the real `control.ts` run admission,
 * the real `/actions/blobs` route from `call-route.ts`, and the real `ActionJournal` over a tmpdir
 * `pe.db`. A stopped or ended Pea turn never writes Work or stages an upload, and Stop reaches
 * Revit's op.cancel while the journal's write lock is still held.
 */
import { join } from "node:path";
import { Deferred, Effect, FiberMap, Layer } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { z } from "zod";
import { expect } from "vite-plus/test";
import type { Caller } from "@pe/host-contracts/agent";
import type { AttemptHost } from "@pe/host-internal/action-execution";
import { command } from "@pe/host-internal/command-executor";
import type { RequestIdentity as RequestIdentityKey } from "@pe/host-internal/request-contracts";
import { admittedRequestIdentity, RequestIdentity } from "@pe/host-internal/request-identity";
import { openPeDb, type PeDb } from "@pe/host-internal/sqlite";
import { ActionJournal, type FiberOwner } from "../src/action-journal.ts";
import { bindControl, workCallerRefusal } from "../src/control.ts";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { nativeReadRoot } from "../src/native-read-root.ts";
import { SdkDriverLive } from "../src/sdk-session.ts";
import { RevitBridge } from "@pe/host-internal/bridge";
import {
  callRouteOver,
  detachedBridge,
  effectTest,
  testHostInputs,
  testInputContext,
  testJournal,
  testRegistry,
} from "./effect-test.ts";

const human: Caller = { kind: "human", via: "local" };
const turnOf = (thread: string, turn: string): Caller => {
  const run = { thread, turn };
  return { kind: "pea", context: `ctx-${thread}`, thread, run, root: run };
};
/** Lets every fiber and Promise queued now run before the test looks again. */
const settleTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

effectTest("a stopped or ended Pea turn is refused at the Work door and the upload door", () =>
  Effect.gen(function* () {
    const runs = testRegistry();
    bindControl({ runs });
    let caller: Caller = human;
    // The identity middleware's one job here: admit `caller` exactly as the host would mint it.
    const identity = HttpRouter.middleware<{ provides: RequestIdentityKey }>()(
      (handler) =>
        Effect.suspend(() =>
          Effect.provideService(handler, RequestIdentity, admittedRequestIdentity(caller, {})),
        ),
      { global: true },
    );
    // The call routes over the host's own native-read root and a detached bridge: no Revit attaches.
    const requestServices = Layer.mergeAll(
      Layer.succeed(RevitBridge, detachedBridge()),
      NodeFileSystem.layer,
      NodePath.layer,
      FetchHttpClient.layer,
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      callRouteOver(testJournal()).pipe(
        Layer.provide(identity),
        nativeReadRoot(SdkDriverLive, testInputContext()),
        Layer.provide(testHostInputs),
        HttpRouter.provideRequest(requestServices),
        Layer.provide(requestServices),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const upload = (as: Caller) => {
      caller = as;
      return Effect.promise(() =>
        handler(
          new Request("http://pe.test/actions/blobs", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ fileName: "note.txt", base64: btoa("hello") }),
          }),
        ),
      );
    };
    const refusalOf = (response: Response | undefined) => response?.headers.get("x-pe-refusal");

    const stopped = turnOf("t-stop", "turn-1");
    const ended = turnOf("t-end", "turn-1");
    const open = turnOf("t-open", "turn-1");
    for (const pea of [stopped, ended, open])
      if (pea.kind === "pea" && pea.run) runs.register(pea.run);

    // While the turns are open, both doors admit them.
    expect(workCallerRefusal(stopped, "/pe/route-state/families")).toBeUndefined();
    expect((yield* upload(stopped)).status).toBe(200);

    runs.stop({ thread: "t-stop", turn: "turn-1" });
    runs.close({ thread: "t-end", turn: "turn-1" }, "completed");
    for (const pea of [stopped, ended]) {
      const work = workCallerRefusal(pea, "/pe/route-state/families");
      expect(work?.status).toBe(403);
      expect(refusalOf(work)).toBe("run.closed");
      const blobs = yield* upload(pea);
      expect(blobs.status).toBe(403);
      expect(refusalOf(blobs)).toBe("run.closed");
    }
    // A turn with no run is refused too; a person and an untouched turn are not.
    const loose: Caller = { kind: "pea", context: "ctx-loose", thread: "t-loose" };
    expect(refusalOf(workCallerRefusal(loose, "/pe/route-state/families"))).toBe("run.none");
    expect(refusalOf(yield* upload(loose))).toBe("run.none");
    expect(workCallerRefusal(human, "/pe/route-state/families")).toBeUndefined();
    expect((yield* upload(human)).status).toBe(200);
    expect(workCallerRefusal(open, "/pe/route-state/families")).toBeUndefined();
    expect((yield* upload(open)).status).toBe(200);
  }),
);

const owner = Effect.fnUntraced(function* () {
  const map = yield* FiberMap.make<string, unknown, unknown>();
  const run = yield* FiberMap.runtime(map)<AttemptHost>();
  return { map, fork: (id, effect) => run(id, effect) } satisfies FiberOwner;
});
const definition = {
  says: "Stop proof",
  needs: "nothing",
  effect: "command",
  dirties: [],
  input: z.object({}),
} as const;

effectTest(
  "Stop sends op.cancel for the in-flight native step while the journal's write lock is held",
  () =>
    Effect.gen(function* () {
      const runs = testRegistry();
      bindControl({ runs });
      const pea = turnOf("t-stop", "turn-1");
      if (pea.kind === "pea" && pea.run) runs.register(pea.run);

      // The real pe.db, with a gate a test can close in front of every write.
      const directory = stateFixture(mkdtempSync("pe-stop-lock-"));
      const db = openPeDb(join(directory.path, "pe.db"));
      yield* Effect.addFinalizer(() => Effect.sync(db.close));
      let gate: Promise<void> | null = null;
      let openGate = () => {};
      let held = 0;
      const gated: PeDb = {
        ...db,
        write: (label, apply) => {
          if (!gate) return db.write(label, apply);
          held++;
          return gate.then(() => db.write(label, apply));
        },
      };
      const journal = new ActionJournal(() => gated, directory, Date.now, undefined, undefined, {
        attempts: yield* owner(),
        cancels: yield* owner(),
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => journal.close()));

      const entered = yield* Deferred.make<string>();
      const released = yield* Deferred.make<void>();
      // Finalizers run last-first: a failed assertion unparks the writes and the step before close joins.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => openGate()).pipe(Effect.andThen(Deferred.succeed(released, undefined))),
      );
      const cancels: string[] = [];
      const native = command(definition, z.null(), {
        bind: async () => ({ effects: [] }),
        cancel: (requestId) =>
          Effect.sync(() => void cancels.push(requestId)).pipe(
            Effect.andThen(Deferred.succeed(released, undefined)),
          ),
        run: (_ctx, execution) =>
          execution
            .step("native", "test.stop.write", {}, (stepId) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, stepId);
                yield* Deferred.await(released);
                return { stopped: true };
              }),
            )
            .pipe(Effect.as(null)),
      });
      const quick = command(definition, z.null(), {
        bind: async () => ({ effects: [] }),
        run: () => Effect.succeed(null),
      });
      journal.bindCommands({
        probe: async () => null,
        target: async () => {},
        resolve: (key) => (key === "test.stop.write" ? native : quick),
      });

      yield* Effect.promise(() =>
        journal.invoke(
          { id: "stop-1", key: "test.stop.write", target: { kind: "host" }, input: {} },
          { caller: pea, basis: null },
        ),
      );
      const stepId = yield* Deferred.await(entered);

      // Hold the journal's one write lock: a second command's admission commit waits on the gate.
      gate = new Promise<void>((resolve) => (openGate = resolve));
      const queued = journal.invoke(
        { id: "queued-1", key: "test.quick", target: { kind: "host" }, input: {} },
        { caller: human, basis: null },
      );
      for (let i = 0; i < 50 && held === 0; i++) yield* settleTurn;
      expect(held).toBeGreaterThan(0);

      runs.stop({ thread: "t-stop", turn: "turn-1" });
      for (let i = 0; i < 50 && !cancels.length; i++) yield* settleTurn;
      // op.cancel reached Revit while every journal write is still parked behind the lock.
      expect(cancels).toEqual([stepId]);
      const parked = held;
      yield* settleTurn;
      expect(held).toBe(parked);

      openGate();
      gate = null;
      yield* Effect.promise(() => queued);
      const settled = yield* Effect.promise(() => journal.wait("stop-1"));
      expect(settled.state).not.toBe("running");
      expect(settled.cancellationRequested).toBe(true);
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(NodePath.layer),
    ),
);
