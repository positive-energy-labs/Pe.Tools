import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Cause, Effect, Fiber, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ProviderInstallation, ProviderSignIn } from "@pe/agent-contracts/agent-settings";
import type { ProviderRuntime } from "./provider-wire.ts";
import { productScratchPath } from "@pe/host-contracts/service-identity";
import { hostOwnership } from "../host-ownership.ts";
import { ProgramNotFound, programCommand } from "./engine-path.ts";
import { engineDiagnostics } from "./diagnostic.ts";

const installScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$scratch = $env:PE_CLAUDE_INSTALL_SCRATCH
New-Item -Path $scratch -ItemType Directory -Force | Out-Null
$installer = Join-Path $scratch ('pea-claude-' + [guid]::NewGuid() + '.ps1')
try {
  Invoke-WebRequest -UseBasicParsing -Uri 'https://claude.ai/install.ps1' -OutFile $installer -TimeoutSec 60
  $LASTEXITCODE = 0
  & $installer
  if ($LASTEXITCODE -ne 0) { throw 'Claude Code installer failed.' }
} finally { Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue }
`;

class ClaudeSetupRefused extends Schema.TaggedError<ClaudeSetupRefused>()(
  "ClaudeSetupRefused",
  {},
) {}

function browserLink(text: string) {
  for (const match of text.matchAll(/https:\/\/[^\s<>"\u001b]+/g)) {
    const url = URL.parse(match[0]);
    if (
      url &&
      /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(url.hostname) &&
      (url.searchParams.has("state") || url.searchParams.has("code_challenge"))
    )
      return url.href;
  }
  return undefined;
}

export const withClaudeSetup = Effect.fn("ProviderRuntime.withClaudeSetup")(function* (
  runtime: ProviderRuntime,
  instanceId: string,
  home: string,
  path: string,
  configuredBinary: () => Effect.Effect<string | undefined, unknown>,
  verifyInstall: (
    committed: (version: string) => void,
  ) => Effect.Effect<string | undefined, unknown>,
  startInstall: () => Effect.Effect<void, unknown>,
  stopInstall: () => void,
) {
  const scope = yield* Effect.scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const diagnostics = runtime.diagnostics ?? engineDiagnostics;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(ANTHROPIC_|CLAUDE_|CODEX_|OPENAI_)/i.test(key),
    ),
  );
  env.PATH = path;
  env.CLAUDE_CONFIG_DIR = home;
  const command = (args: readonly string[]) =>
    configuredBinary().pipe(
      Effect.flatMap((binary) => programCommand("claude", binary, args, env)),
    );
  let installation: ProviderInstallation | undefined;
  let signIn: ProviderSignIn | undefined;
  let installFiber: Fiber.Fiber<void> | undefined;
  let signInFiber: Fiber.Fiber<void> | undefined;
  const refresh = () =>
    runtime.act({ kind: "refresh-provider", instanceId }, "claudeAgent").pipe(Effect.ignore);

  return {
    ...runtime,
    ...(process.platform === "win32" ? { nativeClaude: instanceId } : {}),
    installation: (id) =>
      id === instanceId ? Effect.sync(() => installation) : runtime.installation(id),
    signIn: (id) => (id === instanceId ? Effect.sync(() => signIn) : runtime.signIn(id)),
    act: Effect.fn("ClaudeSetup.act")(function* (act, driver) {
      if (act.instanceId !== instanceId) return yield* runtime.act(act, driver);
      switch (act.kind) {
        case "install": {
          if (installFiber || process.platform !== "win32") return yield* new ClaudeSetupRefused();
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
                message: "Running the Claude Code installer.",
              };
              installation = state;
              let exitCode: number | undefined;
              const command = ChildProcess.make(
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
                  "-ExecutionPolicy",
                  "Bypass",
                  "-EncodedCommand",
                  Buffer.from(installScript, "utf16le").toString("base64"),
                ],
                {
                  env: {
                    ...env,
                    PE_CLAUDE_INSTALL_SCRATCH: productScratchPath(hostOwnership.rootPath),
                  },
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                },
              );
              installFiber = yield* Effect.gen(function* () {
                const status = yield* spawner.exitCode(command);
                exitCode = status;
                if (status !== 0) return yield* new ClaudeSetupRefused();
                const version = yield* verifyInstall(() => {
                  installation = {
                    ...state,
                    phase: "succeeded",
                    message: "Claude Code installed.",
                  };
                });
                if (!version) return yield* new ClaudeSetupRefused();
              }).pipe(
                Effect.timeout("8 minutes"),
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    const failure =
                      exit._tag === "Failure"
                        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
                        : undefined;
                    installFiber = undefined;
                    stopInstall();
                    if (installation?.phase === "succeeded" || exit._tag === "Success") return;
                    const cancelled = Cause.hasInterruptsOnly(exit.cause);
                    installation = {
                      ...state,
                      phase: cancelled ? "cancelled" : "failed",
                      message: cancelled
                        ? "Installation cancelled."
                        : failure instanceof ProgramNotFound
                          ? failure.message
                          : "Claude Code installation did not finish.",
                    };
                  }),
                ),
                Effect.onExit(() =>
                  diagnostics.event("setup-operation", {
                    act: "install",
                    setupId: instanceId,
                    operationId: state.operationId,
                    outcome: installation?.phase,
                    exitCode,
                  }),
                ),
                Effect.ignore,
                Effect.interruptible,
                Effect.forkIn(scope),
              );
            }),
          );
        }
        case "cancel-install": {
          if (!installFiber || installation?.operationId !== act.operationId)
            return yield* new ClaudeSetupRefused();
          yield* Fiber.interrupt(installFiber);
          return;
        }
        case "sign-in": {
          if (signInFiber) return yield* new ClaudeSetupRefused();
          const launch = yield* command(["auth", "login"]);
          const flowId = randomUUID();
          const state: ProviderSignIn = {
            flowId,
            phase: "starting",
            message: "Opening Claude sign-in.",
          };
          signIn = state;
          let exitCode: number | undefined;
          signInFiber = yield* Effect.gen(function* () {
            const handle = yield* spawner.spawn(launch);
            let tail = "";
            yield* Effect.all(
              [
                handle.all.pipe(
                  Stream.decodeText(),
                  Stream.runForEach((chunk) =>
                    Effect.sync(() => {
                      if (signIn?.interaction) return;
                      tail = (tail + chunk).slice(-16384);
                      const url = browserLink(tail);
                      if (url)
                        signIn = {
                          ...state,
                          phase: "waiting",
                          message: "Finish signing in with Claude in your browser.",
                          interaction: { type: "browser", id: flowId, url, requiresConsent: false },
                        };
                    }),
                  ),
                ),
                handle.exitCode.pipe(
                  Effect.flatMap((code) => {
                    exitCode = code;
                    return code === 0 ? Effect.void : new ClaudeSetupRefused();
                  }),
                ),
              ],
              { concurrency: 2 },
            );
          }).pipe(
            Effect.scoped,
            Effect.timeout("10 minutes"),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                signInFiber = undefined;
                signIn =
                  exit._tag === "Success"
                    ? { ...state, phase: "succeeded", message: "Signed in with Claude." }
                    : { ...state, phase: "failed", message: "Claude sign-in did not finish." };
              }),
            ),
            Effect.onExit((exit) =>
              diagnostics.event("setup-operation", {
                act: "sign-in",
                setupId: instanceId,
                operationId: flowId,
                outcome:
                  exit._tag === "Success"
                    ? "succeeded"
                    : Cause.hasInterruptsOnly(exit.cause)
                      ? "cancelled"
                      : "failed",
                exitCode,
              }),
            ),
            Effect.ignore,
            Effect.tap(refresh),
            Effect.forkIn(scope),
          );
          return;
        }
        case "cancel-sign-in": {
          if (!signInFiber || signIn?.flowId !== act.flowId) return yield* new ClaudeSetupRefused();
          yield* Fiber.interrupt(signInFiber);
          signIn = { flowId: act.flowId, phase: "cancelled", message: "Sign-in cancelled." };
          return;
        }
        case "sign-out": {
          if (signInFiber) return yield* new ClaudeSetupRefused();
          const status = yield* command(["auth", "logout"])
            .pipe(Effect.flatMap(spawner.exitCode))
            .pipe(Effect.timeout("20 seconds"));
          if (status !== 0) return yield* new ClaudeSetupRefused();
          signIn = undefined;
          return yield* refresh();
        }
        default:
          return yield* runtime.act(act, driver);
      }
    }),
  } satisfies ProviderRuntime;
});
