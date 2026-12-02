import { stat } from "node:fs/promises";
import { Cause, Effect, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { versionEvidence } from "./diagnostic.ts";
import { programCommand, programFile } from "./engine-path.ts";

// Effect's file info omits change time, which still moves when a writer restores mtime.
const identity = (path: string) =>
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
  const verified = new Map<string, string>();
  return Effect.fn("ProgramProbe.read")(
    function* (engine: "codex" | "claude", path: string, env: NodeJS.ProcessEnv = process.env) {
      const file = yield* Effect.promise(() => programFile(engine, path));
      const before = yield* Effect.promise(() => identity(file));
      if (!before) return;
      const prior = before.cacheable ? verified.get(before.stamp) : undefined;
      if (prior) return prior;
      const command = yield* programCommand(engine, file, ["--version"], env, {
        stderr: "ignore",
        forceKillAfter: "500 millis",
      });
      const child = yield* children.spawn(command);
      const [stdout, exit] = yield* Effect.all(
        [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: 2 },
      );
      const version = exit === 0 ? versionEvidence(stdout.trim()) : undefined;
      if (!version || before.stamp !== (yield* Effect.promise(() => identity(file)))?.stamp) return;
      if (!before.cacheable) return version;
      if (verified.size >= 64) {
        const oldest = verified.keys().next().value;
        if (oldest !== undefined) verified.delete(oldest);
      }
      verified.set(before.stamp, version);
      return version;
    },
    Effect.scoped,
    Effect.timeout("5 seconds"),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(undefined),
    ),
  );
});

export type ProgramProbe = Effect.Success<ReturnType<typeof makeProgramProbe>>;
