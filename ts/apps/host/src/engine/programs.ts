import { delimiter, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { versionEvidence } from "./diagnostic.ts";

export type ProgramPath = { path: string; source: "path" | "t3" | "pe" };
export type EngineProgram =
  | { state: "checking" | "missing" }
  | ({ state: "broken" } & ProgramPath)
  | ({ state: "installed"; version: string } & ProgramPath);

export const programOnPath = Effect.fn("EngineProgram.resolveOnPath")(function* (
  name: string,
  searchPath: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const segment of (searchPath ?? "").split(delimiter)) {
    const directory = segment.trim().replace(/^"(.*)"$/, "$1");
    if (!directory) continue;
    const path = resolve(directory, process.platform === "win32" ? `${name}.exe` : name);
    const stat = yield* fs.stat(path).pipe(Effect.option);
    if (Option.isSome(stat) && stat.value.type === "File")
      return { source: "path", path } satisfies ProgramPath;
  }
});

export const makeEngineProgram = Effect.fn("EngineProgram.make")(function* (
  resolvePath: Effect.Effect<ProgramPath | undefined, unknown, FileSystem.FileSystem>,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const writes = yield* Semaphore.make(1);
  const resolve = resolvePath.pipe(Effect.provideService(FileSystem.FileSystem, fs));
  let current: EngineProgram = { state: "checking" };
  let fingerprint: string | undefined;
  let checkedAt = 0;

  const verify = Effect.fn("EngineProgram.verify")(
    function* (force: boolean, candidate: ProgramPath | undefined) {
      const path = candidate ?? (yield* resolve);
      if (!path) {
        if (current.state !== "missing") current = { state: "missing" };
        fingerprint = undefined;
        return current;
      }
      const stat = yield* fs.stat(path.path);
      const next = JSON.stringify([path.source, path.path, stat.size.toString(), stat.mtime]);
      const now = yield* Clock.currentTimeMillis;
      if (!force && next === fingerprint && now - checkedAt < 60_000) return current;
      const version = yield* Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(path.path, ["--version"], { stdin: "ignore", stderr: "ignore" }),
        );
        const [output, code] = yield* Effect.all(
          [child.stdout.pipe(Stream.decodeText(), Stream.take(8), Stream.mkString), child.exitCode],
          { concurrency: 2 },
        );
        return code === 0 ? versionEvidence(output.trim()) : undefined;
      }).pipe(
        Effect.scoped,
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => undefined),
      );
      checkedAt = now;
      if (
        fingerprint !== next ||
        (version
          ? current.state !== "installed" || current.version !== version
          : current.state !== "broken")
      )
        current = version ? { ...path, state: "installed", version } : { ...path, state: "broken" };
      fingerprint = next;
      return current;
    },
    (effect) => writes.withPermit(effect.pipe(Effect.timeout("8 seconds"))),
  );

  return { read: () => current, verify };
});
