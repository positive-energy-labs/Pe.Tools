import { HOST_CONTEXT_HEADER, productPathNames } from "@pe/host-contracts/contracts";
import {
  STATE_ROOT_ENV_VAR,
  resolveStateRoot,
} from "@positive-energy/revit-client/session-discovery";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { REVIT_LAUNCH_VARIABLE } from "../src/desktop-config.ts";

export interface HostClaim {
  readonly claimed: string;
  readonly pid: number;
  readonly port: number;
  readonly state: string;
  readonly contextFile: string;
}

export interface HostInstanceOptions {
  readonly revit?: { readonly launchId: string; readonly stateRoot?: string };
  readonly web?: boolean;
  readonly startupMs?: number;
}

const prefix = "pe-host-instance-";
const remove = (path: string) =>
  rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });

async function sweepAbandoned() {
  for (const name of await readdir(tmpdir())) {
    const owner = name.startsWith(prefix) && Number.parseInt(name.slice(prefix.length), 10);
    if (!owner) continue;
    try {
      process.kill(owner, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        await remove(join(tmpdir(), name)).catch(() => {});
    }
  }
}

export async function startHostInstance({
  revit,
  web = true,
  startupMs = 180_000,
}: HostInstanceOptions = {}) {
  await sweepAbandoned();
  const root = mkdtempSync(join(tmpdir(), `${prefix}${process.pid}-`));
  const paths = {
    root,
    home: join(root, "home"),
    firm: join(root, "firm"),
    sdkState: revit ? resolveStateRoot(revit.stateRoot) : join(root, "sdk"),
    log: join(root, "host.log"),
  };
  await mkdir(paths.home);
  const log = openSync(paths.log, "a");
  const launcher = spawn(
    process.execPath,
    [
      join(import.meta.dirname, "run-t3-pe.ts"),
      "--no-tray",
      "--base-dir",
      join(root, "t3"),
      ...(web ? [] : ["--no-web"]),
    ],
    {
      cwd: join(import.meta.dirname, ".."),
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => !/^(PE_(?!REVIT_)|T3CODE_(?!PE_DIR$))/i.test(name),
          ),
        ),
        PE_LANE: "dev",
        [productPathNames.productHomeVariable]: paths.home,
        [productPathNames.sharedRootVariable]: paths.firm,
        [STATE_ROOT_ENV_VAR]: paths.sdkState,
        [REVIT_LAUNCH_VARIABLE]: revit?.launchId,
      },
      stdio: ["ignore", log, log, "ipc"],
      windowsHide: true,
    },
  );
  closeSync(log);
  const exited = once(launcher, "exit");
  const claim = new Promise<HostClaim>((done) => {
    launcher.on("message", (message) => {
      if (typeof message === "object" && message && "claimed" in message)
        done(message as HostClaim);
    });
  });
  const failure = (what: string) =>
    Error(`${what}\n--- Host log ---\n${readFileSync(paths.log, "utf8").slice(-16_000)}`);

  let stopped: Promise<void> | undefined;
  const stop = () =>
    (stopped ??= (async () => {
      if (launcher.connected) launcher.disconnect();
      const late = delay(20_000, "late", { ref: false });
      if ((await Promise.race([exited.catch(() => {}), late])) === "late") {
        launcher.kill("SIGKILL");
        throw failure(`The Host instance did not stop in 20 s. Its files stay in ${root}.`);
      }
      await remove(root);
    })());

  const ready = async () => {
    const { claimed: instanceId, pid, port, state, contextFile } = await claim;
    const url = `http://127.0.0.1:${port}`;
    while ((await fetch(`${url}/_t3/`)).status === 503) await delay(250);
    const context = readFileSync(contextFile, "utf8").trim();
    return {
      url,
      pid,
      instanceId,
      paths: { ...paths, state },
      fetch(target: string | URL, init?: RequestInit) {
        const address = new URL(target, url);
        if (address.origin !== url) throw Error(`${address.origin} is not this Host (${url}).`);
        const headers = new Headers(init?.headers);
        if (!headers.has(HOST_CONTEXT_HEADER)) headers.set(HOST_CONTEXT_HEADER, context);
        return fetch(address, { ...init, redirect: "manual", headers });
      },
      stop,
      [Symbol.asyncDispose]: stop,
    };
  };
  try {
    return await Promise.race([
      ready(),
      exited.then(([code, signal]) => {
        throw Error(`The Host instance exited during startup (${code ?? signal}).`);
      }),
      delay(startupMs, undefined, { ref: false }).then(() => {
        throw Error(`The Host instance was not ready in ${startupMs / 1000} s.`);
      }),
    ]);
  } catch (error) {
    const told = failure(error instanceof Error ? error.message : String(error));
    await stop();
    throw told;
  }
}

export type HostInstance = Awaited<ReturnType<typeof startHostInstance>>;
