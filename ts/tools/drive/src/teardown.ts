import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  discoverSessions,
  isProcessIncarnationAlive,
} from "@positive-energy/revit-client/session-discovery";
import { createSdkClient, discoverRunService, revitPids, stopHost } from "./clients.ts";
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
  sleep,
  type RunState,
} from "./env.ts";
import { Failed } from "./fleet.ts";

export async function census(run: string, label = "census", checkout = CHECKOUT): Promise<void> {
  const state = loadRun(run, checkout);
  const evDir = join(runDir(run, checkout), "ev");
  mkdirSync(evDir, { recursive: true });
  const root = sdkStateRoot(state) ?? undefined;
  const discovered = await discoverSessions({
    stateRoot: root,
    includeDead: true,
    isProcessAlive: isProcessIncarnationAlive,
  });
  for (const session of state.sessions) {
    const match =
      discovered.find((s) => s.launchId.toLowerCase() === session.toLowerCase()) ?? null;
    writeFileSync(
      join(evDir, `${label}-status-${session}.json`),
      JSON.stringify(match, null, 2),
      "utf8",
    );
  }
  const before = JSON.parse(readFileSync(state.ownerBefore, "utf8")) as Record<
    string,
    [number, number]
  >;
  const diff = ownerDiff(before, ownerFiles(state.ownerRoots));
  writeFileSync(join(evDir, `${label}-owner-diff.json`), JSON.stringify(diff, null, 2), "utf8");
  const svc = discoverRunService(state);
  if (state.lane === "installed") {
    const beforeSvc = state.unrelatedServicesBefore ?? {};
    const afterSvc = ownerFiles([join(localInstallRoot(), "services")]);
    const ownService = join(localInstallRoot(), "services", "host");
    const foreign = Object.fromEntries(
      [...new Set([...Object.keys(beforeSvc), ...Object.keys(afterSvc)])]
        .filter(
          (p) =>
            p !== ownService &&
            !p.startsWith(`${ownService}.`) &&
            JSON.stringify(beforeSvc[p]) !== JSON.stringify(afterSvc[p]),
        )
        .map((p) => [p, { before: beforeSvc[p], after: afterSvc[p] }]),
    );
    const liveRevit = new Set(await revitPids());
    writeFileSync(
      join(evDir, `${label}-custody.json`),
      JSON.stringify(
        {
          missingPriorRevit: state.revitBefore
            .filter((p) => !liveRevit.has(p))
            .sort((a, b) => a - b),
          unrelatedServiceChanges: foreign,
          productHomeIsolated: false,
        },
        null,
        2,
      ),
      "utf8",
    );
  }
  appendRunLog(
    run,
    `${label}: owner +${diff.added.length} -${diff.removed.length} ~${diff.changed.length}; host ${svc ? `pid ${svc.pid}` : "absent"}; Revit ${JSON.stringify(await revitPids(root))}`,
    checkout,
  );
}

function browserPidsFor(state: RunState): Set<number> {
  const pids = new Set<number>(state.browser?.pid ? [state.browser.pid] : []);
  if (state.lane === "installed") return pids;
  const folder = join(state.home, ".local-state", "state", "browser");
  if (!existsSync(folder)) return pids;
  for (const e of readdirSync(folder, { withFileTypes: true })) {
    const file = join(folder, e.name, "session.json");
    if (!e.isDirectory() || !existsSync(file)) continue;
    try {
      const r = JSON.parse(readFileSync(file, "utf8")) as { custody?: string; pid?: number };
      if (r.custody === "owned" && r.pid) pids.add(r.pid);
    } catch {
      continue;
    }
  }
  return pids;
}

