import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { RevitAgentClient, type RevitAgentClientOptions } from "@pe/revit-client/client";
import { discoverPublicSessionsDetailed } from "@pe/revit-client/session-discovery";
import {
  appendRunLog,
  buildRunEnv,
  CHECKOUT,
  loadRun,
  PRODUCT_ID,
  recordCommand,
  runDir,
  saveRun,
  sdkStateRoot,
  valueList,
  type RunState,
} from "./env.ts";
import { Failed } from "./fleet.ts";
import { refuseOwner } from "./host.ts";

const PRODUCT_ID_FAMILIES = new Set([
  "docs",
  "doc",
  "agent",
  "ops",
  "claims",
  "rehearse",
  "generation",
]);

export function createSdkClient(
  state: Pick<RunState, "lane" | "home" | "installation">,
  extra?: Partial<RevitAgentClientOptions>,
): RevitAgentClient {
  const installed = state.lane === "installed";
  const stateRoot = sdkStateRoot(state) ?? undefined;
  return new RevitAgentClient({
    cliBinary: installed ? state.installation!.sdk : "dotnet",
    cliPrefixArgs: installed ? [] : ["tool", "run", "pe-revit", "--"],
    stateRoot,
    expectedProductId: PRODUCT_ID,
    env: buildRunEnv(state),
    ...extra,
  });
}

export async function listSessionsForState(
  state: Pick<RunState, "lane" | "home">,
): Promise<Array<{ launchId: string; state: string; process?: { pid: number } | null }>> {
  const root = sdkStateRoot(state) ?? undefined;
  const discovered = await discoverPublicSessionsDetailed({ stateRoot: root, includeDead: true });
  return discovered.sessions.map((row) => ({
    launchId: row.launchId,
    state: row.state,
    process: row.process ? { pid: row.process.pid } : null,
  }));
}

export function sessionLaunchId(row: Record<string, unknown>): string {
  return String(row.launchId ?? row.id ?? "");
}

export function sessionPid(row: Record<string, unknown>): number | null {
  const proc = row.process as { pid?: unknown } | null | undefined;
  return typeof proc?.pid === "number" && proc.pid > 0 ? proc.pid : null;
}

export function sessionActive(row: Record<string, unknown>): boolean {
  const st = String(row.state ?? "").toLowerCase();
  return st !== "stopped" && st !== "failed" && sessionPid(row) !== null;
}

