import { NodeServices } from "@effect/platform-node";
import { Clock, Deferred, Effect, Fiber, FileSystem } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { expect } from "vite-plus/test";
import { makeManagedCodex } from "../src/engine/codex-setup.ts";
import { programCommand } from "../src/engine/engine-path.ts";
import { effectTest } from "./effect-test.ts";
import { fixtureProvider } from "./fixtures/t3-engine/provider.ts";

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
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const manager = makeManagedCodex(root).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            spawner.spawn(
              ChildProcess.make(process.execPath, ["-e", 'console.log("codex-cli 0.172.0")']),
            ),
          ),
        ),
      );
      const recovery = yield* manager;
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
      const writer = yield* manager.pipe(Effect.provideService(FileSystem.FileSystem, pause));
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

const releaseRecovery = (hanging: boolean) =>
  TestClock.withLive(
    Effect.gen(function* () {
      if (process.platform !== "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const valid = join(root, "releases", "0.172.0", "bin");
      yield* fs.makeDirectory(valid, { recursive: true });
      const { binaryPath } = yield* Effect.tryPromise(() => fixtureProvider(valid, "codex"));
      yield* fs.writeFileString(binaryPath + ".fixture-version", "0.172.0");
      const managed = yield* makeManagedCodex(root);
      const pidFiles: string[] = [];
      if (hanging) {
        for (const number of [180, 181, 182, 183, 184]) {
          const candidate = join(root, "releases", `0.${number}.0`, "bin", "codex.exe");
          yield* fs.makeDirectory(dirname(candidate), { recursive: true });
          yield* fs.copyFile(binaryPath, candidate);
          yield* fs.writeFileString(candidate + ".fixture-version", "hang");
          pidFiles.push(candidate + ".fixture-version.pid");
        }
      } else {
        yield* fs.makeDirectory(dirname(managed.binary), { recursive: true });
        yield* fs.writeFileString(managed.binary, "MZ");
      }
      const started = yield* Clock.currentTimeMillis;
      expect(yield* managed.ensureActive(true)).toBe(true);
      const elapsed = (yield* Clock.currentTimeMillis) - started;
      expect(yield* fs.readFileString(managed.binary + ".fixture-version")).toBe("0.172.0");
      if (hanging) {
        expect(elapsed).toBeLessThan(10_000);
        for (const file of pidFiles) {
          const pid = Number(yield* fs.readFileString(file));
          expect(pid).toBeGreaterThan(0);
          expect(() => process.kill(pid, 0)).toThrow();
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

effectTest(
  "five hanging releases share one probe window and all probes exit",
  () => releaseRecovery(true),
  25_000,
);
effectTest("release recovery replaces a corrupt current executable", () => releaseRecovery(false));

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