export async function teardown(run: string, checkout = CHECKOUT): Promise<Record<string, unknown>> {
  const terminal = join(runDir(run, checkout), "ev", "teardown.json");
  if (existsSync(terminal)) {
    const text = readFileSync(terminal, "utf8");
    process.stdout.write(`${text}\n`);
    return JSON.parse(text) as Record<string, unknown>;
  }
  const state = loadRun(run, checkout);
  const sessionsStopped: string[] = [];
  const browserPids = new Set<number>();
  let custodyClear = state.sessions.length === 0;
  const evDir = join(runDir(run, checkout), "ev");
  mkdirSync(evDir, { recursive: true });
  try {
    if (state.sessions.length > 0) {
      const root = sdkStateRoot(state) ?? undefined;
      const ownedIds = new Set(state.sessions.map((s) => s.toLowerCase()));
      const findActive = async () =>
        (
          await discoverSessions({
            stateRoot: root,
            includeDead: false,
            isProcessAlive: isProcessIncarnationAlive,
          })
        ).filter(
          (s) =>
            ownedIds.has(s.launchId.toLowerCase()) &&
            !["stopped", "failed"].includes(s.state.toLowerCase()),
        );
      const active = await findActive();
      if (active.length > 0) {
        const client = createSdkClient(state);
        try {
          for (const s of active) {
            const stopped = await client.stopSession({
              launchId: s.launchId,
              unsavedPolicy: state.lane === "installed" ? "keep" : "discard",
              force: state.lane !== "installed",
              stateRoot: root,
            });
            writeFileSync(
              join(evDir, `teardown-stop-${s.launchId}.json`),
              JSON.stringify(stopped, null, 2),
              "utf8",
            );
            if (stopped.processStop?.confirmedDead) sessionsStopped.push(s.launchId);
            else if (state.lane === "installed") {
              await census(run, "teardown-refused", checkout);
              throw new Failed("Owned installed session did not stop; host preserved");
            }
          }
        } finally {
          await client.close();
        }
      }
      if ((await findActive()).length > 0)
        throw new Failed(
          "Could not confirm all acceptance Revit sessions stopped. Home preserved.",
        );
      custodyClear = true;
    }
    for (const p of browserPidsFor(state)) browserPids.add(p);
    const svc = discoverRunService(state);
    if (
      svc &&
      state.host?.owned !== false &&
      svc.pid === state.host?.pid &&
      (!state.host.instanceId || svc.instanceId === state.host.instanceId) &&
      pidAlive(svc.pid)
    ) {
      await stopHost(run, state, svc);
    }
    await census(run, "teardown", checkout);
  } finally {
    if (custodyClear) {
      for (const p of browserPidsFor(state)) browserPids.add(p);
      const tracked = new Set<number>([
        ...browserPids,
        ...(state.host?.launcher ? [state.host.launcher] : []),
        ...(state.host?.pid ? [state.host.pid] : []),
      ]);
      const runCheckout = state.checkout || checkout;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const active = listProcesses();
        const live = new Set(active.map((p) => p.ProcessId));
        if (
          ![...tracked].some((pid) => live.has(pid) || pidAlive(pid)) &&
          checkoutResidue(active, runCheckout).length === 0
        )
          break;
        await sleep(500);
      }
      try {
        await cleanHome(state);
      } finally {
        const cur = loadRun(run, checkout);
        const allPids = new Set<number>([
          ...(cur.revitPids ?? []),
          ...browserPids,
          ...(cur.host?.launcher ? [cur.host.launcher] : []),
          ...(cur.host?.pid ? [cur.host.pid] : []),
        ]);
        const active = listProcesses();
        const live = new Set(active.map((p) => p.ProcessId));
        const residueRows = checkoutResidue(active, runCheckout);
        for (const r of residueRows)
          appendRunLog(run, `teardown residue pid=${r.ProcessId} name=${r.Name}`, checkout);
        const receipt = {
          run,
          lane: cur.lane,
          commit: cur.commit,
          sessionsStopped,
          hostPid: cur.host?.pid ?? null,
          hostAlive: cur.host?.pid ? live.has(cur.host.pid) || pidAlive(cur.host.pid) : false,
          residue: residueRows.map((r) => r.ProcessId),
          livePids: [...allPids].filter((p) => live.has(p) || pidAlive(p)).sort((a, b) => a - b),
          privateHomeExists: cur.lane !== "installed" && existsSync(cur.home),
          sourceModelsUnchanged: cur.modelCopies.every(
            (m) => existsSync(m.source) && sha256File(m.source) === m.sourceSha256,
          ),
        };
        writeFileSync(terminal, JSON.stringify(receipt, null, 2), "utf8");
        process.stdout.write(`${JSON.stringify(receipt)}\n`);
      }
    }
  }
  return JSON.parse(readFileSync(terminal, "utf8")) as Record<string, unknown>;
}