export function revitPids(stateRoot?: string | null, checkout = CHECKOUT): number[] {
  const argv = ["tool", "run", "pe-revit", "--", "session", "list", "--json"];
  if (stateRoot) argv.push("--state-root", stateRoot);
  const res = spawnSync("dotnet", argv, { cwd: checkout, encoding: "utf8", timeout: 15_000 });
  if (res.status !== 0 || !res.stdout) return [];
  try {
    const rows = JSON.parse(res.stdout) as unknown;
    if (!Array.isArray(rows)) return [];
    const pids = new Set<number>();
    for (const row of rows) {
      if (row && typeof row === "object") {
        const rec = row as Record<string, unknown>;
        const pid = sessionPid(rec);
        if (sessionActive(rec) && pid !== null) pids.add(pid);
      }
    }
    return [...pids].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export function activeSessionIdFor(run: string, checkout = CHECKOUT): string {
  try {
    const state = loadRun(run, checkout);
    if (state.activeSession) return state.activeSession;
    return state.sessions.at(-1) ?? `acc-${run}`;
  } catch {
    return `acc-${run}`;
  }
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

export function ownSessions(
  sessions: readonly HostSessionRow[],
  run: string,
  sessionId?: string | null,
  checkout = CHECKOUT,
): HostSessionRow[] {
  const target = (sessionId || activeSessionIdFor(run, checkout)).toLowerCase();
  return sessions.filter((row) => (row.sdkSessionId ?? "").toLowerCase() === target);
}

export function ownDocument(
  sessions: readonly HostSessionRow[],
  run: string,
  names: ReadonlySet<string>,
  key = "",
  sessionId?: string | null,
  checkout = CHECKOUT,
): [NonNullable<HostSessionRow["openDocuments"]>[number] | null, string] {
  const match = (rows: readonly HostSessionRow[]) =>
    rows.flatMap((row) =>
      (row.openDocuments ?? []).filter(
        (doc) =>
          names.has(doc.title.toLowerCase()) ||
          names.has(doc.key.toLowerCase()) ||
          names.has(basename(doc.path || "").toLowerCase()),
      ),
    );
  const target = sessionId || activeSessionIdFor(run, checkout);
  const own = ownSessions(sessions, run, sessionId, checkout);
  const byKey = own.flatMap((row) =>
    (row.openDocuments ?? []).filter((doc) => doc.key.toLowerCase() === key),
  );
  const found = byKey.length > 0 ? byKey : match(own);
  if (found.length === 1) return [found[0]!, ""];
  if (found.length > 1) {
    const list = found.map((d) => `${d.key} (${d.path || d.title})`).join(", ");
    return [null, `${found.length} open documents have that name, ask for one by its key: ${list}`];
  }
  const why =
    `this run's Revit (session ${target}) ` +
    (own.length > 0 ? "has no such document open" : "is not listed, so nothing was taken");
  return [
    null,
    why + (match(sessions).length > 0 ? "; another session has a document of that name" : ""),
  ];
}

export function homeSdkRequest(
  home: string,
  args: readonly string[],
): { kind: "sdk"; args: string[] } | { kind: "local"; value: Record<string, unknown> } {
  const hasRecent = args.some((a) => a === "--recent" || a.toLowerCase().startsWith("recent:"));
  if (!hasRecent) return { kind: "sdk", args: [...args] };
  const recentsPath = join(home, "Revit", "recents.json");
  let recents: Array<Record<string, unknown>> = existsSync(recentsPath)
    ? (JSON.parse(readFileSync(recentsPath, "utf8").replace(/^\uFEFF/, "")) as Array<
        Record<string, unknown>
      >)
    : [];
  const words = args.filter((a) => a !== "--json" && a !== "--plan" && a !== "--installed");
  const command = words[0] ?? "";
  const verb = words[1] ?? "";
  const yearVals = valueList(args, "--year").concat(valueList(args, "-y"));
  if (yearVals.length > 0) {
    const num = Number(yearVals[0]);
    const fullYear = num < 100 ? 2000 + num : num;
    recents = recents.filter((row) => row.year === fullYear);
  }
  const listing = args.includes("--recent");
  const selectors = args
    .map((a, i) => (a.toLowerCase().startsWith("recent:") ? i : -1))
    .filter((i) => i >= 0);
  if ((command === "doc" || command === "docs") && verb === "list" && listing) {
    return { kind: "local", value: { source: "isolated-home", result: { state: "ok", recents } } };
  }
  if (
    !listing &&
    selectors.length > 0 &&
    (command === "open" || ((command === "doc" || command === "docs") && verb === "open"))
  ) {
    if (args.includes("--reload")) return { kind: "sdk", args: [...args] };
    if (selectors.length > 1) throw new Failed("Expected one recent selector.");
    const idx = selectors[0]!;
    const title = args[idx]!.slice("recent:".length).toLowerCase();
    const matches = recents.filter(
      (row) =>
        title &&
        String(row.title ?? "")
          .toLowerCase()
          .includes(title),
    );
    const exact = matches.filter((row) => String(row.title ?? "").toLowerCase() === title);
    const chosen = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : undefined;
    if (!chosen) {
      throw new Failed(
        matches.length > 0
          ? "Recent title is ambiguous. Use an exact path."
          : "No recent document matches that title.",
      );
    }
    const targetPath = String(chosen.path ?? "");
    const valid =
      (chosen.isCloud && targetPath.toLowerCase().startsWith("cld://")) ||
      (!chosen.isCloud && isAbsolute(targetPath));
    if (!valid) throw new Failed("The recent document has no usable path or cloud identity.");
    return { kind: "sdk", args: args.map((a, i) => (i === idx ? targetPath : a)) };
  }
  throw new Failed("Use docs list --recent or docs open recent:<title> in an isolated home.");
}

function sdkVerb(args: readonly string[]): [string, string] {
  const words = args.filter(
    (a) => a !== "--json" && a !== "--plan" && a !== "--help" && a !== "-h",
  );
  const family = words[0] ?? "";
  const action = words[1] ?? "";
  const gated = new Set(["session", "docs", "doc", "ops", "claims", "rehearse", "update", "seat"]);
  if (family.startsWith("-") || (gated.has(family) && action.startsWith("-"))) {
    throw new Failed(
      "Put the SDK verb and subcommand before their options so acceptance can classify custody.",
    );
  }
  return [family, action];
}

function sdkArgv(
  command: readonly string[],
  args: readonly string[],
  stateRoot: string | null,
): string[] {
  const extra: string[] = [];
  if (!args.includes("-h") && !args.includes("--help")) {
    const family = args.find((a) => !a.startsWith("-")) ?? "";
    if (PRODUCT_ID_FAMILIES.has(family) && !args.includes("--product-id")) {
      extra.push("--product-id", PRODUCT_ID);
    }
    if (stateRoot && !args.includes("--state-root")) extra.push("--state-root", stateRoot);
    if (!args.includes("--json")) extra.push("--json");
  }
  return [...command, ...args, ...extra];
}

export function recordRevit(run: string, state: RunState, payload: unknown): void {
  const checkout = state.checkout || CHECKOUT;
  const rows: Record<string, unknown>[] = [];
  let restartedLaunch: string | null = null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (item && typeof item === "object") rows.push(item as Record<string, unknown>);
    }
  } else if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (rec.session && typeof rec.session === "object") {
      rows.push(rec.session as Record<string, unknown>);
    }
    const restarted = rec.restartedSession as Record<string, unknown> | undefined;
    if (restarted?.session && typeof restarted.session === "object") {
      const restartedRow = restarted.session as Record<string, unknown>;
      rows.push(restartedRow);
      restartedLaunch = sessionLaunchId(restartedRow) || null;
    }
    if ("launchId" in rec && "process" in rec) rows.push(rec);
  }
  if (restartedLaunch) {
    const sessions = [...state.sessions];
    if (!sessions.some((s) => s.toLowerCase() === restartedLaunch!.toLowerCase())) {
      sessions.push(restartedLaunch);
      state.sessions = sessions;
    }
    state.activeSession = restartedLaunch;
    saveRun(run, state, checkout);
  }
  const owned = new Set(state.sessions.map((s) => s.toLowerCase()));
  const prior = new Set(state.revitBefore);
  const current = loadRun(run, checkout);
  const existing = new Set(current.revitPids ?? []);
  let changed = false;
  for (const row of rows) {
    const pid = sessionPid(row);
    if (
      pid &&
      owned.has(sessionLaunchId(row).toLowerCase()) &&
      !prior.has(pid) &&
      !existing.has(pid)
    ) {
      existing.add(pid);
      changed = true;
    }
  }
  if (changed) {
    current.revitPids = [...existing].sort((a, b) => a - b);
    saveRun(run, current, checkout);
  }
}

