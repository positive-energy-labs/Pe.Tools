import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ProviderInstallation } from "@pe/agent-contracts/agent-settings";
import { Cause, Effect, Fiber, FileSystem, Option, Schema, Semaphore, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ProviderRuntime } from "./provider-wire.ts";
import { engineDiagnostics, versionEvidence } from "./diagnostic.ts";

const version = /^\d+\.\d+\.\d+$/;
const supportsInstall = process.platform === "win32" && process.arch === "x64";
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

const packageBinary = (directory: string) => join(directory, "bin", "codex.exe");

export const makeManagedCodex = Effect.fn("CodexSetup.managedPackage")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const publication = yield* Semaphore.make(1);
  const destination = join(root, "current");
  const binary = packageBinary(destination);
  const activate = Effect.fn("CodexSetup.activate")(function* (staged: string, replace: boolean) {
    yield* publication.withPermit(
      Effect.gen(function* () {
        if (!replace && (yield* fs.exists(binary))) return;
        const backup = join(root, `.previous-${randomUUID()}`);
        const exists = yield* fs.exists(destination);
        if (exists) yield* fs.rename(destination, backup);
        yield* fs
          .rename(staged, destination)
          .pipe(
            Effect.onError(() =>
              exists ? fs.rename(backup, destination).pipe(Effect.ignore) : Effect.void,
            ),
          );
        if (exists) yield* fs.remove(backup, { recursive: true }).pipe(Effect.ignore);
      }).pipe(Effect.uninterruptible),
    );
  });
  const verify = Effect.fn("CodexSetup.verifyRelease")(
    function* (file: string, release: string) {
      if (!(yield* fs.exists(file))) return false;
      const child = yield* spawner.spawn(
        ChildProcess.make(file, ["--version"], {
          stdin: "ignore",
          stderr: "ignore",
        }),
      );
      const [stdout, exit] = yield* Effect.all(
        [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: 2 },
      );
      return exit === 0 && versionEvidence(stdout.trim()) === release;
    },
    Effect.scoped,
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => false),
  );
  const ensureActive = Effect.fn("CodexSetup.ensureActive")(
    function* () {
      if (yield* fs.exists(binary)) return true;
      const releases = join(root, "releases");
      if (!(yield* fs.exists(releases))) return false;
      const candidates = (yield* fs.readDirectory(releases))
        .filter((name) => version.test(name))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      for (const release of candidates) {
        const source = join(releases, release);
        if (!(yield* verify(packageBinary(source), release))) continue;
        // Stage the full package. Existing sessions can keep using the old release.
        const stage = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: ".promote-" });
        const staged = join(stage, "package");
        yield* fs.copy(source, staged);
        yield* activate(staged, false);
        return true;
      }
      return false;
    },
    Effect.scoped,
    Effect.timeout("20 seconds"),
    Effect.catch(() =>
      engineDiagnostics
        .event("engine-installation", { engine: "codex", outcome: "promotion-unavailable" })
        .pipe(Effect.as(false)),
    ),
  );
  return { root, binary, ensureActive, activate };
});

export const withCodexSetup = Effect.fn("ProviderRuntime.withCodexSetup")(function* (
  runtime: ProviderRuntime,
  instanceId: string,
  managed: Effect.Success<ReturnType<typeof makeManagedCodex>>,
  verifyInstalled: () => Effect.Effect<string | undefined, unknown>,
) {
  const scope = yield* Effect.scope;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const diagnostics = runtime.diagnostics ?? engineDiagnostics;
  let installation: ProviderInstallation | undefined;
  let installFiber: Fiber.Fiber<void> | undefined;
  const install = Effect.fn("CodexSetup.install")(function* (state: ProviderInstallation) {
    yield* fs.makeDirectory(managed.root, { recursive: true });
    const stage = yield* fs.makeTempDirectoryScoped({
      directory: managed.root,
      prefix: ".install-",
    });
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
    yield* managed.activate(join(stage, "package"), true);
    const verified = yield* verifyInstalled();
    if (verified !== installedVersion) return yield* new CodexSetupFailed({ problem: "installer" });
    installation = {
      ...state,
      phase: "succeeded",
      version: verified,
      installedVersion: verified,
      message: `Codex ${verified} installed.`,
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
        const state: ProviderInstallation = {
          operationId: randomUUID(),
          phase: "downloading",
          downloadedBytes: 0,
          totalBytes: null,
          version: null,
          installedVersion: null,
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
