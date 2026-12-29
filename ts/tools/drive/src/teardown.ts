import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendRunLog,
  CHECKOUT,
  checkoutResidue,
  cleanHome,
  listProcesses,
  loadRun,
  localInstallRoot,
  ownerDiff,
  ownerFiles,
  pidAlive,
  runDir,
  sdkStateRoot,
  sha256File,
  type RunState,
} from "./env.ts";
import { Failed } from "./fleet.ts";
import { discoverRunService, stopHost } from "./host.ts";
import { revitPids, sdkCall, sessionActive, sessionLaunchId } from "./sdk-cli.ts";

export function census(run: string, label = "census", checkout = CHECKOUT): void {
  const state = loadRun(run, checkout);
  for (const session of state.sessions) {
    sdkCall(
      run,
      `${label}-status-${session}`,
      ["session", "status", "--launch", session],
      checkout,
    );
    sdkCall(run, `${label}-docs-${session}`, ["docs", "list", "--launch", session], checkout);
  }
  const before = JSON.parse(readFileSync(state.ownerBefore, "utf8")) as Record<
    string,
    [number, number]
  >;
  const diff = ownerDiff(before, ownerFiles(state.ownerRoots));
  writeFileSync(
    join(runDir(run, checkout), "ev", `${label}-owner-diff.json`),
    JSON.stringify(diff, null, 2),
    "utf8",
  );
  const svc = discoverRunService(state);
  if (state.lane === "installed") {
    const beforeSvc = state.unrelatedServicesBefore ?? {};
    const afterSvc = ownerFiles([join(localInstallRoot(), "services")]);
    const ownService = join(localInstallRoot(), "services", "host");
    const foreign: Record<string, { before?: [number, number]; after?: [number, number] }> = {};
    for (const p of new Set([...Object.keys(beforeSvc), ...Object.keys(afterSvc)])) {
      if (p === ownService || p.startsWith(`${ownService}.`)) continue;
      if (JSON.stringify(beforeSvc[p]) !== JSON.stringify(afterSvc[p])) {
        foreign[p] = { before: beforeSvc[p], after: afterSvc[p] };
      }
    }
    const liveRevit = new Set(revitPids(undefined, checkout));
    const observation = {
      missingPriorRevit: state.revitBefore.filter((p) => !liveRevit.has(p)).sort((a, b) => a - b),
      unrelatedServiceChanges: foreign,
      productHomeIsolated: false,
    };
    writeFileSync(
      join(runDir(run, checkout), "ev", `${label}-custody.json`),
      JSON.stringify(observation, null, 2),
      "utf8",
    );
  }
  appendRunLog(
    run,
    `${label}: owner +${diff.added.length} -${diff.removed.length} ~${diff.changed.length}; host ${svc ? `pid ${svc.pid}` : "absent"}; Revit ${JSON.stringify(revitPids(sdkStateRoot(state), checkout))}`,
    checkout,
  );
}

function browserTargets(state: RunState): { pids: Set<number>; ports: Set<number> } {
  const pids = new Set<number>();
  const ports = new Set<number>();
  if (state.browser?.pid) pids.add(state.browser.pid);
  if (state.browser?.port) ports.add(state.browser.port);
  if (state.lane !== "installed") {
    const folder = join(state.home, ".local-state", "state", "browser");
    if (existsSync(folder)) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = join(folder, entry.name, "session.json");
        if (!existsSync(file)) continue;
        try {
          const receipt = JSON.parse(readFileSync(file, "utf8")) as {
            custody?: string;
            pid?: number;
            port?: number;
            endpoint?: string;
          };
          if (receipt.custody === "owned") {
            if (receipt.pid) pids.add(receipt.pid);
            if (receipt.port) ports.add(receipt.port);
            if (receipt.endpoint) {
              const parsed = new URL(receipt.endpoint);
              if (parsed.port) ports.add(Number(parsed.port));
            }
          }
        } catch {
          continue;
        }
      }
    }
  }
  return { pids, ports };
}

export async function teardown(run: string, checkout = CHECKOUT): Promise<Record<string, unknown>> {
  const terminal = join(runDir(run, checkout), "ev", "teardown.json");
  if (existsSync(terminal)) {
    const text = readFileSync(terminal, "utf8");
    process.stdout.write(`${text}\n`);
    return JSON.parse(text) as Record<string, unknown>;
  }
  return await teardownOwned(run, checkout);
}

