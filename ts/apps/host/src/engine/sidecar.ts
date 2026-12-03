import { execHostFile, spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { PE_AGENT_SHELL_VARIABLE } from "@pe/runtime/context";
import { Effect, Schema } from "effect";
import { z } from "zod";
import { hostOwnership } from "../host-ownership.ts";
import { engineDiagnostics } from "./diagnostic.ts";
import { stageDisabledEngineBrowser } from "./browser-policy.ts";

const manifestRoot = hostOwnership.installedRoot ?? hostOwnership.sourceRoot;
if (!manifestRoot) throw Error("T3 launch requires an owned product manifest.");
const manifest = z.object({ payloads: z.array(z.object({ name: z.string() }).loose()) });
const enginePayload = z.object({ source: z.string().min(1), entry: z.string().min(1) });
const t3Payload = enginePayload.parse(
  manifest
    .parse(JSON.parse(readFileSync(join(manifestRoot, "product.payloads.json"), "utf8")))
    .payloads.find(({ name }) => name === "t3"),
);
const t3Version = basename(t3Payload.source);
const loopback = "127.0.0.1";
const decodeBearer = Schema.decodeUnknownEffect(
  Schema.NonEmptyString.check(Schema.isPattern(/^\S+$/)),
);

class SidecarFailure extends Schema.TaggedError<SidecarFailure>()("SidecarFailure", {
  operation: Schema.Literals(["policy", "launch", "ready", "authenticate", "stop"]),
  cause: Schema.Unknown,
}) {}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const listener = createServer().once("error", reject);
    listener.listen(0, loopback, () => {
      const address = listener.address();
      listener.close((error) => {
        if (error) reject(error);
        else if (address && typeof address !== "string") resolve(address.port);
        else reject(Error("No loopback port was assigned"));
      });
    });
  });
}

export function sidecarEngineHomes(baseDir: string) {
  return { codex: join(baseDir, "codex"), claude: join(baseDir, "claude") };
}

export function sidecarEnvironment(baseDir: string, extraEnv: NodeJS.ProcessEnv) {
  // T3 owns its cache and state. Ignore ambient T3 configuration from other installations.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(T3(?:CODE_|_SERVICE_)|PE_T3_|CODEX_|CLAUDE_|OPENAI_|ANTHROPIC_)/i.test(key) &&
        (extraEnv.PATH === undefined || key.toUpperCase() !== "PATH"),
    ),
  );
  const homes = sidecarEngineHomes(baseDir);
  Object.assign(
    env,
    {
      CODEX_HOME: homes.codex,
      CLAUDE_CONFIG_DIR: homes.claude,
    },
    extraEnv,
    {
      T3CODE_HOME: baseDir,
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_TRACE_MIN_LEVEL: "None",
      [PE_AGENT_SHELL_VARIABLE]: "t3",
    },
  );
  return env;
}

export function sidecarExecutable() {
  if (hostOwnership.installedRoot)
    return join(hostOwnership.installedRoot, productInstallLayout["VersionedApp:t3"]);

  const { sourceRoot } = hostOwnership;
  if (!sourceRoot) throw Error("T3 launch requires an owned checkout.");
  const { entry, source } = t3Payload;
  return join(sourceRoot, source, process.platform === "win32" ? entry : basename(entry, ".exe"));
}

function launch(baseDir: string, port: number, extraEnv: NodeJS.ProcessEnv) {
  const executable = sidecarExecutable();
  const env = sidecarEnvironment(baseDir, extraEnv);
  // T3's Windows service launcher uses Node IPC to let the server close its database and children.
  // Effect's child-process port at 4.0.2 has no Node IPC channel.
  const child = spawnHostChild(
    "T3 sidecar",
    executable,
    ["serve", "--base-dir", baseDir, "--host", loopback, "--port", String(port)],
    {
      env: {
        ...env,
        T3_SERVICE_LAUNCHER_CONTEXT: JSON.stringify({ protocol: 4, childVersion: t3Version }),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  // The launcher context also advertises a remote update handoff. Only Pe can replace this payload.
  child.on("message", (message) => {
    if (
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === "request-update" &&
      child.connected
    ) {
      child.send(
        { type: "update-rejected", reason: "The Pe.Tools installer owns T3 updates." },
        () => {},
      );
    }
  });
  // Drain output without copying pairing material into Pe logs.
  child.stdout?.resume();
  child.stderr?.resume();
  const finished = new Promise<Error>((resolve) => {
    child.on("error", resolve);
    child.once("exit", (code, signal) => resolve(Error(`T3 exited (${code ?? signal})`)));
  });
  return { child, finished, env };
}

type SidecarProcess = ReturnType<typeof launch>;

function exited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
}

async function stop({ child, finished }: SidecarProcess) {
  if (exited(child)) return;
  if (child.connected) child.send({ type: "stop" }, () => {});
  const timeout = new AbortController();
  try {
    await Promise.race([finished, delay(8_000, undefined, { signal: timeout.signal, ref: false })]);
  } finally {
    timeout.abort();
  }
  if (exited(child)) return;
  if (process.platform === "win32") {
    await execHostFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      timeout: 4_000,
      windowsHide: true,
    });
  } else child.kill("SIGTERM");
  const forceTimeout = new AbortController();
  try {
    await Promise.race([
      finished,
      delay(6_000, undefined, { signal: forceTimeout.signal, ref: false }),
    ]);
  } finally {
    forceTimeout.abort();
  }
  if (!exited(child)) return Promise.reject(Error("T3 did not exit after shutdown"));
}

