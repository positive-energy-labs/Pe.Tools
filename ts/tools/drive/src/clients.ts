import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import {
  RevitAgentClient,
  type RevitAgentClientOptions,
} from "@positive-energy/revit-client/client";
import {
  discoverServiceSync,
  readServiceFileSync,
  SHUTDOWN_TOKEN_HEADER,
  sourceServiceName,
  type ServiceFile,
} from "@positive-energy/revit-client/pe-service";
import {
  discoverSessions,
  isProcessIncarnationAlive,
} from "@positive-energy/revit-client/session-discovery";
import {
  appendRunLog,
  buildRunEnv,
  CHECKOUT,
  freePort,
  loadRun,
  pidAlive,
  PRODUCT_ID,
  recordCommand,
  runDir,
  samePath,
  saveRun,
  sdkStateRoot,
  sleep,
  type RunState,
} from "./env.ts";
import { Failed } from "./fleet.ts";
import { buildHost } from "./prepare.ts";

export interface DiscoveredRunService {
  pid: number;
  port: number;
  token: string;
  file: string;
  instanceId?: string;
}

export interface HttpResponse {
  status: number | null;
  body: unknown;
}

export interface HostSessionRow {
  sdkSessionId?: string | null;
  openDocuments?: Array<{
    title: string;
    key: string;
    path?: string | null;
    fence?: unknown;
    openId?: string;
  }> | null;
}

export function refuseOwner(
  state: Pick<RunState, "revitBefore" | "serviceBefore">,
  pid?: number | null,
  port?: number | null,
): void {
  if (pid != null && (state.revitBefore.includes(pid) || state.serviceBefore?.pid === pid))
    throw new Failed(`Refusing to target owner process ${pid}`);
  if (port != null && state.serviceBefore?.port === port)
    throw new Failed(`Refusing to target owner port ${port}`);
}

const toSvc = (svc: ServiceFile, file: string): DiscoveredRunService => ({
  pid: svc.pid,
  port: svc.port,
  token: svc.token(),
  file,
  instanceId: svc.instanceId,
});

export function discoverRunService(
  state: Pick<RunState, "lane" | "home" | "installation" | "checkout">,
): DiscoveredRunService | null {
  const checkout = state.checkout || CHECKOUT;
  if (state.lane === "installed") {
    const root = state.installation?.root;
    if (!root) return null;
    const svc = discoverServiceSync(root, "host") ?? readServiceFileSync(root, "host");
    if (!svc) return null;
    const file = join(root, "services", "host.json");
    if (
      svc.lane !== "installed" ||
      svc.sourceRoot ||
      !samePath(svc.executablePath, state.installation!.host)
    )
      throw new Failed(`Installed service ownership mismatch: ${file}`);
    return toSvc(svc, file);
  }
  const stateRoot = join(state.home, ".local-state");
  const name = sourceServiceName("host", checkout);
  const direct = discoverServiceSync(stateRoot, name) ?? readServiceFileSync(stateRoot, name);
  if (direct?.port) return toSvc(direct, join(stateRoot, "services", `${name}.json`));
  const dir = join(stateRoot, "services");
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir)) {
    if (!entry.startsWith("host-source-") || !entry.endsWith(".json")) continue;
    const parsed = readServiceFileSync(stateRoot, entry.slice(0, -5));
    if (parsed?.port && parsed.sourceRoot && samePath(parsed.sourceRoot, checkout))
      return toSvc(parsed, join(dir, entry));
  }
  return null;
}

