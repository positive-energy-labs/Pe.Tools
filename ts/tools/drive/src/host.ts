import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import {
  discoverServiceSync,
  readServiceFileSync,
  SHUTDOWN_TOKEN_HEADER,
  sourceServiceName,
  type ServiceFile,
} from "@pe/revit-client/pe-service";
import { buildHost } from "./build.ts";
import {
  appendRunLog,
  buildRunEnv,
  CHECKOUT,
  freePort,
  loadRun,
  pidAlive,
  runDir,
  samePath,
  saveRun,
  type RunState,
} from "./env.ts";
import { Failed } from "./fleet.ts";

export interface DiscoveredRunService {
  pid: number;
  port: number;
  token: string;
  file: string;
  instanceId?: string;
  lane?: string;
  sourceRoot?: string;
  executablePath?: string;
}

export interface HttpResponse {
  status: number | null;
  body: unknown;
}

export function refuseOwner(
  state: Pick<RunState, "revitBefore" | "serviceBefore">,
  pid?: number | null,
  port?: number | null,
): void {
  if (pid != null && state.revitBefore.includes(pid)) {
    throw new Failed(`Refusing to target owner process ${pid} present before setup`);
  }
  const prior = state.serviceBefore as { pid?: number; port?: number } | null | undefined;
  if (pid != null && prior?.pid === pid) {
    throw new Failed(`Refusing to target owner process ${pid} present before setup`);
  }
  if (port != null && prior?.port === port) {
    throw new Failed(`Refusing to target owner port ${port} listening before setup`);
  }
}

function toRunService(svc: ServiceFile, file: string): DiscoveredRunService {
  return {
    pid: svc.pid,
    port: svc.port,
    token: svc.token(),
    file,
    instanceId: svc.instanceId,
    lane: svc.lane,
    sourceRoot: svc.sourceRoot,
    executablePath: svc.executablePath,
  };
}

export function discoverRunService(
  state: Pick<RunState, "lane" | "home" | "installation" | "checkout">,
): DiscoveredRunService | null {
  const checkout = state.checkout || CHECKOUT;
  if (state.lane === "installed") {
    const installRoot = state.installation?.root;
    if (!installRoot) return null;
    const svc =
      discoverServiceSync(installRoot, "host") ?? readServiceFileSync(installRoot, "host");
    if (!svc) return null;
    const file = join(installRoot, "services", "host.json");
    if (
      svc.lane !== "installed" ||
      svc.sourceRoot ||
      !samePath(svc.executablePath, state.installation!.host)
    ) {
      throw new Failed(`Installed service ownership mismatch: ${file}`);
    }
    return toRunService(svc, file);
  }
  const stateRoot = join(state.home, ".local-state");
  const name = sourceServiceName("host", checkout);
  const direct = discoverServiceSync(stateRoot, name) ?? readServiceFileSync(stateRoot, name);
  if (direct && direct.port) {
    return toRunService(direct, join(stateRoot, "services", `${name}.json`));
  }
  const servicesDir = join(stateRoot, "services");
  if (!existsSync(servicesDir)) return null;
  for (const entry of readdirSync(servicesDir)) {
    if (!entry.startsWith("host-source-") || !entry.endsWith(".json")) continue;
    const stem = entry.slice(0, -".json".length);
    const parsed = readServiceFileSync(stateRoot, stem);
    if (parsed && parsed.port && parsed.sourceRoot && samePath(parsed.sourceRoot, checkout)) {
      return toRunService(parsed, join(servicesDir, entry));
    }
  }
  return null;
}

export function serviceContextPath(svcFile: string): string {
  const dir = dirname(svcFile);
  const stem = svcFile.slice(dir.length + 1).replace(/\.json$/i, "");
  const canonical = join(dirname(dir), "state", "service", `${stem}.context`);
  return existsSync(canonical) ? canonical : join(dir, `${stem}.context`);
}