function guardSdk(run: string, name: string, state: RunState, args: readonly string[]): void {
  const [family, action] = sdkVerb(args);
  if (family === "update" && action === "apply" && !args.includes("--plan")) {
    if (state.revitBefore.length > 0) {
      throw new Failed(
        "Refusing SDK update apply while this run protects pre-existing owner processes",
      );
    }
  }
  if (args.includes("-h") || args.includes("--help")) return;
  if (
    (family === "session" && (action === "list" || action === "logs")) ||
    (family === "ops" && action === "list") ||
    (family === "claims" && action === "list") ||
    (family === "test" && !args.includes("--attach")) ||
    (args.includes("--plan") && family === "session" && action === "start")
  ) {
    return;
  }
  const guarded = new Set(["session", "docs", "doc", "ops", "claims", "rehearse", "test", "seat"]);
  if (!guarded.has(family)) return;
  const pids = valueList(args, "--pid");
  for (const pid of pids) {
    if (/^\d+$/.test(pid)) refuseOwner(state, Number(pid));
  }
  if (state.revitBefore.length === 0) return;
  if (family === "ops" && (action === "cancel" || action === "wait")) {
    throw new Failed(`Refusing SDK ops ${action}: its request ID may target the owner's Revit`);
  }
  if (pids.length > 0 && /^\d+$/.test(pids.at(-1)!)) return;
  const launches = valueList(args, "--launch")
    .concat(valueList(args, "--session"))
    .concat(valueList(args, "--launch-id"));
  if (launches.length === 0 || (family === "ops" && action === "get")) {
    throw new Failed(
      `Refusing SDK ${family} ${action}: select a target away from the owner's Revit`,
    );
  }
  const targetLaunch = launches.at(-1)!.toLowerCase();
  const [code, observed] = sdkCall(run, `${name}-guard`, ["session", "list"]);
  if (code !== 0 || !Array.isArray(observed)) {
    throw new Failed(
      `Refusing SDK ${family} ${action}: cannot verify session ${targetLaunch} against the owner snapshot`,
    );
  }
  for (const row of observed) {
    if (row && typeof row === "object") {
      const rec = row as Record<string, unknown>;
      if (sessionLaunchId(rec).toLowerCase() === targetLaunch) refuseOwner(state, sessionPid(rec));
    }
  }
}