function authHeadersFor(svc: DiscoveredRunService, who: string): Record<string, string> {
  if (who === "cli") {
    const dir = dirname(svc.file);
    const stem = svc.file.slice(dir.length + 1).replace(/\.json$/i, "");
    const canonical = join(dirname(dir), "state", "service", `${stem}.context`);
    return {
      "x-pe-context": readFileSync(
        existsSync(canonical) ? canonical : join(dir, `${stem}.context`),
        "utf8",
      ).trim(),
    };
  }
  if (who.startsWith("ctx:")) return { "x-pe-context": who.slice(4) };
  if (who === "service") return { [SHUTDOWN_TOKEN_HEADER]: svc.token };
  return {};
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
  if (!reqPath.startsWith("/")) throw new Failed("Host call path must begin with /");
  const svc = opts?.svc ?? discoverRunService(state);
  if (!svc) return { status: null, body: "no service file for this run lane" };
  refuseOwner(state, svc.pid, svc.port);
  const res = await fetch(`http://127.0.0.1:${svc.port}${reqPath}`, {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...authHeadersFor(svc, who),
      ...(opts?.headers ?? {}),
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(Math.round((opts?.timeoutSec ?? 300) * 1000)),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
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
  if (!svc) throw new Failed("No Host service file found for this run lane");
  refuseOwner(state, svc.pid, svc.port);
  const auth = authHeadersFor(svc, who);
  return createPeClient(`http://127.0.0.1:${svc.port}`, (url, init) => {
    const extra =
      init?.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : Array.isArray(init?.headers)
          ? Object.fromEntries(init.headers)
          : (init?.headers ?? {});
    return fetch(url, { ...init, redirect: "manual", headers: { ...auth, ...extra } });
  });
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
  if (!state.host) state.host = { launcher: launcherPid };
  saveRun(run, state, checkout);
  const deadline = Date.now() + patienceSec * 1000;
  let svc: DiscoveredRunService | null = null;
  while (Date.now() < deadline && launcherAlive() && !(svc = discoverRunService(state)))
    await sleep(1000);
  if (!svc)
    throw new Failed(
      `host launcher ${launcherPid} ${launcherAlive() ? `still booting after ${patienceSec}s` : "exited without service file"}; see ${join(root, "host.log")}`,
    );
  refuseOwner(state, svc.pid, svc.port);
  state.host = { launcher: launcherPid, pid: svc.pid, port: svc.port, service: svc.file };
  saveRun(run, state, checkout);
  if (state.t3Port) {
    if (svc.port !== state.t3Port)
      throw new Failed("Single-server service receipt does not match T3 listener port");
    let status: number | null = null;
    while (Date.now() < deadline && launcherAlive()) {
      status = await rawHttp(state, "anon", "GET", "/_t3/", undefined, { svc, timeoutSec: 2 }).then(
        (r) => r.status,
        () => null,
      );
      if (status === 200) break;
      if (status !== null && status !== 503)
        throw new Failed(`T3 frontend returned HTTP ${status}; see ${join(root, "host.log")}`);
      await sleep(1000);
    }
    if (status !== 200)
      throw new Failed(`T3 frontend did not become ready; see ${join(root, "host.log")}`);
    state.web = `http://127.0.0.1:${state.t3Port}`;
    saveRun(run, state, checkout);
  }
  appendRunLog(
    run,
    `host pid ${svc.pid} port ${svc.port} (${state.t3Port ? "t3-pe" : "start"}), frontend ${String(state.web)}`,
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
  const args = [
    join(checkout, "ts", "apps", "host", "scripts", "run-t3-pe.ts"),
    ...(state.t3Dir ? ["--t3-dir", state.t3Dir] : []),
    "--base-dir",
    join(dirname(state.home), "t3"),
    ...(state.t3Port ? ["--port", String(state.t3Port)] : ["--no-web"]),
  ];
  const child = spawn(process.execPath, args, {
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
  while (pidAlive(svc.pid) && Date.now() < deadline) await sleep(1000);
}

export async function restartHost(
  run: string,
  opts?: { web?: boolean; reuseBuild?: boolean; env?: NodeJS.ProcessEnv; checkout?: string },
): Promise<void> {
  const checkout = opts?.checkout ?? CHECKOUT;
  const state = loadRun(run, checkout);
  if (state.lane === "installed") throw new Failed("Only a dev run can restart its Host");
  const needWeb = Boolean(opts?.web || state.web);
  const ownedRevit = (state.revitPids ?? []).filter((pid) => pidAlive(pid));
  buildHost(needWeb, state.t3Dir ?? null, {
    reuse: Boolean(opts?.reuseBuild || ownedRevit.length > 0),
    forbidFreshWeb:
      needWeb && ownedRevit.length > 0
        ? `Refusing fresh web build while owned Revit PID(s) ${JSON.stringify(ownedRevit)} hold memory.`
        : null,
    checkout,
  });
  const old = state.host ?? {};
  const svc = discoverRunService(state);
  if (svc && svc.pid === old.pid && pidAlive(svc.pid)) await stopHost(run, state, svc);
  const deadline = Date.now() + 30_000;
  while ([old.pid, old.launcher].some((p) => typeof p === "number" && pidAlive(p))) {
    if (Date.now() > deadline)
      throw new Failed(`Old Host did not stop: ${JSON.stringify([old.pid, old.launcher])}`);
    await sleep(1000);
  }
  const stale = discoverRunService(state);
  if (stale && stale.pid === old.pid && existsSync(stale.file)) unlinkSync(stale.file);
  state.host = null;
  if (opts?.web && !state.t3Port) state.t3Port = await freePort();
  await launchHost(run, state, opts?.env);
}

export function createSdkClient(
  state: Pick<RunState, "lane" | "home" | "installation">,
  extra?: Partial<RevitAgentClientOptions>,
): RevitAgentClient {
  const installed = state.lane === "installed";
  return new RevitAgentClient({
    cliBinary: installed ? state.installation!.sdk : "dotnet",
    cliPrefixArgs: installed ? [] : ["tool", "run", "pe-revit", "--"],
    stateRoot: sdkStateRoot(state) ?? undefined,
    expectedProductId: PRODUCT_ID,
    env: buildRunEnv(state),
    ...extra,
  });
}

export async function revitPids(stateRoot?: string | null): Promise<number[]> {
  const sessions = await discoverSessions({
    stateRoot: stateRoot ?? undefined,
    includeDead: false,
    isProcessAlive: isProcessIncarnationAlive,
  });
  return [
    ...new Set(
      sessions
        .filter((s) => !["stopped", "failed"].includes(s.state.toLowerCase()) && s.process?.pid)
        .map((s) => s.process!.pid),
    ),
  ].sort((a, b) => a - b);
}

export function activeSessionIdFor(run: string, checkout = CHECKOUT): string {
  try {
    const s = loadRun(run, checkout);
    return s.activeSession || s.sessions.at(-1) || `acc-${run}`;
  } catch {
    return `acc-${run}`;
  }
}

export const ownSessions = (
  sessions: readonly HostSessionRow[],
  run: string,
  sessionId?: string | null,
  checkout = CHECKOUT,
): HostSessionRow[] =>
  sessions.filter(
    (row) =>
      (row.sdkSessionId ?? "").toLowerCase() ===
      (sessionId || activeSessionIdFor(run, checkout)).toLowerCase(),
  );

export function ownDocument(
  sessions: readonly HostSessionRow[],
  run: string,
  names: ReadonlySet<string>,
  key = "",
  sessionId?: string | null,
  checkout = CHECKOUT,
): [NonNullable<HostSessionRow["openDocuments"]>[number] | null, string] {
  const match = (rows: readonly HostSessionRow[]) =>
    rows.flatMap((r) =>
      (r.openDocuments ?? []).filter(
        (d) =>
          names.has(d.title.toLowerCase()) ||
          names.has(d.key.toLowerCase()) ||
          names.has(basename(d.path || "").toLowerCase()),
      ),
    );
  const own = ownSessions(sessions, run, sessionId, checkout);
  const byKey = own.flatMap((r) =>
    (r.openDocuments ?? []).filter((d) => d.key.toLowerCase() === key),
  );
  const found = byKey.length > 0 ? byKey : match(own);
  if (found.length === 1) return [found[0]!, ""];
  if (found.length > 1)
    return [
      null,
      `${found.length} open documents match; ask by key: ${found.map((d) => d.key).join(", ")}`,
    ];
  return [
    null,
    `session ${sessionId || activeSessionIdFor(run, checkout)} ${own.length > 0 ? "has no such document open" : "is not listed"}${match(sessions).length > 0 ? "; another session has it" : ""}`,
  ];
}

export function recordRevit(run: string, state: RunState, payload: unknown): void {
  const checkout = state.checkout || CHECKOUT;
  type Row = { launchId?: string; id?: string; process?: { pid?: number } | null };
  const rows: Row[] = [];
  let restartedLaunch: string | null = null;
  if (Array.isArray(payload)) {
    for (const item of payload) if (item && typeof item === "object") rows.push(item as Row);
  } else if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (rec.session && typeof rec.session === "object") rows.push(rec.session as Row);
    const restarted = (rec.restartedSession as { session?: Row } | undefined)?.session;
    if (restarted) {
      rows.push(restarted);
      restartedLaunch = restarted.launchId ?? restarted.id ?? null;
    }
    if ("launchId" in rec && "process" in rec) rows.push(rec as Row);
  }
  if (restartedLaunch) {
    if (!state.sessions.some((s) => s.toLowerCase() === restartedLaunch!.toLowerCase()))
      state.sessions = [...state.sessions, restartedLaunch];
    state.activeSession = restartedLaunch;
    saveRun(run, state, checkout);
  }
  const owned = new Set(state.sessions.map((s) => s.toLowerCase()));
  const prior = new Set(state.revitBefore);
  const cur = loadRun(run, checkout);
  const existing = new Set(cur.revitPids ?? []);
  const prevSize = existing.size;
  for (const r of rows) {
    const pid = r.process?.pid;
    if (
      typeof pid === "number" &&
      pid > 0 &&
      owned.has((r.launchId ?? r.id ?? "").toLowerCase()) &&
      !prior.has(pid)
    )
      existing.add(pid);
  }
  if (existing.size !== prevSize) {
    cur.revitPids = [...existing].sort((a, b) => a - b);
    saveRun(run, cur, checkout);
  }
}

export async function sdkCall(
  run: string,
  name: string,
  args: readonly string[],
  checkout = CHECKOUT,
): Promise<[number, unknown]> {
  const state = loadRun(run, checkout);
  const out = join(runDir(run, checkout), "ev");
  mkdirSync(out, { recursive: true });
  const installed = state.lane === "installed";
  const stateRoot = sdkStateRoot(state);
  const argv = [
    ...(installed ? [state.installation!.sdk] : ["dotnet", "tool", "run", "pe-revit", "--"]),
    ...args,
    ...(stateRoot && !args.includes("--state-root") ? ["--state-root", stateRoot] : []),
    ...(!args.includes("--json") && !args.includes("-h") && !args.includes("--help")
      ? ["--json"]
      : []),
  ];
  const cwd = installed ? state.installation!.root : state.checkout || checkout;
  const start = new Date().toISOString();
  const { exitCode, stdout, stderr } = await new Promise<{
    exitCode: number;
    stdout: Buffer;
    stderr: Buffer;
  }>((resolveSpawn) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: buildRunEnv(state),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (err) => {
      errChunks.push(Buffer.from(String(err), "utf8"));
      resolveSpawn({
        exitCode: 1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
      });
    });
    child.on("close", (code) => {
      resolveSpawn({
        exitCode: code ?? 1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
      });
    });
  });
  const stdoutPath = join(out, `${name}.json`);
  writeFileSync(stdoutPath, stdout);
  writeFileSync(join(out, `${name}.stderr`), stderr);
  recordCommand(
    run,
    { argv, cwd, start, end: new Date().toISOString(), exitCode, output: stdoutPath },
    checkout,
  );
  try {
    const payload = JSON.parse(stdout.toString("utf8"));
    appendRunLog(run, `sdk ${name}: exit ${exitCode}`, checkout);
    recordRevit(run, state, payload);
    return [exitCode, payload];
  } catch {
    appendRunLog(
      run,
      `sdk ${name}: exit ${exitCode}, non-JSON output (see ev/${name}.stderr)`,
      checkout,
    );
    return [exitCode, {}];
  }
}
