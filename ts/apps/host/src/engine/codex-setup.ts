import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ProviderInstallation } from "@pe/agent-contracts/agent-settings";
import { Cause, Effect, Fiber, FileSystem, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ProviderRuntime } from "./provider-wire.ts";
import { engineDiagnostics } from "./diagnostic.ts";
import { programsOnPath, type EngineProgram, type ProgramPath } from "./programs.ts";
import { ProgramPathUnconfirmed, programPathNotice } from "./settings-write.ts";

const version = /^\d+\.\d+\.\d+$/;
const activeVersion = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)),
  }),
);
const peExecutable = (root: string, release: string) => join(root, release, "bin", "codex.exe");
const supportsInstall = process.platform === "win32" && process.arch === "x64";

export const codexCandidates = Effect.fn("CodexSetup.candidates")(function* (
  t3Tools: string,
  peReleases: string,
  searchPath: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const unavailable = (source: string) =>
    engineDiagnostics.event("program-discovery", {
      engine: "codex",
      source,
      outcome: "unavailable",
    });
  const [active, managed] = yield* Effect.all(
    [
      fs.readFileString(join(t3Tools, "active.json")).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(activeVersion)),
        Effect.map(Option.some),
        Effect.timeout("2 seconds"),
        Effect.catch((error) =>
          error._tag === "PlatformError" && error.reason._tag === "NotFound"
            ? Effect.succeed(Option.none())
            : unavailable("t3").pipe(Effect.as(Option.none())),
        ),
      ),
      fs.readDirectory(peReleases).pipe(
        Effect.timeout("2 seconds"),
        Effect.catch((error) =>
          error._tag === "PlatformError" && error.reason._tag === "NotFound"
            ? Effect.succeed([])
            : unavailable("pe").pipe(Effect.as([])),
        ),
      ),
    ],
    { concurrency: 2 },
  );
  const t3 = Option.isSome(active)
    ? [
        {
          source: "t3",
          path: join(
            t3Tools,
            active.value.version,
            "bin",
            process.platform === "win32" ? "codex.exe" : "codex",
          ),
        } satisfies ProgramPath,
      ]
    : [];
  const releases = managed
    .filter((name) => version.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  // Install, restart and recheck all select the first verified candidate in this order.
  return [
    ...releases.map(
      (release): ProgramPath => ({ source: "pe", path: peExecutable(peReleases, release) }),
    ),
    ...t3,
    ...programsOnPath("codex", searchPath),
  ];
});

