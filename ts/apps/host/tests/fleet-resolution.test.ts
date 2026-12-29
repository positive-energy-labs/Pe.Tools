import { documentKeySchema } from "@pe/host-contracts/agent";
import { RevitFleet, resolveRoster, type RevitSessionRef } from "@pe/host-core";
import { fleetLayer } from "@pe/host-core/fleet";
import { Context, Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { readFleet } from "../src/fleet-helpers.ts";
import { effectTest } from "./effect-test.ts";

const session: RevitSessionRef = {
  sessionId: "bridge",
  sdkSessionId: "sdk",
  year: 2026,
  buildStamp: null,
  process: { id: 123, startUtcUnixMs: 1000, instanceId: "instance" },
  selector: { lane: null, serviceName: null, sourceRoot: null, installedRoot: null },
};
test("an SDK reference binds the label and incarnation, a bridge binds only its attachment", () => {
  const key = documentKeySchema.parse("doc:one");
  const fence = { incarnationId: "instance", openId: "opening", keyEpoch: 1 };
  const row = {
    act: { key, fence },
    source: key,
    sessionId: "bridge",
    title: "A",
    isActive: true,
    changeRevision: 1,
  };
  const roster = { complete: true, sessions: [session], documents: [row] };
  const exact = { session: "sdk", processIncarnation: { pid: 123, startedAt: 1000 } };
  expect(resolveRoster(roster, {})).toMatchObject({ problem: "session-required" });
  expect(resolveRoster(roster, { bridgeSessionId: "sdk" })).toMatchObject({
    problem: "no-revit-session",
  });
  expect(resolveRoster(roster, { session: { id: "bridge" } })).toMatchObject({
    problem: "no-revit-session",
  });
  for (const stale of [
    { ...exact, session: "wrong" },
    { ...exact, processIncarnation: { pid: 123, startedAt: 999 } },
    { ...exact, processIncarnation: { pid: 124, startedAt: 1000 } },
  ])
    expect(
      resolveRoster(roster, { session: stale, documentKey: key, bridgeSessionId: "bridge" }),
    ).toMatchObject({ problem: "document-closed" });
  expect(
    resolveRoster(roster, { session: exact, documentKey: key, documentFence: fence }),
  ).toMatchObject({ sessionId: "bridge", document: row });
  const duplicate = {
    ...roster,
    documents: [row, { ...row, act: { key, fence: { ...fence, openId: "two" } } }],
  };
  expect(resolveRoster(duplicate, { documentKey: key })).toMatchObject({
    problem: "ambiguous",
    message:
      "That document is open more than once in Revit. Pass its session from pe_find with documentKey to choose one.",
  });
  for (const policy of ["command", "native"] as const) {
    expect(
      resolveRoster(duplicate, { documentKey: key, documentFence: fence }, policy),
    ).toMatchObject({ problem: "ambiguous" });
    expect(
      resolveRoster(
        roster,
        { documentKey: key, documentFence: { ...fence, openId: "closed" } },
        policy,
      ),
    ).toMatchObject({ problem: "stale-fence" });
  }
  expect(resolveRoster(duplicate, { documentKey: key, documentFence: fence })).toMatchObject({
    document: row,
  });
});
effectTest("cancel reaches the running native read on its caller's original id", () =>
  Effect.gen(function* () {
    const mem = createInMemoryTestLayer();
    const ctx = yield* Layer.build(fleetLayer.pipe(Layer.provide(mem.layer)));
    const fleet = Context.get(ctx, RevitFleet);
    yield* mem.controls.revit.addSession(session);
    yield* fleet.events.pipe(
      Stream.filter((e) => e.type === "roster" && e.roster.sessions.length === 1),
      Stream.runHead,
    );
    const id = crypto.randomUUID();
    const hold = yield* mem.controls.revit.holdOp(id);
    const flight = yield* Effect.forkChild(
      Effect.result(
        readFleet(fleet, { session: "bridge" }, "revit.matrix.loaded-families", {}, id),
      ),
    );
    yield* Deferred.await(hold.started);
    yield* fleet.cancel(id);
    expect((yield* fleet.opState("bridge", id)).outcome.kind).toBe("cancelled");
    yield* hold.release();
    expect(yield* Fiber.join(flight)).toMatchObject({
      _tag: "Failure",
      failure: { status: 499, problem: "step.cancelled" },
    });
  }),
);