export async function rawHttp(
  state: Pick<
    RunState,
    "lane" | "home" | "installation" | "checkout" | "revitBefore" | "serviceBefore"
  >,
  who: string,
  method: string,
  reqPath: string,
  body?: unknown,
  opts?: {
    svc?: DiscoveredRunService | null;
    timeoutSec?: number;
    headers?: Record<string, string>;
  },
): Promise<HttpResponse> {
  if (!reqPath.startsWith("/")) {
    throw new Failed("Host call path must begin with /");
  }
  const svc = opts?.svc ?? discoverRunService(state);
  if (!svc) {
    return { status: null, body: "no service file for this run lane" };
  }
  refuseOwner(state, svc.pid, svc.port);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...(opts?.headers ?? {}),
  };
  if (who === "cli") {
    headers["x-pe-context"] = readFileSync(serviceContextPath(svc.file), "utf8").trim();
  } else if (who.startsWith("ctx:")) {
    headers["x-pe-context"] = who.slice(4);
  } else if (who === "service") {
    headers[SHUTDOWN_TOKEN_HEADER] = svc.token;
  }
  const payload =
    body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const timeoutMs = Math.round((opts?.timeoutSec ?? 300) * 1000);
  const response = await fetch(`http://127.0.0.1:${svc.port}${reqPath}`, {
    method,
    headers,
    body: payload,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

export function createTypedHostClient(
  state: Pick<
    RunState,
    "lane" | "home" | "installation" | "checkout" | "revitBefore" | "serviceBefore"
  >,
  who = "cli",
) {
  const svc = discoverRunService(state);
  if (!svc) {
    throw new Failed("No Host service file found for this run lane");
  }
  refuseOwner(state, svc.pid, svc.port);
  const base = `http://127.0.0.1:${svc.port}`;
  const authHeaders: Record<string, string> = {};
  if (who === "cli") {
    authHeaders["x-pe-context"] = readFileSync(serviceContextPath(svc.file), "utf8").trim();
  } else if (who.startsWith("ctx:")) {
    authHeaders["x-pe-context"] = who.slice(4);
  } else if (who === "service") {
    authHeaders[SHUTDOWN_TOKEN_HEADER] = svc.token;
  }
  return createPeClient(base, (url, init) =>
    fetch(url, {
      ...init,
      redirect: "manual",
      headers: {
        ...authHeaders,
        ...(init?.headers instanceof Headers
          ? Object.fromEntries(init.headers.entries())
          : Array.isArray(init?.headers)
            ? Object.fromEntries(init.headers)
            : (init?.headers ?? {})),
      },
    }),
  );
}

export function hostCommand(state: RunState): string[] {
  const checkout = state.checkout || CHECKOUT;
  return [
    process.execPath,
    join(checkout, "ts", "apps", "host", "scripts", "run-t3-pe.ts"),
    ...(state.t3Dir ? ["--t3-dir", state.t3Dir] : []),
    "--base-dir",
    join(dirname(state.home), "t3"),
    ...(state.t3Port ? ["--port", String(state.t3Port)] : ["--no-web"]),
  ];
}

export async function adoptHost(
  run: string,
  state: RunState,
  launcherPid: number,
  launcherAlive: () => boolean,
  patienceSec = 180,
): Promise<void> {
  const checkout = state.checkout || CHECKOUT;
  const root = runDir(run, checkout);
  const t3Port = state.t3Port;
  if (!state.host) state.host = { launcher: launcherPid };
  saveRun(run, state, checkout);
  const deadline = Date.now() + patienceSec * 1000;
  let svc: DiscoveredRunService | null = null;
  while (Date.now() < deadline && launcherAlive()) {
    svc = discoverRunService(state);
    if (svc) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!svc) {
    const why = launcherAlive()
      ? `is still booting after ${patienceSec}s; run setup ${run} again to adopt it, never start a second host`
      : "exited without a service file";
    throw new Failed(`host launcher ${launcherPid} ${why}; see ${join(root, "host.log")}`);
  }
  refuseOwner(state, svc.pid, svc.port);
  state.host = { launcher: launcherPid, pid: svc.pid, port: svc.port, service: svc.file };
  saveRun(run, state, checkout);
  if (t3Port) {
    if (svc.port !== t3Port) {
      throw new Failed("The single-server service receipt does not match the T3 listener port");
    }
    let status: number | null = null;
    while (Date.now() < deadline && launcherAlive()) {
      try {
        status = (await rawHttp(state, "anon", "GET", "/_t3/", undefined, { svc, timeoutSec: 2 }))
          .status;
      } catch {
        status = null;
      }
      if (status === 200) break;
      if (status !== null && status !== 503) {
        throw new Failed(`T3 frontend returned HTTP ${status}; see ${join(root, "host.log")}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (status !== 200) {
      const resume = launcherAlive() ? `; run setup ${run} again to resume` : "";
      throw new Failed(`T3 frontend did not become ready${resume}; see ${join(root, "host.log")}`);
    }
    state.web = `http://127.0.0.1:${t3Port}`;
    saveRun(run, state, checkout);
  }
  appendRunLog(
    run,
    `host pid ${svc.pid} port ${svc.port} (${t3Port ? "t3-pe" : "start"}), frontend ${String(state.web)}`,
    checkout,
  );
}

export async function launchHost(
  run: string,
  state: RunState,
  envOverrides?: NodeJS.ProcessEnv,
): Promise<void> {
  const checkout = state.checkout || CHECKOUT;
  const logPath = join(runDir(run, checkout), "host.log");
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "a");
  const cmd = hostCommand(state);
  const child = spawn(cmd[0]!, cmd.slice(1), {
    cwd: join(checkout, "ts", "apps", "host"),
    env: { ...buildRunEnv(state), ...(envOverrides ?? {}), PE_LANE: "dev" },
    detached: true,
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  });
  closeSync(fd);
  child.unref();
  const launcherPid = child.pid ?? 0;
  state.host = { launcher: launcherPid };
  saveRun(run, state, checkout);
  await adoptHost(run, state, launcherPid, () => child.exitCode === null && pidAlive(launcherPid));
}

export async function stopHost(
  run: string,
  state: RunState,
  svc: DiscoveredRunService,
): Promise<void> {
  const res = await rawHttp(state, "service", "POST", "/admin/shutdown", {}, { svc });
  appendRunLog(run, `host shutdown ${String(res.status)}`, state.checkout || CHECKOUT);
  const deadline = Date.now() + 30_000;
  while (pidAlive(svc.pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function restartHost(
  run: string,
  opts?: {
    web?: boolean;
    reuseBuild?: boolean;
    env?: NodeJS.ProcessEnv;
    checkout?: string;
  },
): Promise<void> {
  const checkout = opts?.checkout ?? CHECKOUT;
  const state = loadRun(run, checkout);
  if (state.lane === "installed") {
    throw new Failed("Only a dev run can restart its Host");
  }
  const needWeb = Boolean(opts?.web || state.web);
  const ownedRevit = (state.revitPids ?? []).filter((pid) => pidAlive(pid));
  const forbid =
    needWeb && ownedRevit.length > 0
      ? `Refusing a fresh web build while owned Revit PID(s) ${JSON.stringify(ownedRevit)} hold memory; build with --web before Revit launches.`
      : null;
  buildHost(needWeb, state.t3Dir ?? null, {
    reuse: Boolean(opts?.reuseBuild || ownedRevit.length > 0),
    forbidFreshWeb: forbid,
    checkout,
  });
  const old = state.host ?? {};
  const svc = discoverRunService(state);
  if (svc && svc.pid === old.pid && pidAlive(svc.pid)) {
    await stopHost(run, state, svc);
  }
  const deadline = Date.now() + 30_000;
  for (;;) {
    const left = [old.pid, old.launcher].filter(
      (p): p is number => typeof p === "number" && pidAlive(p),
    );
    if (left.length === 0) break;
    if (Date.now() > deadline) {
      throw new Failed(`The old Host did not stop: ${JSON.stringify(left)}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const stale = discoverRunService(state);
  if (stale && stale.pid === old.pid && existsSync(stale.file)) {
    unlinkSync(stale.file);
  }
  state.host = null;
  if (opts?.web && !state.t3Port) {
    state.t3Port = await freePort();
  }
  await launchHost(run, state, opts?.env);
}
