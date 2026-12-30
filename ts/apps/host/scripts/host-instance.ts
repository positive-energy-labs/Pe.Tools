import { HOST_CONTEXT_HEADER, productPathNames } from "@pe/host-contracts/contracts";
import {
  STATE_ROOT_ENV_VAR,
  findSession,
  resolveStateRoot,
} from "@positive-energy/revit-client/session-discovery";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { copyFile, link, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { REVIT_LAUNCH_VARIABLE } from "../src/desktop-config.ts";

export interface HostClaim {
  readonly claimed: string;
  readonly pid: number;
  readonly port: number;
  readonly state: string;
  readonly contextFile: string;
}

export interface HostInstancePaths {
  readonly root: string;
  readonly home: string;
  readonly shared: string;
  readonly firm: string;
  readonly sdkState: string;
  readonly log: string;
}

export interface HostInstanceOptions {
  readonly revit?: {
    readonly launchId: string;
    readonly stateRoot?: string;
    readonly peer?: boolean;
  };
  readonly sharedRoot?: string;
  readonly root?: string;
  readonly seed?: (paths: HostInstancePaths, env: NodeJS.ProcessEnv) => unknown;
  readonly web?: boolean | "source";
  readonly startupMs?: number;
  readonly evidence?: string;
}

const prefix = "pe-host-instance-";
const remove = (path: string) =>
  rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

export interface ProductHomeFile {
  readonly productHome: string;
  readonly sharedRoot: string;
  readonly sourceRoot: string;
  readonly ownerPid: number;
}
export const PRODUCT_HOME_FILE = "product-home.json";
export const KEPT_HOSTS = "hosts";

async function lendHome(launchId: string, stateRoot: string, home: ProductHomeFile) {
  const session = await findSession({ launchId }, { stateRoot, includeDead: true });
  if (!session) throw Error(`Revit ${launchId} has no session record in ${stateRoot}.`);
  const file = join(session.record.startupDirectory, PRODUCT_HOME_FILE);
  const draft = `${file}.${process.pid}-${Date.now()}`;
  await writeFile(draft, JSON.stringify(home));
  try {
    const owner = await readFile(file, "utf8").then(
      (text) => (JSON.parse(text) as ProductHomeFile).ownerPid,
      () => undefined,
    );
    if (owner && !alive(owner)) await rm(file, { force: true });
    await link(draft, file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      throw Error(
        `Revit ${launchId} already uses the home of the Host that process ${owner} started. Stop that Host, or start this one with revit.peer.`,
      );
    });
  } finally {
    await rm(draft, { force: true });
  }
  return () => remove(file);
}

async function sweepAbandoned() {
  for (const name of await readdir(tmpdir())) {
    const owner = name.startsWith(prefix) && Number.parseInt(name.slice(prefix.length), 10);
    if (owner && !alive(owner)) await remove(join(tmpdir(), name)).catch(() => {});
  }
}

