import { delimiter, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { versionEvidence } from "./diagnostic.ts";

export type ProgramPath = { path: string; source: "path" | "t3" | "pe" };
type VerifiedProgram = { state: "installed"; version: string } & ProgramPath;
export type EngineProgram =
  | { state: "checking" | "missing" | "failed" | "broken" }
  | VerifiedProgram;

export function programsOnPath(name: string, searchPath: string | undefined): ProgramPath[] {
  return (searchPath ?? "").split(delimiter).flatMap((segment) => {
    const directory = segment.trim().replace(/^"(.*)"$/, "$1");
    return directory
      ? [
          {
            source: "path",
            path: resolve(directory, process.platform === "win32" ? `${name}.exe` : name),
          },
        ]
      : [];
  });
}

export const makeEngineProgram = Effect.fn("EngineProgram.make")(function* (
  candidates: Effect.Effect<readonly ProgramPath[], unknown, FileSystem.FileSystem>,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const checks = yield* Semaphore.make(1);
  let current: EngineProgram = { state: "checking" };
  let lastVerified: { reading: VerifiedProgram; fingerprint: string; at: number } | undefined;

  const select = Effect.fn("EngineProgram.select")(function* (force: boolean) {
    let failed = false;
    let broken = false;
    const paths = yield* candidates;
    for (const candidate of paths) {
      const result = yield* fs.stat(candidate.path).pipe(Effect.timeout("1 second"), Effect.result);
      if (result._tag === "Failure") {
        if (result.failure._tag !== "PlatformError" || result.failure.reason._tag !== "NotFound")
          failed = true;
        continue;
      }
      const stat = result.success;
      if (stat.type !== "File") continue;
      const fingerprint = JSON.stringify([
        candidate.source,
        candidate.path,
        stat.size.toString(),
        stat.mtime,
      ]);
      const at = yield* Clock.currentTimeMillis;
      if (!force && lastVerified?.fingerprint === fingerprint && at - lastVerified.at < 60_000)
        return lastVerified.reading;
      const version = yield* Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(candidate.path, ["--version"], { stdin: "ignore", stderr: "ignore" }),
        );
        const [output, code] = yield* Effect.all(
          [child.stdout.pipe(Stream.decodeText(), Stream.take(8), Stream.mkString), child.exitCode],
          { concurrency: 2 },
        );
        return code === 0 ? versionEvidence(output.trim()) : undefined;
      }).pipe(
        Effect.scoped,
        Effect.timeout("3 seconds"),
        // Windows can throw synchronously for a corrupt executable header.
        Effect.catchDefect(() => Effect.succeed(undefined)),
        Effect.orElseSucceed(() => undefined),
      );
      if (version) {
        const reading =
          lastVerified?.fingerprint === fingerprint && lastVerified.reading.version === version
            ? lastVerified.reading
            : { ...candidate, state: "installed" as const, version };
        lastVerified = { reading, fingerprint, at };
        return reading;
      }
      broken = true;
    }
    return { state: failed ? "failed" : broken ? "broken" : "missing" } satisfies EngineProgram;
  });

  const verify = Effect.fn("EngineProgram.verify")(
    function* (
      force: boolean,
      apply: (
        reading: VerifiedProgram,
        checking: () => void,
        applied: () => void,
      ) => Effect.Effect<void, unknown>,
      changed: () => void,
    ) {
      const publish = (next: EngineProgram) => {
        if (next === current || (next.state === current.state && next.state !== "installed"))
          return;
        current = next;
        changed();
      };
      const next = yield* select(force).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.timeout("8 seconds"),
        Effect.option,
        Effect.catchDefect(() => Effect.succeed(Option.none())),
      );
      const selected: EngineProgram = Option.getOrElse(next, () => ({ state: "failed" }));
      if (selected.state !== "installed" || selected === current) {
        publish(selected);
        return current;
      }
      // A partial apply must settle without certifying the newly selected executable.
      yield* apply(
        selected,
        () => publish({ state: "checking" }),
        () => publish(selected),
      ).pipe(
        Effect.timeout("60 seconds"),
        Effect.onExit((exit) =>
          exit._tag === "Success" ? Effect.void : Effect.sync(() => publish({ state: "failed" })),
        ),
        Effect.catchDefect(() => Effect.void),
        Effect.ignore,
      );
      return current;
    },
    (effect) => checks.withPermit(effect),
  );
  return { read: () => current, verify };
});
