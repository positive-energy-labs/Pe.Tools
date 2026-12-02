import { stat } from "node:fs/promises";
import { Cause, Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { prepareWindowsProcessGuardian } from "@pe/browser";
import { versionEvidence } from "./diagnostic.ts";
import { programCommand, programFile } from "./engine-path.ts";

// Effect's file info omits change time, which still moves when a writer restores mtime.
export const programIdentity = (path: string) =>
  stat(path).then(
    (file) =>
      file.isFile()
        ? {
            stamp: `${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`,
            cacheable: file.ino > 0 && file.ctimeMs > 0,
          }
        : undefined,
    () => undefined,
  );

export const makeProgramProbe = Effect.fn("ProgramProbe.make")(function* () {
  const children = yield* ChildProcessSpawner.ChildProcessSpawner;
  const guardian = yield* prepareWindowsProcessGuardian();
  const verified = new Map<string, string>();
  const observe = Effect.fn("ProgramProbe.read")(
    function* (engine: "codex" | "claude", path: string, env: NodeJS.ProcessEnv = process.env) {
      const file = yield* Effect.promise(() => programFile(engine, path));
      const before = yield* Effect.promise(() => programIdentity(file));
      if (!before) return;
      const prior = before.cacheable ? verified.get(before.stamp) : undefined;
      if (prior) return { version: prior, file, stamp: before.stamp };
      const command = yield* programCommand(engine, file, ["--version"], env, {
        stderr: "ignore",
        forceKillAfter: "500 millis",
      });
      const launch = process.platform === "win32" ? jobCommand(yield* guardian, command) : command;
      const child = yield* children.spawn(launch);
      if (process.platform === "win32")
        yield* Effect.addFinalizer(() =>
          child.isRunning.pipe(
            Effect.flatMap((running) =>
              running
                ? Stream.empty.pipe(
                    Stream.run(child.stdin),
                    Effect.andThen(child.exitCode),
                    Effect.asVoid,
                  )
                : Effect.void,
            ),
            Effect.timeout("750 millis"),
            Effect.ignore,
          ),
        );
      const [stdout, exit] = yield* Effect.all(
        [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: 2 },
      );
      const output =
        process.platform === "win32" && exit === 0
          ? /^(.*)\nPEA_PROBE_EXIT 0\s*$/s.exec(stdout)?.[1]
          : exit === 0
            ? stdout
            : undefined;
      const version = output === undefined ? undefined : versionEvidence(output.trim());
      if (!version || before.stamp !== (yield* Effect.promise(() => programIdentity(file)))?.stamp)
        return;
      // A file can disappear after a good probe. The next Settings read re-stats it.
      const reading = { version, file, stamp: before.stamp };
      if (!before.cacheable) return reading;
      if (verified.size >= 64) {
        const oldest = verified.keys().next().value;
        if (oldest !== undefined) verified.delete(oldest);
      }
      verified.set(before.stamp, version);
      return reading;
    },
    Effect.scoped,
    Effect.timeout("5 seconds"),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(undefined),
    ),
  );
  return Object.assign(
    (engine: "codex" | "claude", path: string, env?: NodeJS.ProcessEnv) =>
      observe(engine, path, env).pipe(Effect.map((reading) => reading?.version)),
    { observe },
  );
});

function jobCommand(guardian: string, command: ChildProcess.StandardCommand) {
  const shell = typeof command.options.shell === "string" ? command.options.shell : undefined;
  const executable = shell ?? command.command;
  const line = shell ? `"${shell}" /d /s /c "${command.command}"` : `"${executable}" --version`;
  return ChildProcess.make(guardian, ["--run-job", executable, line], {
    ...command.options,
    shell: false,
    stdin: "pipe",
  });
}

export type ProgramProbe = Effect.Success<ReturnType<typeof makeProgramProbe>>;
