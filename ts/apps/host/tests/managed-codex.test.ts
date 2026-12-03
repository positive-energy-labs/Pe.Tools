import { NodeServices } from "@effect/platform-node";
import { execHostFile } from "@pe/host-internal/host-child";
import { Clock, Deferred, Effect, Fiber, FileSystem, Option, Schedule } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { delimiter, dirname, join } from "node:path";
import { expect, vi } from "vite-plus/test";
import * as files from "node:fs/promises";
import { makeProgramProbe } from "../src/engine/program-probe.ts";
import { makeManagedCodex } from "../src/engine/codex-setup.ts";
import { programCommand, resolveEngineProgram } from "../src/engine/engine-path.ts";
import { effectTest } from "./effect-test.ts";
import { fixtureProvider } from "./fixtures/t3-engine/provider.ts";

const fixtureManager = Effect.fn("CodexFixture.managedPackage")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* makeManagedCodex(root, (path) => fs.remove(path, { recursive: true, force: true }));
});

const windowsTest = effectTest.skipIf(process.platform !== "win32", "Windows executable probes");

for (const allStalled of [false, true]) {
  windowsTest(
    allStalled
      ? "49 stalled PATH candidates stop at the scan deadline"
      : "50 PATH candidates use at most four probes and find the last executable",
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "pe-probe-scan-" });
          const roots = Array.from({ length: allStalled ? 49 : 50 }, (_, i) =>
            join(root, String(i)),
          );
          const [first, ...rest] = roots;
          const env = {
            PATH: [first, first?.toUpperCase(), ...rest].join(delimiter),
            PATHEXT: ".EXE;.exe",
          };
          const { binaryPath } = yield* Effect.tryPromise(() => fixtureProvider(root, "claude"));
          const stamps = yield* Effect.forEach(roots, (folder, index) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(folder);
              const path = join(folder, "claude.exe");
              yield* fs.copyFile(binaryPath, path);
              const stamp = path + ".fixture-version";
              yield* fs.writeFileString(
                stamp,
                allStalled || index < 10 ? "hang" : index === 49 ? "0.175.0" : "fail",
              );
              return stamp;
            }),
          );
          const probe = yield* makeProgramProbe();
          let live = 0;
          let peak = 0;
          let started = 0;
          const begin = yield* Clock.currentTimeMillis;
          const result = yield* resolveEngineProgram("claude", env, (path) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                started++;
                peak = Math.max(peak, ++live);
              }),
              // Record an over-cap attempt without overloading the machine when replayed on the baseline.
              () => (live <= 4 ? probe("claude", path, { ...process.env, ...env }) : Effect.never),
              () =>
                Effect.sync(() => {
                  live--;
                }),
            ),
          );
          const elapsed = (yield* Clock.currentTimeMillis) - begin;
          console.info("PATH discovery bound", { allStalled, elapsed, peak, started });
          expect(peak).toBe(4);
          expect(live).toBe(0);
          const occupied: { pid: number; stampedAt: number; checkedAt: number }[] = [];
          for (const stamp of stamps) {
            const file = stamp + ".pid";
            if (!(yield* fs.exists(file))) continue;
            const pid = Number(yield* fs.readFileString(file));
            expect(pid).toBeGreaterThan(0);
            const checkedAt = yield* Clock.currentTimeMillis;
            try {
              process.kill(pid, 0);
            } catch (error) {
              if (error instanceof Error && "code" in error && error.code === "ESRCH") continue;
              throw error;
            }
            const stampedAt = Option.getOrThrow((yield* fs.stat(file)).mtime).getTime();
            occupied.push({ pid, stampedAt, checkedAt });
          }
          if (occupied.length > 0) {
            // Accept PID reuse only when the new process already owned the PID at our liveness check.
            const { stdout } = yield* Effect.tryPromise(() =>
              execHostFile(
                "powershell.exe",
                [
                  "-NoProfile",
                  "-NonInteractive",
                  "-Command",
                  `$ErrorActionPreference = 'Stop'
                  $rows = @(foreach ($processId in ${occupied.map(({ pid }) => pid).join(",")}) {
                    $process = Get-Process -Id $processId
                    try {
                      $null = $process.Handle
                      @{ pid = $process.Id; startedAt = ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds() }
                    } finally { $process.Dispose() }
                  })
                  ConvertTo-Json -InputObject $rows -Compress`,
                ],
                { timeout: 4_000, windowsHide: true },
              ),
            );
            const births: { pid: number; startedAt: number }[] = JSON.parse(stdout);
            for (const { pid, stampedAt, checkedAt } of occupied) {
              const startedAt = births.find((birth) => birth.pid === pid)?.startedAt;
              expect(startedAt, `Probe PID ${pid}`).toBeGreaterThan(stampedAt);
              expect(startedAt, `Probe PID ${pid}`).toBeLessThan(checkedAt);
              console.info("PATH probe PID was reused", { pid, stampedAt, startedAt, checkedAt });
            }
          }
          if (allStalled) {
            expect(result).toBeUndefined();
            expect(elapsed).toBeGreaterThanOrEqual(14_900);
            expect(elapsed).toBeLessThan(16_000);
            expect(started).toBeLessThan(49);
          } else {
            expect(result).toEqual({ path: join(root, "49", "claude.exe"), reading: "0.175.0" });
            expect(started).toBe(50);
            expect(elapsed).toBeLessThan(15_000);
          }
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    25_000,
  );
}

