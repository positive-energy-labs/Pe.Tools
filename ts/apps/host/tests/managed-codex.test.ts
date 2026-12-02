import { NodeServices } from "@effect/platform-node";
import { Deferred, Effect, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { expect } from "vite-plus/test";
import { makeManagedCodex } from "../src/engine/codex-setup.ts";
import { programCommand } from "../src/engine/engine-path.ts";
import { effectTest } from "./effect-test.ts";

effectTest("publication and recovery use one lock for a managed home", () =>
  TestClock.withLive(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const current = join(root, "current");
      const staged = join(root, "staged");
      const backup = join(root, `.previous-${randomUUID()}`);
      const write = (directory: string, text: string) =>
        Effect.gen(function* () {
          const file = join(directory, "bin", "codex.exe");
          yield* fs.makeDirectory(dirname(file), { recursive: true });
          yield* fs.writeFileString(file, text);
        });
      yield* write(backup, "previous");
      const recovery = yield* makeManagedCodex(root);
      expect(yield* recovery.ensureActive(false)).toBe(true);
      expect(yield* fs.readFileString(recovery.binary)).toBe("previous");
      yield* write(staged, "updated");
      const moved = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const pause: FileSystem.FileSystem = {
        ...fs,
        rename: (from, to) =>
          fs
            .rename(from, to)
            .pipe(
              Effect.andThen(
                from === current
                  ? Deferred.succeed(moved, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                  : Effect.void,
              ),
            ),
      };
      const writer = yield* makeManagedCodex(root).pipe(
        Effect.provideService(FileSystem.FileSystem, pause),
      );
      const update = yield* writer.activate(staged, true).pipe(Effect.forkScoped);
      yield* Deferred.await(moved);
      const reader = yield* recovery.ensureActive(false).pipe(Effect.forkScoped);
      yield* Effect.sleep("200 millis");
      const publishedWhilePaused = yield* fs.exists(current);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(update);
      expect(yield* Fiber.join(reader)).toBe(true);
      expect(publishedWhilePaused).toBe(false);
      expect(yield* fs.readFileString(recovery.binary)).toBe("updated");
      expect(
        (yield* fs.readDirectory(root)).filter((name) => name.startsWith(".previous-")),
      ).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

effectTest("auth never takes an executable from PATH without a configured path", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    for (const name of ["codex", "claude"] as const) {
      yield* fs.writeFileString(join(root, name + ".exe"), "not launched");
      const command = yield* programCommand(name, undefined, ["logout"], { PATH: root }).pipe(
        Effect.flip,
      );
      expect(command._tag).toBe("AuthProgramMissing");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
