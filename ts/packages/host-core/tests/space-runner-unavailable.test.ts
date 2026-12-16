import { Effect, Exit } from "effect";
import { expect } from "vite-plus/test";
import { SpaceRunner, SpaceRunnerError } from "../src/contributions.ts";
import { effectTest } from "./effect-test.ts";

effectTest("SpaceRunner.unavailable fails with SpaceRunnerError(code='unavailable')", () =>
  Effect.gen(function* () {
    const runner = yield* SpaceRunner;
    const exit = yield* Effect.exit(
      runner.replay({
        request: { schemaVersion: 1 },
        chunks: [],
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = exit.cause.reasons.find((r) => r._tag === "Fail");
      expect(failure?.error).toBeInstanceOf(SpaceRunnerError);
      expect((failure?.error as SpaceRunnerError).code).toBe("unavailable");
    }
  }).pipe(Effect.provide(SpaceRunner.unavailable)),
);
