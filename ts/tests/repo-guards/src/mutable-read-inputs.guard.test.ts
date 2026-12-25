import { feedDep } from "@pe/host-contracts/agent/feed";
import { ReadDoor, RequestIdentity } from "@pe/host-core";
import { hostCoreLayer } from "@pe/host-core/compose";
import { Effect, Layer } from "effect";
import { beforeAll, expect } from "vite-plus/test";
import { makeDesktopReadDefinitions } from "../../../apps/host/src/reads/desktop-reads.ts";
import { effectTest } from "../../../packages/host-core/tests/effect-test.ts";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { isolateProductHome } from "../../isolated-home/global-setup.ts";

beforeAll(isolateProductHome);
effectTest("reading the Pod roster records the dependency its home watcher publishes", () =>
  Effect.gen(function* () {
    const door = yield* ReadDoor;
    const held = yield* door.value({ read: "pods.roster", args: {} });
    expect(held.deps).toContain(feedDep.home("pods"));
  }).pipe(
    Effect.provideService(RequestIdentity, {
      requestId: "guard-pods",
      caller: { kind: "human", via: "local" },
      readOnly: true,
    }),
    Effect.provide(
      hostCoreLayer({ reads: makeDesktopReadDefinitions({}) }).pipe(
        Layer.provide(createInMemoryTestLayer().layer),
      ),
    ),
  ),
);
