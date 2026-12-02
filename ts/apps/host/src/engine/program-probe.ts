import { stat } from "node:fs/promises";
import { Cause, Effect, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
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
      const child = yield* children.spawn(command);
      const [stdout, exit] = yield* Effect.all(
        [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: 2 },
      );
      const version = exit === 0 ? versionEvidence(stdout.trim()) : undefined;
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

export type ProgramProbe = Effect.Success<ReturnType<typeof makeProgramProbe>>;
