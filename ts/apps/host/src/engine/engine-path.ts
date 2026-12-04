import { stat } from "node:fs/promises";
import { delimiter, dirname, extname, isAbsolute, join, normalize, resolve } from "node:path";
import { Effect, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { isolatedEngineDiscovery, nativeClaudeDirectory } from "@pe/host-contracts/product-paths";
import { engineDiagnostics } from "./diagnostic.ts";

const readEnvironment = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Read-Environment($root, $key) {
  $values = @{}
  $entry = $root.OpenSubKey($key)
  if ($entry) {
    foreach ($name in $entry.GetValueNames()) {
      $value = $entry.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      if ($value -is [string]) { $values[$name] = $value }
    }
    $entry.Dispose()
  }
  $values
}
@{
  machine = Read-Environment ([Microsoft.Win32.Registry]::LocalMachine) 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'
  user = Read-Environment ([Microsoft.Win32.Registry]::CurrentUser) 'Environment'
} | ConvertTo-Json -Compress
`;

const record = Schema.Record(Schema.String, Schema.String);
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ machine: record, user: record })),
);

export const validPath = (value: string) => value.length <= 32_767 && !/\p{Cc}/u.test(value);

export function mergePath(...values: (string | undefined)[]) {
  const seen = new Set<string>();
  return values
    .flatMap((value) => (value ?? "").split(delimiter))
    .filter((entry) => {
      if (!entry.trim()) return false;
      const key =
        process.platform === "win32"
          ? normalize(entry.trim().replaceAll('"', ""))
              .replace(/[\\/]+$/, "")
              .toLowerCase()
          : normalize(entry);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(delimiter);
}

export const registryPath = Effect.fn("EnginePath.expandRegistry")(function* (
  machine: Record<string, string>,
  user: Record<string, string>,
  inherited: NodeJS.ProcessEnv,
) {
  const variables = (values: NodeJS.ProcessEnv) =>
    new Map(Object.entries(values).map(([key, value]) => [key.toUpperCase(), value]));
  const system = variables(machine);
  const personal = variables(user);
  const expand = (
    value: string,
    env: ReadonlyMap<string, string | undefined>,
    seen: ReadonlySet<string> = new Set(),
  ): string =>
    value.replace(/%([^%]+)%/g, (literal, name: string) => {
      const key = name.toUpperCase();
      const replacement = env.get(key);
      return replacement === undefined || seen.has(key)
        ? literal
        : expand(replacement, env, new Set([...seen, key]));
    });
  const defaults = variables(inherited);
  const machinePath = expand(
    system.get("PATH") ?? "",
    new Map([...defaults, ...system]),
    new Set(["PATH"]),
  );
  const userEnv = new Map([...defaults, ...system, ...personal, ["PATH", machinePath]]);
  const userPath = expand(personal.get("PATH") ?? "", userEnv);
  const path = mergePath(machinePath, userPath);
  const rejected = !validPath(machinePath)
    ? "machine"
    : !validPath(userPath)
      ? "user"
      : !validPath(path)
        ? "combined"
        : undefined;
  if (rejected)
    yield* engineDiagnostics.event("engine-path", {
      outcome: "registry-rejected",
      value: rejected,
    });
  return rejected || !path ? defaults.get("PATH") : mergePath(defaults.get("PATH"), path);
});

const freshWindowsPath = Effect.fn("EnginePath.read")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  scratch?: string,
) {
  if (scratch) return join(scratch, "engine-fixtures");
  if (process.platform !== "win32") return process.env.PATH;
  const command = ChildProcess.make(
    join(
      process.env.SystemRoot ?? "C:/Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(readEnvironment, "utf16le").toString("base64"),
    ],
    { windowsHide: true, stderr: "ignore", forceKillAfter: "500 millis" },
  );
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(command);
      const [stdout, exitCode] = yield* Effect.all(
        [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: 2 },
      );
      if (exitCode !== 0) return yield* new RegistryReadFailed({ exitCode });
      return yield* decode(stdout);
    }),
  ).pipe(
    Effect.flatMap(({ machine, user }) => registryPath(machine, user, process.env)),
    Effect.timeout("4 seconds"),
    Effect.catch(() =>
      engineDiagnostics
        .event("engine-path", { outcome: "registry-unavailable" })
        .pipe(Effect.as(process.env.PATH)),
    ),
  );
});

class RegistryReadFailed extends Schema.TaggedError<RegistryReadFailed>()("RegistryReadFailed", {
  exitCode: Schema.Number,
}) {}

export const engineDiscovery = Effect.fn("EnginePath.roots")(function* (
  scratch: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const isolated = isolatedEngineDiscovery();
  const native = isolated ? join(scratch, "claude-bin") : nativeClaudeDirectory();
  const path = mergePath(yield* freshWindowsPath(spawner, isolated ? scratch : undefined), native);
  if (isolated) yield* engineDiagnostics.event("engine-discovery", { path, source: "fixture" });
  return validPath(path) ? path : "";
});

export class ProgramNotFound extends Schema.TaggedError<ProgramNotFound>()("ProgramNotFound", {
  searched: Schema.String,
}) {
  override get message() {
    return `No working executable found. Searched: ${this.searched}`;
  }
}

export class AuthProgramMissing extends Schema.TaggedError<AuthProgramMissing>()(
  "AuthProgramMissing",
  {},
) {}

const isFile = (file: string) =>
  stat(file).then(
    (info) => info.isFile(),
    () => false,
  );

const claudePackageEntry = async (launcher: string) => {
  if (process.platform !== "win32" || !/\.(cmd|bat|ps1)$/i.test(launcher)) return launcher;
  const folder = dirname(launcher);
  const candidates = [
    join(folder, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
    join(
      folder,
      "..",
      "Packages",
      "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe",
      "claude.exe",
    ),
  ];
  for (const candidate of candidates) if (await isFile(candidate)) return candidate;
  return launcher;
};

export const programFile = (name: "claude" | "codex", path: string) =>
  name === "claude" ? claudePackageEntry(path) : Promise.resolve(path);

/** The pinned sidecar does not export its resolver. Bind its default before saving the setup. */
export const resolveEngineProgram = Effect.fn("EnginePath.resolve")(
  function* <A>(
    name: "claude" | "codex",
    env: NodeJS.ProcessEnv,
    probe: (path: string) => Effect.Effect<A | undefined, unknown>,
  ) {
    const extensions =
      process.platform === "win32"
        ? (
            Object.entries(env).find(([key]) => key.toUpperCase() === "PATHEXT")?.[1] ||
            ".COM;.EXE;.BAT;.CMD"
          )
            .split(";")
            .map((ext) => ext.trim())
            .filter((ext) => /^\.?[a-z0-9]+$/i.test(ext))
            .map((ext) => (ext.startsWith(".") ? ext : "." + ext).toLowerCase())
        : [""];
    const candidates = (env.PATH?.split(delimiter) ?? [])
      .filter((directory) => directory.trim())
      .flatMap((directory) =>
        extensions.map((extension) =>
          resolve(directory.trim().replaceAll('"', ""), name + extension),
        ),
      );
    const seen = new Set<string>();
    const result = yield* Stream.fromIterable(candidates).pipe(
      Stream.mapEffect((candidate) => Effect.promise(() => programFile(name, candidate))),
      Stream.filter((path) => {
        const key = process.platform === "win32" ? normalize(path).toLowerCase() : path;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
      Stream.filterEffect((path) => Effect.promise(() => isFile(path))),
      Stream.mapEffect(
        (path) =>
          probe(path).pipe(
            Effect.timeout("3 seconds"),
            Effect.orElseSucceed(() => undefined),
            Effect.map((reading) => (reading === undefined ? undefined : { path, reading })),
          ),
        { concurrency: 4 },
      ),
      Stream.filter((result) => result !== undefined),
      Stream.runHead,
    );
    return Option.getOrUndefined(result);
  },
  Effect.timeout("15 seconds"),
  Effect.orElseSucceed(() => undefined),
);

export const programCommand = Effect.fn("EnginePath.authCommand")(function* (
  name: "claude" | "codex",
  configured: string | undefined,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: Pick<ChildProcess.CommandOptions, "forceKillAfter" | "stderr"> = {},
) {
  if (!configured || !isAbsolute(configured)) return yield* new AuthProgramMissing();
  const resolved = yield* Effect.promise(() => programFile(name, configured));
  if (!(yield* Effect.promise(() => isFile(resolved)))) return yield* new AuthProgramMissing();
  const launch = { stdin: "ignore" as const, env, ...options };
  if (process.platform !== "win32") return ChildProcess.make(resolved, args, launch);
  const extension = extname(resolved).toLowerCase();
  if (extension === ".cmd" || extension === ".bat") {
    if (args.length === 1 && args[0] === "--version") {
      // Node uses cmd.exe /d /s /c for this shell. Expand the path inside quotes
      // so path characters cannot become commands or undergo another expansion.
      return ChildProcess.make('"%PEA_ENGINE_VERSION_PROGRAM%" --version', [], {
        ...launch,
        env: { ...env, PEA_ENGINE_VERSION_PROGRAM: resolved },
        shell: join(env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows", "System32", "cmd.exe"),
      });
    }
    // T3 escapes batch commands for cmd and the target's argv parser.
    const escape = (arg: string) =>
      `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`.replace(
        /([()\][%!^`"<> &|;, *?])/g,
        "^$1",
      );
    return ChildProcess.make([resolved, ...args].map(escape).join(" "), [], {
      ...launch,
      shell: true,
    });
  }
  return ChildProcess.make(resolved, args, launch);
}, Effect.timeout("10 seconds"));