// Stage the complete standalone package on the same volume as the physical release directories.
// A `current` junction would be blocked by Windows RedirectionGuard.
const installScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$release = Invoke-RestMethod -Uri 'https://api.github.com/repos/openai/codex/releases/latest' -TimeoutSec 60
if ($release.tag_name -notmatch '^rust-v(\d+\.\d+\.\d+)$') { throw 'Unexpected Codex release version.' }
$version = $Matches[1]
$name = 'codex-package-x86_64-pc-windows-msvc.tar.gz'
$asset = $release.assets | Where-Object name -eq $name | Select-Object -First 1
$url = "https://github.com/openai/codex/releases/download/$($release.tag_name)/$name"
if (-not $asset -or $asset.browser_download_url -cne $url) { throw 'Windows Codex package missing.' }
$archive = Join-Path $env:PE_CODEX_STAGE 'codex.tar.gz'
$package = Join-Path $env:PE_CODEX_STAGE 'package'
New-Item -ItemType Directory -Path $package | Out-Null
& "$env:SystemRoot\System32\curl.exe" --fail --silent --show-error --location --proto '=https' --max-time 300 --output $archive $url
if ($LASTEXITCODE -ne 0) { throw 'Codex download failed.' }
Write-Output 'verifying'
if ($asset.digest -and ($asset.digest -notmatch '^sha256:[0-9a-fA-F]{64}$' -or
    ('sha256:' + (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash) -ne $asset.digest)) { exit 2 }
Write-Output 'extracting'
& "$env:SystemRoot\System32\tar.exe" -xzf $archive -C $package
if ($LASTEXITCODE -ne 0) { throw 'Codex extraction failed.' }
Write-Output 'verifying'
$installed = & (Join-Path $package 'bin\codex.exe') --version
if ($LASTEXITCODE -ne 0 -or $installed -cne "codex-cli $version") { throw 'The downloaded Codex could not start.' }
Write-Output $version
`;

class CodexSetupFailed extends Schema.TaggedError<CodexSetupFailed>()("CodexSetupFailed", {
  problem: Schema.Literals(["busy", "source-changed", "installer", "checksum"]),
}) {}

export const withCodexSetup = Effect.fn("ProviderRuntime.withCodexSetup")(function* (
  runtime: ProviderRuntime,
  instanceId: string,
  peReleases: string,
  program: () => EngineProgram,
  verifyInstalled: () => Effect.Effect<{ version: string; managed: boolean } | undefined, unknown>,
) {
  const scope = yield* Effect.scope;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const diagnostics = runtime.diagnostics ?? engineDiagnostics;
  let installation: ProviderInstallation | undefined;
  let installFiber: Fiber.Fiber<void> | undefined;
  const install = Effect.fn("CodexSetup.install")(function* (state: ProviderInstallation) {
    yield* fs.makeDirectory(peReleases, { recursive: true });
    const stage = yield* fs.makeTempDirectoryScoped({ directory: peReleases, prefix: ".install-" });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(OPENAI_|CODEX_|ANTHROPIC_|CLAUDE_)/i.test(key),
      ),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(
        join(
          process.env.SystemRoot ?? "C:\\Windows",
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
          Buffer.from(installScript, "utf16le").toString("base64"),
        ],
        { env: { ...env, PE_CODEX_STAGE: stage }, stdin: "ignore", stderr: "ignore" },
      ),
    );
    let release: string | undefined;
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.sync(() => {
          if (line === "verifying" || line === "extracting") {
            installation = {
              ...state,
              phase: line,
              message: line === "verifying" ? "Verifying Codex." : "Extracting Codex.",
            };
          } else if (version.test(line)) release = line;
        }),
      ),
    );
    const status = yield* child.exitCode;
    if (status !== 0 || !release)
      return yield* new CodexSetupFailed({ problem: status === 2 ? "checksum" : "installer" });
    const installedVersion = release;
    const path = peExecutable(peReleases, installedVersion);
    // Publish only a complete package. Running turns can keep using the previous release.
    const active = program();
    if (active.state !== "selected" || active.path !== path) {
      const destination = join(peReleases, installedVersion);
      yield* Effect.gen(function* () {
        const backup = join(peReleases, `.previous-${randomUUID()}`);
        const exists = yield* fs.exists(destination);
        if (exists) yield* fs.rename(destination, backup);
        yield* fs
          .rename(join(stage, "package"), destination)
          .pipe(
            Effect.onError(() =>
              exists ? fs.rename(backup, destination).pipe(Effect.ignore) : Effect.void,
            ),
          );
        if (exists) yield* fs.remove(backup, { recursive: true }).pipe(Effect.ignore);
      }).pipe(Effect.uninterruptible);
    }
    const verified = yield* verifyInstalled();
    if (!verified) return yield* new CodexSetupFailed({ problem: "installer" });
    installation = {
      ...state,
      phase: "succeeded",
      version: verified.version,
      installedVersion: verified.version,
      message:
        verified.version === installedVersion && verified.managed
          ? `Codex ${verified.version} installed.`
          : `Codex ${verified.version} is in use from another installation.`,
    };
  });

  return {
    providers: (auth: ProviderRuntime): ProviderRuntime => ({
      ...auth,
      ...(supportsInstall ? { codexSetup: () => ({ installation }) } : {}),
      act: Effect.fn("CodexSetup.act")(function* (act, driver) {
        if (!supportsInstall || act.instanceId !== instanceId) return yield* auth.act(act, driver);
        if (act.kind === "cancel-install") {
          if (!installFiber || installation?.operationId !== act.operationId)
            return yield* new CodexSetupFailed({ problem: "source-changed" });
          return yield* Fiber.interrupt(installFiber);
        }
        if (act.kind !== "install" && act.kind !== "update-runtime")
          return yield* auth.act(act, driver);
        if (installFiber) return yield* new CodexSetupFailed({ problem: "busy" });
        const current = program();
        if (act.kind === "update-runtime" && "source" in current && current.source !== "pe")
          return yield* auth.act(act, driver);
        const state: ProviderInstallation = {
          operationId: randomUUID(),
          phase: "downloading",
          downloadedBytes: 0,
          totalBytes: null,
          version: null,
          installedVersion: current.state === "selected" ? current.version : null,
          canRemove: false,
          message: "Downloading Codex from OpenAI.",
        };
        installation = state;
        installFiber = yield* install(state).pipe(
          Effect.scoped,
          Effect.timeout("8 minutes"),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              installFiber = undefined;
              if (exit._tag === "Success" || installation?.phase === "succeeded") return;
              const cancelled = Cause.hasInterruptsOnly(exit.cause);
              const error = Cause.findErrorOption(exit.cause);
              if (Option.isSome(error) && error.value instanceof ProgramPathUnconfirmed) {
                installation = {
                  ...state,
                  phase: "unconfirmed",
                  message: programPathNotice(error.value),
                };
                return;
              }
              installation = {
                ...state,
                phase: cancelled ? "cancelled" : "failed",
                message: cancelled
                  ? "Codex installation cancelled."
                  : Option.isSome(error) &&
                      error.value instanceof CodexSetupFailed &&
                      error.value.problem === "checksum"
                    ? "The Codex download failed checksum verification."
                    : `${installation?.message ?? "Installing Codex."} Installation did not finish.`,
              };
            }),
          ),
          Effect.onExit((exit) =>
            diagnostics.event("setup-operation", {
              act: act.kind,
              setupId: instanceId,
              operationId: state.operationId,
              outcome: installation?.phase,
              version: installation?.installedVersion,
              cause:
                exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)
                  ? Option.match(Cause.findErrorOption(exit.cause), {
                      onNone: () => "unexpected",
                      onSome: (error) =>
                        error instanceof CodexSetupFailed ? error.problem : "unavailable",
                    })
                  : undefined,
            }),
          ),
          Effect.ignore,
          Effect.forkIn(scope),
        );
      }),
    }),
  };
});