export function sdkCall(
  run: string,
  name: string,
  args: readonly string[],
  checkout = CHECKOUT,
): [number, unknown] {
  const state = loadRun(run, checkout);
  const out = join(runDir(run, checkout), "ev");
  mkdirSync(out, { recursive: true });
  const installed = state.lane === "installed";
  const command = installed
    ? [state.installation!.sdk]
    : ["dotnet", "tool", "run", "pe-revit", "--"];
  const stateRoot = sdkStateRoot(state);
  const cwd = installed ? state.installation!.root : state.checkout || checkout;
  const start = new Date().toISOString();
  let effectiveArgs = [...args];
  if (!installed) {
    const req = homeSdkRequest(state.home, effectiveArgs);
    if (req.kind === "local") {
      const output = join(out, `${name}.json`);
      writeFileSync(output, JSON.stringify(req.value), "utf8");
      recordCommand(
        run,
        {
          argv: sdkArgv(command, effectiveArgs, stateRoot),
          cwd,
          start,
          end: new Date().toISOString(),
          exitCode: 0,
          output,
          source: "isolated-home",
        },
        checkout,
      );
      return [0, req.value];
    }
    effectiveArgs = req.args;
  }
  const argv = sdkArgv(command, effectiveArgs, stateRoot);
  guardSdk(run, name, state, effectiveArgs);
  const res = spawnSync(argv[0]!, argv.slice(1), {
    cwd,
    env: buildRunEnv(state),
    encoding: "buffer",
  });
  const exitCode = res.status ?? 1;
  const stdoutPath = join(out, `${name}.json`);
  writeFileSync(stdoutPath, res.stdout ?? Buffer.alloc(0));
  writeFileSync(join(out, `${name}.stderr`), res.stderr ?? Buffer.alloc(0));
  recordCommand(
    run,
    { argv, cwd, start, end: new Date().toISOString(), exitCode, output: stdoutPath },
    checkout,
  );
  try {
    const payload = JSON.parse((res.stdout ?? Buffer.alloc(0)).toString("utf8"));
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