export async function startHostInstance({
  revit,
  sharedRoot,
  root: keptRoot,
  seed,
  web = true,
  startupMs = 180_000,
  evidence,
}: HostInstanceOptions = {}) {
  await sweepAbandoned();
  const root = keptRoot ?? mkdtempSync(join(tmpdir(), `${prefix}${process.pid}-`));
  const shared = sharedRoot ?? join(root, "shared");
  const paths: HostInstancePaths = {
    root,
    home: join(root, "home"),
    shared,
    firm: join(shared, "Software", "Pe.Tools"),
    sdkState: revit ? resolveStateRoot(revit.stateRoot) : join(root, "sdk"),
    log: join(root, "host.log"),
  };
  const settings = join(paths.home, productPathNames.homeSettingsDirectoryName);
  await mkdir(settings, { recursive: true });
  await writeFile(join(settings, "aperture.json"), '{ "gateway": false }', { flag: "wx" }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    },
  );
  const env: NodeJS.ProcessEnv = {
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
  };
  await seed?.(paths, env);
  const quieting = performance.now();
  const { stdout: database } = await promisify(execFile)(
    process.execPath,
    [join(import.meta.dirname, "quiet-automations.ts")],
    {
      env,
      windowsHide: true,
    },
  );
  const quieted = ((performance.now() - quieting) / 1000).toFixed(1);
  const log = openSync(paths.log, "a");
  const spawned = performance.now();
  const since = () => `${((performance.now() - spawned) / 1000).toFixed(1)} s`;
  const launcher = spawn(
    process.execPath,
    [
      join(import.meta.dirname, "run-t3-pe.ts"),
      "--no-tray",
      "--base-dir",
      join(root, "t3"),
      ...(web === "source" ? ["--frontend"] : web ? [] : ["--no-web"]),
    ],
    {
      cwd: join(import.meta.dirname, ".."),
      env,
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
  const logged = () => readFileSync(paths.log, "utf8");
  let firstLine = "never";
  const listening = setInterval(() => {
    if (!/Plugin host pid=\d+\s+\S/.test(logged())) return;
    firstLine = since();
    clearInterval(listening);
  }, 250).unref();
  const hostPid = () => Number(/Plugin host pid=(\d+)/.exec(logged())?.[1]);
  const failure = (what: string) => {
    const child = hostPid();
    const states = [
      `launcher ${launcher.exitCode ?? launcher.signalCode ?? "alive"}`,
      `Host process ${child ? `${child} ${alive(child) ? "alive" : "gone"}` : "not started"}`,
      `first Host line after: ${firstLine}`,
    ];
    return Error(`${what} (${states.join(", ")})\n--- Host log ---\n${logged().slice(-16_000)}`);
  };

  const keep = async (...files: string[]) => {
    if (!evidence) return;
    try {
      const folder = join(evidence, KEPT_HOSTS, String(hostPid() || launcher.pid));
      await mkdir(folder, { recursive: true });
      for (const file of files.filter(existsSync))
        await copyFile(file, join(folder, basename(file)));
    } catch (error) {
      console.error("The files of a Host could not be kept.", error);
    }
  };
  let takeHomeBack: (() => Promise<void>) | undefined;
  let stopped: Promise<void> | undefined;
  const stop = () =>
    (stopped ??= (async () => {
      clearInterval(listening);
      await takeHomeBack?.();
      if (launcher.connected) launcher.disconnect();
      const late = delay(20_000, "late", { ref: false });
      if ((await Promise.race([exited.catch(() => {}), late])) === "late") {
        launcher.kill("SIGKILL");
        await keep(paths.log);
        throw failure(`The Host instance did not stop in 20 s. Its files stay in ${root}.`);
      }
      await keep(paths.log, database, `${database}-wal`);
      if (!keptRoot) await remove(root);
    })());

  const ready = async () => {
    const { claimed: instanceId, pid, port, state, contextFile } = await claim;
    const url = `http://127.0.0.1:${port}`;
    while ((await fetch(`${url}/_t3/`)).status === 503) await delay(250);
    const frontend = new RegExp(`Browser: (\\S+)\\nBackend: ${url} \\(pid ${pid}\\)`);
    let webUrl = web === "source" ? undefined : url;
    while (!(webUrl ??= frontend.exec(readFileSync(paths.log, "utf8"))?.[1]))
      await delay(250, undefined, { ref: false });
    const context = readFileSync(contextFile, "utf8").trim();
    if (revit && !revit.peer)
      takeHomeBack = await lendHome(revit.launchId, paths.sdkState, {
        productHome: paths.home,
        sharedRoot: paths.firm,
        sourceRoot: resolve(import.meta.dirname, "../../../.."),
        ownerPid: process.pid,
      });
    console.log(
      `Host ${pid}: automations off in ${quieted} s, then first line after ${firstLine}, ready after ${since()}.`,
    );
    return {
      url,
      webUrl,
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
