import { execFile } from "node:child_process";
import { delimiter, join } from "node:path";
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

export function registryPath(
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
  return [machinePath, expand(personal.get("PATH") ?? "", userEnv)].filter(Boolean).join(delimiter);
}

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
    Effect.map(({ machine, user }) => registryPath(machine, user, process.env) || process.env.PATH),
    Effect.timeout("4 seconds"),
    Effect.catch(() =>
      engineDiagnostics
        .event("engine-path", { outcome: "registry-unavailable" })
        .pipe(Effect.as(process.env.PATH)),
    ),
  );
});

/** Native sign-in verbs use the same PATH as the engine. */
export function programCommand(
  name: "claude" | "codex",
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) {
  return process.platform === "win32"
    ? ChildProcess.make([name, ...args].join(" "), [], { shell: true, stdin: "ignore", env })
    : ChildProcess.make(name, args, { stdin: "ignore", env });
}
