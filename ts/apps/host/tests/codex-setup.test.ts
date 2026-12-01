import { delimiter, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { codexCandidates } from "../src/engine/codex-setup.ts";
import { makeEngineProgram } from "../src/engine/programs.ts";
import { effectTest } from "./effect-test.ts";
import { fixtureProvider } from "./fixtures/t3-engine/provider.ts";

effectTest("an unverified Codex cannot shadow a working candidate or survive a failed apply", () =>
  TestClock.withLive(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const t3 = join(root, "t3");
      const pe = join(root, "pe");
      const t3Bin = join(t3, "1.0.0", "bin");
      const name = process.platform === "win32" ? "codex.exe" : "codex";
      const pathDir = join(root, "path");
      yield* fs.makeDirectory(t3Bin, { recursive: true });
      yield* fs.makeDirectory(pathDir);
      yield* fs.writeFileString(join(t3, "active.json"), '{"version":"1.0.0"}');
      yield* fs.writeFileString(join(t3Bin, name), "broken");
      const working = yield* Effect.tryPromise(() => fixtureProvider(pathDir, "codex"));
      const candidates = codexCandidates(t3, pe, [t3Bin, pathDir].join(delimiter));
      expect((yield* candidates).map(({ source }) => source)).toEqual(["t3", "path", "path"]);
      const program = yield* makeEngineProgram(candidates);
      const observed: string[] = [];
      const changed = () => observed.push(program.read().state);
      expect(
        yield* program.verify(
          true,
          (_selected, checking) =>
            Effect.sync(checking).pipe(Effect.andThen(Effect.fail("write failed"))),
          changed,
        ),
      ).toEqual({ state: "failed" });
      expect(
        yield* program.verify(
          false,
          (_selected, checking, applied) =>
            Effect.sync(() => {
              checking();
              applied();
            }),
          changed,
        ),
      ).toMatchObject({ state: "installed", path: working.binaryPath, version: "0.159.0" });
      expect(observed).toEqual(["failed", "checking", "installed"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

effectTest("a lookup that never answers settles and can be retried", () =>
  Effect.gen(function* () {
    const program = yield* makeEngineProgram(Effect.never);
    const observed: string[] = [];
    const changed = () => observed.push(program.read().state);
    for (const force of [false, true]) {
      const check = yield* program
        .verify(force, () => Effect.die("Unexpected application"), changed)
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("8 seconds");
      expect(yield* Fiber.join(check)).toEqual({ state: "failed" });
    }
    expect(observed).toEqual(["failed"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
