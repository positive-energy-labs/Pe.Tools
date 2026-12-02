import { delimiter, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect, Fiber, FileSystem, Schedule } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect, vi } from "vite-plus/test";
import { codexCandidates, withCodexSetup } from "../src/engine/codex-setup.ts";
import { makeEngineProgram, programsOnPath } from "../src/engine/programs.ts";
import { captureLogs, effectTest } from "./effect-test.ts";
import { fixtureProvider } from "./fixtures/t3-engine/provider.ts";

effectTest("Windows launcher table mirrors T3 shell.ts and ClaudeExecutable.ts", () =>
  TestClock.withLive(
    Effect.gen(function* () {
      if (process.platform !== "win32") return;
      vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD;.PS1");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const cases = [
        ["claude", "cmd", "claude.cmd"],
        ["claude", "bat", "claude.bat"],
        ["codex", "cmd", "codex.cmd"],
        ["codex", "bat", "codex.bat"],
        ["claude", "ps1", "node_modules/@anthropic-ai/claude-code/bin/claude.exe"],
      ] as const;
      for (const [name, extension, expected] of cases) {
        const directory = join(root, `${name} launcher ${extension} & fixture`);
        yield* fs.makeDirectory(directory);
        yield* fs.writeFileString(
          join(directory, `${name}.${extension}`),
          "@echo fixture 0.159.0\r\n",
        );
        if (extension === "ps1") {
          const bin = join(directory, "node_modules", "@anthropic-ai", "claude-code", "bin");
          yield* fs.makeDirectory(bin, { recursive: true });
          yield* Effect.tryPromise(() => fixtureProvider(bin, "claude"));
        }
        const program = yield* makeEngineProgram(
          Effect.succeed(programsOnPath(name, `"${directory}"`)),
        );
        expect(
          yield* program.verify(
            true,
            (_selected, _checking, apply) => Effect.sync(apply),
            () => {},
          ),
        ).toMatchObject({
          state: "selected",
          version: "0.159.0",
          path: join(directory, expected),
        });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

effectTest("slow managed candidates leave a separate budget for a working PATH copy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const working = yield* Effect.tryPromise(() => fixtureProvider(root, "codex"));
    const slow = Array.from({ length: 10 }, (_, index) => ({
      source: "pe" as const,
      path: join(root, `slow-${index}`),
    }));
    const scopeFs = {
      ...fs,
      stat: (path: string) =>
        slow.some((entry) => entry.path === path) ? Effect.never : fs.stat(path),
    };
    const program = yield* makeEngineProgram(
      Effect.succeed([...slow, { source: "path" as const, path: working.binaryPath }]),
    ).pipe(Effect.provideService(FileSystem.FileSystem, scopeFs));
    const checking = yield* program
      .verify(
        false,
        (_selected, _checking, apply) => Effect.sync(apply),
        () => {},
      )
      .pipe(Effect.forkScoped);
    yield* TestClock.adjust("4 seconds");
    expect(yield* Fiber.join(checking)).toMatchObject({
      state: "selected",
      path: working.binaryPath,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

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
      const discovered = yield* candidates;
      expect(discovered[0]?.source).toBe("t3");
      expect(discovered.slice(1)).toContainEqual({ source: "path", path: working.binaryPath });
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
      ).toMatchObject({ state: "selected", path: working.binaryPath, version: "0.159.0" });
      expect(observed).toEqual(["checking", "failed", "checking", "selected"]);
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

effectTest(
  "an unreadable managed folder is logged and leaves the working PATH copy selectable",
  () => {
    const logs = captureLogs();
    return TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const unreadable = join(root, "releases");
        yield* fs.writeFileString(unreadable, "fixture: not a directory");
        const working = yield* Effect.tryPromise(() => fixtureProvider(root, "codex"));
        const program = yield* makeEngineProgram(
          codexCandidates(join(root, "t3"), unreadable, root),
        );
        expect(
          yield* program.verify(
            true,
            (_selected, _checking, applied) => Effect.sync(applied),
            () => {},
          ),
        ).toMatchObject({ state: "selected", source: "path", path: working.binaryPath });
        expect(logs.lines.map(({ message }) => String(message)).join("\n")).toContain(
          '"source":"pe"',
        );
      }).pipe(Effect.provide(logs.layer), Effect.provide(NodeServices.layer)),
    );
  },
);

effectTest(
  "a managed Codex update selects and reports the new executable ahead of an older PATH copy",
  () =>
    TestClock.withLive(
      Effect.gen(function* () {
        if (process.platform !== "win32" || process.arch !== "x64") return;
        const fs = yield* FileSystem.FileSystem;
        const actual = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped();
        const releases = join(root, "releases");
        const initial = join(releases, "1.0.0", "bin");
        yield* fs.makeDirectory(initial, { recursive: true });
        const old = yield* Effect.tryPromise(() => fixtureProvider(root, "codex"));
        const managed = join(initial, "codex.exe");
        yield* fs.copyFile(old.binaryPath, managed);
        yield* fs.writeFileString(managed + ".fixture-version", "1.0.0");
        // Run the real installer state machine with a private staged executable, without a download.
        const spawner = ChildProcessSpawner.make((command) => {
          const stage =
            command._tag === "StandardCommand" ? command.options.env?.PE_CODEX_STAGE : undefined;
          if (!stage) return actual.spawn(command);
          return Effect.gen(function* () {
            const stageBin = join(stage, "package", "bin");
            yield* fs.makeDirectory(stageBin, { recursive: true });
            yield* fs.copyFile(old.binaryPath, join(stageBin, "codex.exe"));
            yield* fs.writeFileString(join(stageBin, "codex.exe.fixture-version"), "2.0.0");
            return yield* actual.spawn(
              ChildProcess.make(process.execPath, ["-e", "console.log('2.0.0')"]),
            );
          });
        });
        const candidates = codexCandidates(join(root, "t3"), releases, root);
        const program = yield* makeEngineProgram(candidates);
        const check = (force: boolean) =>
          program.verify(
            force,
            (_selected, _checking, applied) => Effect.sync(applied),
            () => {},
          );
        expect(yield* check(false)).toMatchObject({ source: "pe", version: "1.0.0" });
        const runtime = {
          engineInstallation: () => ({ state: "installed" as const }),
          list: () => Effect.succeed([]),
          act: () => Effect.void,
          installation: () => Effect.succeed(undefined),
          signIn: () => Effect.succeed(undefined),
        };
        const installer = yield* withCodexSetup(runtime, "fixture", releases, program.read, () =>
          check(true).pipe(
            Effect.map((selection) =>
              selection.state === "selected"
                ? { version: selection.version, managed: selection.source === "pe" }
                : undefined,
            ),
          ),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        const port = installer.providers(runtime);
        yield* port.act({ kind: "update-runtime", instanceId: "fixture" }, "codex");
        const result = yield* Effect.sync(() => port.codexSetup?.().installation).pipe(
          Effect.repeat({
            until: (result) => result?.phase === "succeeded" || result?.phase === "failed",
            schedule: Schedule.spaced("25 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
        expect(result).toMatchObject({
          phase: "succeeded",
          version: "2.0.0",
          installedVersion: "2.0.0",
          message: "Codex 2.0.0 installed.",
        });
        expect(yield* check(false)).toMatchObject({ source: "pe", version: "2.0.0" });
        const restarted = yield* makeEngineProgram(candidates);
        expect(
          yield* restarted.verify(
            false,
            (_selected, _checking, applied) => Effect.sync(applied),
            () => {},
          ),
        ).toMatchObject({ source: "pe", version: "2.0.0" });
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