/**
 * Ready once T3 answers its environment descriptor. The environment id (what its thread links
 * name) is read from that same answer, best effort: an unreadable id is null, never a wait, so chat
 * links naming an environment draw as text and nothing else depends on it.
 */
async function ready(origin: string, process: SidecarProcess, signal: AbortSignal) {
  const probe = async (): Promise<string | null> => {
    while (!signal.aborted) {
      const response = await fetch(`${origin}/.well-known/t3/environment`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
      }).catch(() => undefined);
      if (response?.ok) {
        const descriptor: unknown = await response.json().catch(() => undefined);
        const id =
          typeof descriptor === "object" && descriptor !== null && "environmentId" in descriptor
            ? descriptor.environmentId
            : undefined;
        return typeof id === "string" && id ? id : null;
      }
      await response?.body?.cancel();
      await delay(200, undefined, { signal });
    }
    signal.throwIfAborted();
    throw signal.reason;
  };
  const ended = new AbortController();
  try {
    return await Promise.race([
      process.finished.then((error) => {
        ended.abort(error);
        return Promise.reject(error);
      }),
      probeWithExit(),
    ]);
  } finally {
    ended.abort();
  }
  function probeWithExit() {
    signal = AbortSignal.any([signal, ended.signal]);
    return probe();
  }
}

export const startSidecar = Effect.fn("T3Sidecar.start")(
  function* (baseDir: string, extraEnv: NodeJS.ProcessEnv = {}, policy?: "disable-browser") {
    if (policy === "disable-browser")
      yield* Effect.tryPromise({
        try: () => stageDisabledEngineBrowser(baseDir),
        catch: () =>
          new SidecarFailure({ operation: "policy", cause: "Could not stage browser policy." }),
      });
    const port = yield* Effect.tryPromise({
      try: freePort,
      catch: (cause) => new SidecarFailure({ operation: "launch", cause }),
    }).pipe(Effect.timeout("2 seconds"));
    let exitLogged = false;
    const reportExit = (child: ChildProcess) =>
      Effect.suspend(() => {
        if (exitLogged) return Effect.void;
        exitLogged = true;
        return engineDiagnostics.event("sidecar", {
          act: "exit",
          version: t3Version,
          pid: child.pid,
          outcome: child.pid === undefined ? "spawn-failed" : exited(child) ? "exited" : "unknown",
          exitCode: child.exitCode,
          signal: child.signalCode,
        });
      });
    const process = yield* Effect.acquireRelease(
      Effect.try({
        try: () => launch(baseDir, port, extraEnv),
        catch: (cause) => new SidecarFailure({ operation: "launch", cause }),
      }),
      (process) =>
        Effect.tryPromise({
          try: () => stop(process),
          catch: (cause) => new SidecarFailure({ operation: "stop", cause }),
        }).pipe(Effect.ensuring(reportExit(process.child)), Effect.orDie),
    );
    yield* Effect.forkScoped(
      Effect.promise(() => process.finished).pipe(Effect.andThen(reportExit(process.child))),
    );
    const origin = `http://${loopback}:${port}`;
    const environment = yield* Effect.tryPromise({
      try: (signal) => ready(origin, process, signal),
      catch: (cause) => new SidecarFailure({ operation: "ready", cause }),
    }).pipe(Effect.timeout("120 seconds"));
    const bearer = yield* Effect.tryPromise({
      try: async (signal) => {
        const { stdout } = await execHostFile(
          process.child.spawnfile,
          [
            "auth",
            "session",
            "issue",
            "--base-dir",
            baseDir,
            "--token-only",
            // T3 update RPCs require environment:maintain. Pe never issues that scope.
            "--scope",
            "orchestration:read",
            "--scope",
            "orchestration:operate",
            "--scope",
            "settings:write",
            "--scope",
            "providers:manage",
          ],
          {
            env: { ...process.env, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined },
            signal,
            timeout: 12_000,
            windowsHide: true,
          },
        );
        return stdout.trim();
      },
      catch: () =>
        new SidecarFailure({ operation: "authenticate", cause: "T3 session issue failed" }),
    }).pipe(
      Effect.flatMap(decodeBearer),

      Effect.mapError(
        () =>
          new SidecarFailure({
            operation: "authenticate",
            cause: "No T3 session bearer was issued",
          }),
      ),
    );
    yield* engineDiagnostics.event("sidecar", {
      act: "start",
      version: t3Version,
      pid: process.child.pid,
      outcome: "ready",
    });
    const slot = `t3:bearer:${baseDir}`;
    const token = readCredential(slot, () => bearer);
    yield* Effect.addFinalizer(() => Effect.sync(() => releaseCredential(slot, token)));
    return { origin, bearer: token, pid: process.child.pid, environment };
  },
  (effect) =>
    effect.pipe(
      Effect.tapError((error) =>
        engineDiagnostics.event("sidecar", {
          act: "start",
          version: t3Version,
          outcome: "failed",
          cause: error instanceof SidecarFailure ? error.operation : "timeout",
        }),
      ),
    ),
);
import { readCredential, releaseCredential } from "@pe/host-contracts/credential-read";
