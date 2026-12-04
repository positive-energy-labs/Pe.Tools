import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProviderInstallation } from "@pe/agent-contracts/agent-settings";
import { Cause, Effect, Fiber, FileSystem, Option, Schedule, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ProviderRuntime } from "./provider-wire.ts";
import { ProgramNotFound } from "./engine-path.ts";
import { engineDiagnostics } from "./diagnostic.ts";
import { makeProgramProbe, type ProgramProbe } from "./program-probe.ts";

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

export const makeManagedCodex = Effect.fn("CodexSetup.managedPackage")(function* (
  root: string,
  removeRetired: (directory: string) => Effect.Effect<void, unknown>,
  sharedProbe?: ProgramProbe,
) {
  const fs = yield* FileSystem.FileSystem;
  const probe = sharedProbe ?? (yield* makeProgramProbe());
  const destination = join(root, "current");
  const binary = packageBinary(destination);

  // The service claim is per service name. Dev and dev-no-revit can share this home.
  // SQLite's exclusive writer lock is released by the OS even if a host exits mid-publication.
  const lock = Effect.try(() => {
    const db = new DatabaseSync(join(root, ".activation.sqlite"));
    try {
      db.exec("BEGIN IMMEDIATE");
      return db;
    } catch (cause) {
      db.close();
      throw cause;
    }
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("100 millis"),
      times: 40,
      while: ({ cause }) =>
        typeof cause === "object" && cause !== null && "errcode" in cause && cause.errcode === 5,
    }),
    Effect.timeout("5 seconds"),
  );
  const place = (from: string, to: string) => fs.rename(from, to);
  const reap = (path: string) => removeRetired(path).pipe(Effect.ignore);
  const stagePackage = (prefix: string) => fs.makeTempDirectoryScoped({ directory: root, prefix });
  const prepareInstall = stagePackage(".install-");
  const withPublication = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(lock, (db) => Effect.sync(() => db.close()));
        return yield* work;
      }),
    );
  const recover = Effect.fn("CodexSetup.recoverPublication")(function* () {
    const leftovers = (yield* fs.readDirectory(root)).filter((name) =>
      /^\.previous-[0-9a-f-]{36}$/i.test(name),
    );
    if (!(yield* fs.exists(destination))) {
      for (const name of leftovers) {
        const backup = join(root, name);
        if (!(yield* fs.exists(packageBinary(backup)))) continue;
        yield* place(backup, destination);
        break;
      }
    }
    // Windows can keep the previous executable open while its engine check is exiting.
    // A later pass retries cleanup without hiding the newly published current.
    for (const name of leftovers) yield* reap(join(root, name));
  });
  const activate = Effect.fn("CodexSetup.activate")(function* (staged: string, replace: boolean) {
    yield* withPublication(
      Effect.gen(function* () {
        yield* recover();
        if (!replace && (yield* probe("codex", binary))) return;
        const backup = join(root, `.previous-${randomUUID()}`);
        const exists = yield* fs.exists(destination);
        if (exists) yield* place(destination, backup);
        yield* place(staged, destination).pipe(
          Effect.onError(() =>
            exists ? place(backup, destination).pipe(Effect.ignore) : Effect.void,
          ),
        );
        if (exists) yield* reap(backup);
      }).pipe(Effect.uninterruptible),
    );
  });
  const ensureActive = Effect.fn("CodexSetup.ensureActive")(
    function* (promote: boolean) {
      if (!(yield* fs.exists(root))) return false;
      if (
        yield* withPublication(
          recover().pipe(Effect.uninterruptible, Effect.andThen(probe("codex", binary))),
        )
      )
        return true;
      if (!promote) return false;
      const releases = join(root, "releases");
      if (!(yield* fs.exists(releases))) return false;
      const candidates = (yield* fs.readDirectory(releases))
        .filter((name) => version.test(name))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      const valid = yield* Effect.forEach(
        candidates,
        (release) =>
          probe("codex", packageBinary(join(releases, release))).pipe(
            Effect.map((observed) => observed === release),
          ),
        { concurrency: "unbounded" },
      );
      const release = candidates[valid.indexOf(true)];
      if (!release) return false;
      // Stage the full package. Existing sessions can keep using the old release.
      const stage = yield* stagePackage(".promote-");
      const staged = join(stage, "package");
      yield* fs.copy(join(releases, release), staged);
      yield* activate(staged, false);
      return true;
    },
    Effect.scoped,
    Effect.catch((error) =>
      engineDiagnostics
        .event("engine-installation", {
          engine: "codex",
          outcome: "promotion-unavailable",
          cause: "promotion-unavailable",
          diagnostic:
            error._tag === "PlatformError"
              ? `${error.reason._tag}: ${error.reason.method}`
              : error._tag,
        })
        .pipe(Effect.as(undefined)),
    ),
  );
  return { root, binary, ensureActive, activate, prepareInstall };
});

export const withCodexSetup = Effect.fn("ProviderRuntime.withCodexSetup")(function* (
  runtime: ProviderRuntime,
  instanceId: string,
  managed: Effect.Success<ReturnType<typeof makeManagedCodex>>,
  verifyInstalled: (
    version: string,
    discover: boolean,
    staged: string,
    committed: (version: string) => void,
  ) => Effect.Effect<string | undefined, unknown>,
  startInstall: () => Effect.Effect<void, unknown>,
  stopInstall: () => void,
) {
  const scope = yield* Effect.scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const diagnostics = runtime.diagnostics ?? engineDiagnostics;
  let installation: ProviderInstallation | undefined;
  let installFiber: Fiber.Fiber<void> | undefined;
  const install = Effect.fn("CodexSetup.install")(function* (
    state: ProviderInstallation,
    discover: boolean,
  ) {
    const stage = yield* managed.prepareInstall;
    // This child is Windows PowerShell 5.1 and must resolve its own modules.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(OPENAI_|CODEX_|ANTHROPIC_|CLAUDE_|PSModulePath$)/i.test(key),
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
    const verified = yield* verifyInstalled(
      installedVersion,
      discover,
      join(stage, "package"),
      (version) => {
        installation = {
          ...state,
          phase: "succeeded",
          version,
          installedVersion: version,
          message: `Codex ${version} installed.`,
        };
      },
    );
    if (verified !== installedVersion) return yield* new CodexSetupFailed({ problem: "installer" });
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
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* startInstall();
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
            installFiber = yield* install(state, act.kind === "install").pipe(
              Effect.scoped,
              Effect.timeout("8 minutes"),
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  installFiber = undefined;
                  stopInstall();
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
                        : Option.isSome(error) && error.value instanceof ProgramNotFound
                          ? error.value.message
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
              Effect.interruptible,
              Effect.forkIn(scope),
            );
          }),
        );
      }),
    }),
  };
});