windowsTest(
  "version timeout reaps a descendant whose launcher already exited",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "pe-probe-descendant-" });
        const { binaryPath } = yield* Effect.tryPromise(() => fixtureProvider(root, "claude"));
        const stamp = binaryPath + ".fixture-version";
        yield* fs.writeFileString(stamp, "exit-with-child");
        const probe = yield* makeProgramProbe();
        expect(yield* probe("claude", binaryPath)).toBeUndefined();
        const pids = (yield* fs.readFileString(stamp + ".pid")).split(",").map(Number);
        expect(pids).toHaveLength(2);
        for (const pid of pids) {
          expect(pid).toBeGreaterThan(0);
          expect.soft(() => process.kill(pid, 0)).toThrow();
        }
        // On the baseline the sleeper exits naturally a few seconds after the probe.
        yield* Effect.repeat(
          Effect.sync(() =>
            pids.every((pid) => {
              try {
                process.kill(pid, 0);
                return false;
              } catch {
                return true;
              }
            }),
          ),
          { schedule: Schedule.spaced("100 millis"), until: (done) => done },
        ).pipe(Effect.timeout("8 seconds"));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  20_000,
);

windowsTest("version discovery quotes Windows batch paths and passes only --version", () =>
  TestClock.withLive(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "pe-batch-probe-" });
      const bin = join(root, "tools & ^ fixtures");
      yield* fs.makeDirectory(bin);
      const batch = (name: string) =>
        [
          "@echo off",
          'if not "%~1"=="--version" exit /b 2',
          'if not "%~2"=="" exit /b 3',
          `echo ${name} 0.172.0`,
        ].join("\r\n");
      yield* fs.writeFileString(join(bin, "claude.cmd"), batch("claude"));
      yield* fs.writeFileString(join(bin, "codex.bat"), batch("codex-cli"));
      const env = { ...process.env, PATH: bin, PATHEXT: ".CMD;.BAT" };
      const probe = yield* makeProgramProbe();
      const claude = yield* resolveEngineProgram("claude", env, (path) =>
        probe("claude", path, env),
      );
      const codex = yield* resolveEngineProgram("codex", env, (path) => probe("codex", path, env));
      expect(claude?.path).toBe(join(bin, "claude.cmd"));
      expect(codex?.path).toBe(join(bin, "codex.bat"));
      expect(yield* programCommand("codex", codex?.path, ["--version"], env)).toMatchObject({
        args: [],
        options: { shell: expect.stringMatching(/System32[\\/]cmd\.exe$/i) },
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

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
      const manager = fixtureManager(root).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            spawner.spawn(
              ChildProcess.make(process.execPath, [
                "-e",
                'console.log("codex-cli 0.172.0"); if (process.platform === "win32") console.log("PEA_PROBE_EXIT 0")',
              ]),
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
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const valid = join(root, "releases", "0.172.0", "bin");
      yield* fs.makeDirectory(valid, { recursive: true });
      const { binaryPath } = yield* Effect.tryPromise(() => fixtureProvider(valid, "codex"));
      yield* fs.writeFileString(binaryPath + ".fixture-version", "0.172.0");
      const managed = yield* fixtureManager(root);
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

windowsTest(
  "five hanging releases share one probe window and all probes exit",
  () => releaseRecovery(true),
  25_000,
);
windowsTest("release recovery replaces a corrupt current executable", () => releaseRecovery(false));

windowsTest(
  "the same current executable is probed again after a timeout",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const bin = join(root, "current", "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        const { binaryPath } = yield* Effect.tryPromise(() => fixtureProvider(bin, "codex"));
        const version = binaryPath + ".fixture-version";
        yield* fs.writeFileString(version, "hang");
        const active = yield* fixtureManager(root);

        expect(yield* active.ensureActive(true)).toBe(false);
        const pid = Number(yield* fs.readFileString(version + ".pid"));
        expect(pid).toBeGreaterThan(0);
        expect(() => process.kill(pid, 0)).toThrow();

        // Only the fixture's response changes. The executable keeps its file identity.
        yield* fs.writeFileString(version, "0.172.0");
        expect(yield* active.ensureActive(true)).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  25_000,
);

windowsTest("unchanged current uses one probe across background checks", () =>
  TestClock.withLive(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();
      const bin = join(root, "current", "bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      const { binaryPath } = yield* Effect.tryPromise(() => fixtureProvider(bin, "codex"));
      let probes = 0;
      const manager = fixtureManager(root).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.sync(() => {
              probes++;
            }).pipe(Effect.andThen(spawner.spawn(command))),
          ),
        ),
      );
      const timed = (active: Effect.Success<typeof manager>) =>
        Effect.gen(function* () {
          const start = performance.now();
          expect(yield* active.ensureActive(true)).toBe(true);
          return performance.now() - start;
        });
      const uncached = [];
      const cached = [];
      for (let pass = 0; pass < 3; pass++) uncached.push(yield* timed(yield* manager));
      const active = yield* manager;
      yield* timed(active);
      for (let pass = 0; pass < 3; pass++) cached.push(yield* timed(active));
      expect(probes).toBe(4);
      console.info("Current check duration (ms)", { uncached, cached });
      const changed = new Date(Date.now() + 10_000);
      yield* fs.utimes(binaryPath, changed, changed);
      expect(yield* active.ensureActive(true)).toBe(true);
      expect(probes).toBe(5);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

windowsTest("an in-place current rewrite invalidates the probe with the old mtime and size", () =>
  TestClock.withLive(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const bin = join(root, "current", "bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      const { binaryPath } = yield* Effect.tryPromise(() => fixtureProvider(bin, "codex"));
      const mtime = new Date(Math.floor(Date.now() / 1000) * 1000);
      yield* fs.utimes(binaryPath, mtime, mtime);
      const active = yield* fixtureManager(root);
      expect(yield* active.ensureActive(true)).toBe(true);
      const before = yield* fs.stat(binaryPath);
      yield* fs.writeFile(binaryPath, Buffer.alloc(Number(before.size)));
      yield* fs.utimes(binaryPath, mtime, mtime);
      const after = yield* fs.stat(binaryPath);
      expect({ size: after.size, ino: after.ino, mtime: after.mtime }).toEqual({
        size: before.size,
        ino: before.ino,
        mtime: before.mtime,
      });
      expect(yield* active.ensureActive(true)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof files>()),
}));

windowsTest("zero file identity cannot reuse a successful probe", () =>
  TestClock.withLive(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const { binaryPath } = yield* Effect.tryPromise(() => fixtureProvider(root, "codex"));
      const bad = join(root, "broken.exe");
      const original = files.stat;
      const before = yield* Effect.tryPromise(() => original(binaryPath));
      const mtime = new Date(Math.floor(before.mtimeMs / 1000) * 1000);
      yield* fs.writeFile(bad, Buffer.alloc(before.size));
      yield* fs.utimes(binaryPath, mtime, mtime);
      yield* fs.utimes(bad, mtime, mtime);
      const lowMetadata = vi.spyOn(files, "stat").mockImplementation(async (...args) => {
        const observed = await original(...args);
        return observed && (args[0] === bad || args[0] === binaryPath)
          ? Object.assign(observed, { ino: 0, ctimeMs: 0 })
          : observed;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => lowMetadata.mockRestore()));
      const probe = yield* makeProgramProbe();
      expect(yield* probe("codex", binaryPath)).toBe("0.159.0");
      expect(yield* probe("codex", bad)).toBeUndefined();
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
