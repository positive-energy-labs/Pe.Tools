import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, extname, join, normalize } from "node:path";
import { promisify } from "node:util";
import { Effect, Schema } from "effect";
import { ChildProcess } from "effect/process";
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
  return rejected || !path ? defaults.get("PATH") : path;
});

export const freshWindowsPath = Effect.fn("EnginePath.read")(function* () {
  if (process.platform !== "win32") return process.env.PATH;
  return yield* Effect.tryPromise((signal) =>
    promisify(execFile)(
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
      { signal, windowsHide: true, encoding: "utf8" },
    ),
  ).pipe(
    Effect.flatMap(({ stdout }) => decode(stdout)),
    Effect.flatMap(({ machine, user }) => registryPath(machine, user, process.env)),
    Effect.timeout("4 seconds"),
    Effect.catch(() =>
      engineDiagnostics
        .event("engine-path", { outcome: "registry-unavailable" })
        .pipe(Effect.as(process.env.PATH)),
    ),
  );
});

/** Mirrors T3's shell.ts PATHEXT lookup and ClaudeExecutable.ts package entry order. */
export const programCommand = Effect.fn("EnginePath.authCommand")(function* (
  name: "claude" | "codex",
  configured: string | undefined,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) {
  const value = configured || name;
  const command =
    value === "~" ? homedir() : /^~[/\\]/.test(value) ? join(homedir(), value.slice(2)) : value;
  const options = { stdin: "ignore" as const, env };
  if (process.platform !== "win32") return ChildProcess.make(command, args, options);
  const isFile = (file: string) =>
    stat(file).then(
      (info) => info.isFile(),
      () => false,
    );
  const explicit = /[/\\]/.test(command);
  const resolved = yield* Effect.promise(async () => {
    const pathExt = Object.entries(env).find(([key]) => key.toUpperCase() === "PATHEXT")?.[1];
    const extensions = (
      pathExt
        ?.split(";")
        .map((ext) => ext.trim())
        .filter(Boolean) ?? []
    ).map((ext) => (ext.startsWith(".") ? ext : "." + ext).toUpperCase());
    const allowed = extensions.length ? extensions : [".COM", ".EXE", ".BAT", ".CMD"];
    const candidates = allowed.includes(extname(command).toUpperCase())
      ? [command]
      : allowed.map((ext) => command + ext);
    const dirs = explicit
      ? [""]
      : (env.PATH ?? "")
          .split(delimiter)
          .map((dir) => dir.trim().replaceAll('"', ""))
          .filter(Boolean);
    for (const dir of dirs) {
      for (const candidate of candidates) {
        const file = dir ? join(dir, candidate) : candidate;
        if (await isFile(file)) return file;
      }
    }
    return command;
  });
  const extension = extname(resolved).toLowerCase();
  if (name === "claude" && [".cmd", ".bat", ".ps1"].includes(extension)) {
    const folder = dirname(resolved);
    const npm = join(folder, "node_modules", "@anthropic-ai", "claude-code");
    const native = join(npm, "bin", "claude.exe");
    const js = join(npm, "cli.js");
    const winget = join(
      folder,
      "..",
      "Packages",
      "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe",
      "claude.exe",
    );
    if (yield* Effect.promise(() => isFile(native)))
      return ChildProcess.make(native, args, options);
    if (yield* Effect.promise(() => isFile(js)))
      return ChildProcess.make("node", [js, ...args], options);
    if (yield* Effect.promise(() => isFile(winget)))
      return ChildProcess.make(winget, args, options);
    return ChildProcess.make(command, args, options);
  }
  if (extension === ".cmd" || extension === ".bat") {
    // T3 escapes batch commands for cmd and the target's argv parser.
    const escape = (arg: string) =>
      `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`.replace(
        /([()\][%!^`"<> &|;, *?])/g,
        "^$1",
      );
    return ChildProcess.make([resolved, ...args].map(escape).join(" "), [], {
      ...options,
      shell: true,
    });
  }
  return ChildProcess.make(resolved, args, options);
}, Effect.timeout("10 seconds"));
