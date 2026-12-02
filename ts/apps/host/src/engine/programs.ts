import { delimiter, dirname, extname, join, resolve } from "node:path";
import { Clock, Effect, FileSystem, Option, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { versionEvidence } from "./diagnostic.ts";

export type ProgramPath = { path: string; source: "path" | "t3" | "pe" };
type VerifiedProgram = { state: "selected"; version: string } & ProgramPath;
export type EngineProgram =
  | { state: "checking" | "missing" | "failed" | "broken" }
  | VerifiedProgram;

export function programsOnPath(name: string, searchPath: string | undefined): ProgramPath[] {
  // Mirrors @t3tools/shared/shell.ts's Windows PATH and PATHEXT order.
  // ClaudeExecutable.ts resolves a selected launcher to its package entry for the SDK.
  const defaults = [".com", ".exe", ".bat", ".cmd"];
  const configured = (process.env.PATHEXT ?? "")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
  const extensions =
    process.platform === "win32" ? (configured.length ? [...new Set(configured)] : defaults) : [""];
  return (searchPath ?? "").split(delimiter).flatMap((segment) => {
    const directory =
      process.platform !== "win32" && segment === "" && searchPath
        ? "."
        : segment.trim().replace(/^"(.*)"$/, "$1");
    return directory
      ? extensions.map((ext) => ({
          source: "path" as const,
          path: resolve(directory, `${name}${ext}`),
        }))
      : [];
  });
}

export function programCommand(path: string, args: readonly string[], env?: NodeJS.ProcessEnv) {
  if (
    process.platform === "win32" &&
    (path === "claude" ||
      path === "codex" ||
      [".bat", ".cmd"].includes(extname(path).toLowerCase()))
  ) {
    // cmd expands the path inside quotes. The caller's arguments are program verbs and flags.
    return ChildProcess.make(`"%PE_PROGRAM_LAUNCHER%" ${args.join(" ")}`, [], {
      shell: true,
      stdin: "ignore",
      env: { ...env, PE_PROGRAM_LAUNCHER: path },
    });
  }
  return ChildProcess.make(path, args, { env, stdin: "ignore" });
}

export const makeEngineProgram = Effect.fn("EngineProgram.make")(function* (
  candidates: Effect.Effect<readonly ProgramPath[], unknown, FileSystem.FileSystem>,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const checks = yield* Semaphore.make(1);
  let current: EngineProgram = { state: "checking" };
  let candidateFound = false;
  let lastVerified: { reading: VerifiedProgram; fingerprint: string; at: number } | undefined;

  const select = Effect.fn("EngineProgram.select")(function* (
    paths: readonly ProgramPath[],
    force: boolean,
    foundFile: () => void,
  ) {
    let failed = false;
    let broken = false;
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
      foundFile();
      const at = yield* Clock.currentTimeMillis;
      let executable = candidate;
      if (process.platform === "win32" && /(?:^|[\\/])claude\.ps1$/i.test(candidate.path)) {
        const home = dirname(candidate.path);
        const entries = [
          join(home, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
          join(
            home,
            "..",
            "Packages",
            "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe",
            "claude.exe",
          ),
        ];
        for (const path of entries) {
          if (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))) {
            executable = { ...candidate, path };
            break;
          }
        }
        if (executable === candidate) {
          broken = true;
          continue;
        }
      }
      if (!force && lastVerified?.fingerprint === fingerprint && at - lastVerified.at < 60_000)
        return lastVerified.reading;
      const version = yield* Effect.gen(function* () {
        const child = yield* spawner.spawn(programCommand(executable.path, ["--version"]));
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
            : { ...executable, state: "selected" as const, version };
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
      clear?: () => Effect.Effect<void, unknown>,
    ) {
      const previousCandidate = candidateFound;
      const publish = (next: EngineProgram) => {
        if (
          (next === current || (next.state === current.state && next.state !== "selected")) &&
          previousCandidate === candidateFound
        )
          return;
        current = next;
        changed();
      };
      let seen = false;
      const paths = yield* candidates.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.timeout("8 seconds"),
        Effect.option,
        Effect.catchDefect(() => Effect.succeed(Option.none())),
      );
      let selected: EngineProgram = { state: Option.isSome(paths) ? "missing" : "failed" };
      if (Option.isSome(paths))
        for (const source of ["pe", "t3", "path"] as const) {
          const group = paths.value.filter((candidate) => candidate.source === source);
          if (!group.length) continue;
          const found = yield* select(group, force, () => {
            seen = true;
          }).pipe(
            Effect.timeoutOrElse({
              duration: "4 seconds",
              orElse: () => Effect.succeed({ state: "failed" } as const),
            }),
          );
          if (found.state === "selected") {
            selected = found;
            break;
          }
          if (found.state !== "missing" && selected.state !== "failed") selected = found;
        }
      candidateFound = seen;
      if (selected.state !== "selected" || (!force && selected === current)) {
        if (clear && selected.state === "missing" && (force || current.state !== "missing")) {
          const cleared = yield* clear().pipe(Effect.result);
          if (cleared._tag === "Failure") selected = { state: "failed" };
        }
        publish(selected);
        return current;
      }
      // Certify the selection only after the settings write succeeds.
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
  return { read: () => current, hasCandidate: () => candidateFound, verify };
});
