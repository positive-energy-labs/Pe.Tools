import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { PE_AGENT_SHELL_VARIABLE } from "@pe/runtime/context";
import { Effect, Schema } from "effect";

const t3Version = "0.1.13";
const loopback = "127.0.0.1";
const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const decodeBearer = Schema.decodeUnknownEffect(
  Schema.NonEmptyString.check(Schema.isPattern(/^\S+$/)),
);

class SidecarFailure extends Schema.TaggedError<SidecarFailure>()("SidecarFailure", {
  operation: Schema.Literals(["launch", "ready", "authenticate", "stop"]),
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

function launch(baseDir: string, port: number, extraEnv: NodeJS.ProcessEnv) {
  const launcher = join(dirname(require.resolve("t3/package.json")), "bin", "t3.mjs");
  // T3 owns its cache and state. Ignore ambient T3 configuration from other installations.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(T3(?:CODE_|_SERVICE_)|PE_T3_|CODEX_|CLAUDE_|OPENAI_|ANTHROPIC_)/i.test(key),
    ),
  );
  Object.assign(
    env,
    {
      CODEX_HOME: join(baseDir, "codex"),
      CLAUDE_CONFIG_DIR: join(baseDir, "claude"),
    },
    extraEnv,
    { T3CODE_HOME: baseDir, T3CODE_TELEMETRY_ENABLED: "false", [PE_AGENT_SHELL_VARIABLE]: "t3" },
  );
  // Effect's child-process port at 4.0.2 has no IPC channel, which the Windows service Stop requires.
  const child = spawn(
    process.execPath,
    [launcher, "serve", "--base-dir", baseDir, "--host", loopback, "--port", String(port)],
    {
      env: {
        ...env,
        T3_SERVICE_LAUNCHER_CONTEXT: JSON.stringify({ protocol: 4, childVersion: t3Version }),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  // The launcher inherits these pipes. Drain output without copying pairing material into Pe logs.
  child.stdout?.resume();
  child.stderr?.resume();
  const finished = new Promise<Error>((resolve) => {
    child.on("error", resolve);
    child.once("exit", (code, signal) => resolve(Error(`T3 exited (${code ?? signal})`)));
  });
  return { child, finished, launcher, env };
}

type SidecarProcess = ReturnType<typeof launch>;

function exited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
}

async function stop({ child, finished }: SidecarProcess) {
  if (exited(child)) return;
  // The npm launcher at the pin forwards the service IPC stop to the runtime on Windows as well.
  if (child.connected) child.send({ type: "stop" }, () => {});
  const timeout = new AbortController();
  try {
    await Promise.race([finished, delay(8_000, undefined, { signal: timeout.signal, ref: false })]);
  } finally {
    timeout.abort();
  }
  if (exited(child)) return;
  if (process.platform === "win32") {
    await exec("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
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

async function ready(origin: string, process: SidecarProcess, signal: AbortSignal) {
  const probe = async () => {
    while (!signal.aborted) {
      const response = await fetch(`${origin}/.well-known/t3/environment`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
      }).catch(() => undefined);
      await response?.body?.cancel();
      if (response?.ok) return;
      await delay(200, undefined, { signal });
    }
    signal.throwIfAborted();
  };
  const ended = new AbortController();
  try {
    await Promise.race([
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

export const startSidecar = Effect.fn("T3Sidecar.start")(function* (
  baseDir: string,
  extraEnv: NodeJS.ProcessEnv = {},
) {
  if (isSea())
    return yield* new SidecarFailure({
      operation: "launch",
      cause:
        "T3 requires a source host until the installed payload includes its runtime and launcher",
    });
  const port = yield* Effect.tryPromise({
    try: freePort,
    catch: (cause) => new SidecarFailure({ operation: "launch", cause }),
  }).pipe(Effect.timeout("2 seconds"));
  const process = yield* Effect.acquireRelease(
    Effect.try({
      try: () => launch(baseDir, port, extraEnv),
      catch: (cause) => new SidecarFailure({ operation: "launch", cause }),
    }),
    (process) =>
      Effect.tryPromise({
        try: () => stop(process),
        catch: (cause) => new SidecarFailure({ operation: "stop", cause }),
      }).pipe(Effect.orDie),
  );
  const origin = `http://${loopback}:${port}`;
  yield* Effect.tryPromise({
    try: (signal) => ready(origin, process, signal),
    catch: (cause) => new SidecarFailure({ operation: "ready", cause }),
  }).pipe(Effect.timeout("120 seconds"));
  const bearer = yield* Effect.tryPromise({
    try: async (signal) => {
      const { stdout } = await exec(
        process.child.spawnfile,
        [
          process.launcher,
          "auth",
          "session",
          "issue",
          "--base-dir",
          baseDir,
          "--token-only",
          "--scope",
          "orchestration:read",
          "--scope",
          "orchestration:operate",
          "--scope",
          "settings:write",
          "--scope",
          "providers:manage",
        ],
        { env: process.env, signal, timeout: 12_000, windowsHide: true },
      );
      return stdout.trim();
    },
    catch: () =>
      new SidecarFailure({ operation: "authenticate", cause: "T3 session issue failed" }),
  }).pipe(
    Effect.flatMap(decodeBearer),
    Effect.mapError(
      () =>
        new SidecarFailure({ operation: "authenticate", cause: "No T3 session bearer was issued" }),
    ),
  );
  return { origin, bearer, pid: process.child.pid };
});