export async function teardownOwned(
  run: string,
  checkout = CHECKOUT,
): Promise<Record<string, unknown>> {
  const state = loadRun(run, checkout);
  const sessionsStopped: string[] = [];
  const browserPids = new Set<number>();
  let custodyClear = state.sessions.length === 0;
  try {
    if (state.sessions.length > 0) {
      const [listCode, rows] = sdkCall(run, "before-stop-census", ["session", "list"], checkout);
      if (listCode !== 0 || !Array.isArray(rows)) {
        throw new Failed(
          "Could not verify acceptance sessions via pe-revit session list. The home is preserved.",
        );
      }
      const ownedIds = new Set(state.sessions.map((s) => s.toLowerCase()));
      const targets = rows
        .filter(
          (row): row is Record<string, unknown> =>
            Boolean(row && typeof row === "object") &&
            ownedIds.has(sessionLaunchId(row as Record<string, unknown>).toLowerCase()) &&
            sessionActive(row as Record<string, unknown>),
        )
        .map((row) => sessionLaunchId(row));
      for (const session of targets) {
        const unsaved = state.lane === "installed" ? ["keep"] : ["discard", "--force"];
        const [stopCode, stopped] = sdkCall(
          run,
          `teardown-stop-${session}`,
          ["session", "stop", "--launch", session, "--unsaved", ...unsaved],
          checkout,
        );
        const confirmed =
          Boolean(stopped && typeof stopped === "object") &&
          (stopped as { processStop?: { confirmedDead?: boolean } }).processStop?.confirmedDead ===
            true;
        if (stopCode === 0 && confirmed) {
          sessionsStopped.push(session);
        } else if (state.lane === "installed") {
          census(run, "teardown-refused", checkout);
          throw new Failed("Owned installed session did not stop; host preserved; inspect receipt");
        }
      }
      const [afterCode, afterRows] = sdkCall(run, "stop-census", ["session", "list"], checkout);
      const stillAlive =
        afterCode === 0 && Array.isArray(afterRows)
          ? afterRows.filter(
              (row) =>
                row &&
                typeof row === "object" &&
                ownedIds.has(sessionLaunchId(row as Record<string, unknown>).toLowerCase()) &&
                sessionActive(row as Record<string, unknown>),
            )
          : [];
      if (afterCode !== 0 || stillAlive.length > 0) {
        throw new Failed(
          "The SDK could not confirm all acceptance Revit sessions stopped. The home is preserved.",
        );
      }
      custodyClear = true;
    }
    const bt = browserTargets(state);
    for (const p of bt.pids) browserPids.add(p);
    const svc = discoverRunService(state);
    if (
      svc &&
      state.host &&
      state.host.owned !== false &&
      svc.pid === state.host.pid &&
      (!state.host.instanceId || svc.instanceId === state.host.instanceId) &&
      pidAlive(svc.pid)
    ) {
      await stopHost(run, state, svc);
    }
    census(run, "teardown", checkout);
  } finally {
    if (custodyClear) {
      const post = browserTargets(state);
      for (const p of post.pids) browserPids.add(p);
      const tracked = new Set<number>(browserPids);
      if (state.host?.launcher) tracked.add(state.host.launcher);
      if (state.host?.pid) tracked.add(state.host.pid);
      const runCheckout = state.checkout || checkout;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const active = listProcesses();
        const live = new Set(active.map((p) => p.ProcessId));
        for (const pid of tracked) {
          if (pidAlive(pid)) live.add(pid);
        }
        const hasTracked = [...tracked].some((pid) => live.has(pid));
        const hasResidue = checkoutResidue(active, runCheckout).length > 0;
        if (!hasTracked && !hasResidue) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      try {
        await cleanHome(state);
      } finally {
        const current = loadRun(run, checkout);
        const allPids = new Set<number>([...(current.revitPids ?? []), ...browserPids]);
        if (current.host?.launcher) allPids.add(current.host.launcher);
        if (current.host?.pid) allPids.add(current.host.pid);
        const active = listProcesses();
        const live = new Set(active.map((p) => p.ProcessId));
        for (const pid of allPids) {
          if (pidAlive(pid)) live.add(pid);
        }
        const residueRows = checkoutResidue(active, runCheckout);
        for (const row of residueRows) {
          appendRunLog(
            run,
            `teardown residue pid=${row.ProcessId} name=${row.Name} cmd=${row.CommandLine}`,
            checkout,
          );
        }
        const receipt = {
          run,
          lane: current.lane,
          commit: current.commit,
          sessionsStopped,
          hostPid: current.host?.pid ?? null,
          hostAlive: current.host?.pid ? live.has(current.host.pid) : false,
          residue: residueRows.map((r) => r.ProcessId),
          livePids: [...allPids].filter((p) => live.has(p)).sort((a, b) => a - b),
          privateHomeExists: current.lane !== "installed" && existsSync(current.home),
          sourceModelsUnchanged: current.modelCopies.every(
            (m) => existsSync(m.source) && sha256File(m.source) === m.sourceSha256,
          ),
        };
        const evDir = join(runDir(run, checkout), "ev");
        mkdirSync(evDir, { recursive: true });
        writeFileSync(join(evDir, "teardown.json"), JSON.stringify(receipt, null, 2), "utf8");
        process.stdout.write(`${JSON.stringify(receipt)}\n`);
      }
    }
  }
  return JSON.parse(
    readFileSync(join(runDir(run, checkout), "ev", "teardown.json"), "utf8"),
  ) as Record<string, unknown>;
}
