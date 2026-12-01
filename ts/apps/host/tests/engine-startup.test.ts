import { Clock, Effect } from "effect";
import { NodeServices } from "@effect/platform-node";
import { TestClock } from "effect/testing";
import { expect, vi } from "vite-plus/test";
import { observeEngine } from "../src/engine/host.ts";
import { startHostEngine } from "../src/engine/background.ts";
import * as production from "../src/engine/production.ts";
import { RunRegistry } from "../src/run-registry.ts";
import { effectTest } from "./effect-test.ts";

effectTest("cold discovery reports checking immediately and failure only at the deadline", () =>
  Effect.gen(function* () {
    const boot = vi
      .spyOn(production, "openHostEngine")
      .mockReturnValue(
        Effect.sleep("8 seconds").pipe(Effect.andThen(Effect.die("fixture discovery failed"))),
      );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        boot.mockRestore();
      }),
    );
    const { engine } = yield* startHostEngine("http://127.0.0.1");
    const frames: unknown[] = [];
    const release = observeEngine(engine, { kind: "agent-lanes" }, (frame) => frames.push(frame));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        release?.();
      }),
    );
    const at = yield* Clock.currentTimeMillis;
    expect(frames).toMatchObject([
      {
        kind: "snapshot",
        value: {
          lanes: [
            { engine: "codex", state: { is: "checking" } },
            { engine: "claude", state: { is: "checking" } },
          ],
        },
      },
    ]);
    yield* TestClock.adjust("7999 millis");
    expect(frames).toHaveLength(1);
    yield* TestClock.adjust("1 millis");
    expect((yield* Clock.currentTimeMillis) - at).toBe(8000);
    expect(frames[1]).toMatchObject({ kind: "failure" });
  }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(NodeServices.layer)),
);
