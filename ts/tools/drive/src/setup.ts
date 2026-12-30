import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { RevitAgentClient } from "@positive-energy/revit-client/client";
import {
  adoptHost,
  createSdkClient,
  discoverRunService,
  launchHost,
  rawHttp,
  recordRevit,
  refuseOwner,
  revitPids,
} from "./clients.ts";
import {
  ADDIN,
  appendRunLog,
  buildRunEnv,
  CHECKOUT,
  copyHashed,
  createIsolatedHome,
  DEV_REVIT_YEAR,
  freePort,
  git,
  isSubpath,
  loadRun,
  localInstallRoot,
  ownerFiles,
  ownerHome,
  pidAlive,
  PRODUCT_ID,
  PRODUCT_SLUG,
  runDir,
  samePath,
  saveRun,
  sdkStateRoot,
  sha256File,
  sleep,
  valueList,
  type ModelCopy,
  type RunState,
} from "./env.ts";
import { Failed, requireSetupAdmission } from "./fleet.ts";
import {
  addinBuildArgs,
  addinNotBuiltHere,
  buildAddin,
  buildHost,
  installedAddinManifest,
  installedIdentity,
  isWorksharedModel,
  pickModels,
  refuseModelYear,
} from "./prepare.ts";
import { census } from "./teardown.ts";

async function openDocs(
  run: string,
  state: RunState,
  client: RevitAgentClient,
  session: string,
  foreground: boolean,
  pid: number | null,
): Promise<void> {
  const checkout = state.checkout || CHECKOUT;
  const installed = state.lane === "installed";
  const pipe = RevitAgentClient.fromLaunch(session, PRODUCT_ID, {
    cliBinary: installed ? state.installation!.sdk : "dotnet",
    cliPrefixArgs: installed ? [] : ["tool", "run", "pe-revit", "--"],
    stateRoot: sdkStateRoot(state) ?? undefined,
    expectedProductId: PRODUCT_ID,
    env: buildRunEnv(state),
  });
  try {
    for (const [i, docPath] of state.docs.entries()) {
      const label = `doc-open-${i}`;
      try {
        const opened = await pipe.openDocument({
          path: docPath,
          linksPolicy: "allow",
          detachFromCentral: isWorksharedModel(docPath),
          windowMode: foreground ? null : "headless",
        });
        writeFileSync(
          join(runDir(run, checkout), "ev", `${label}.json`),
          JSON.stringify(opened, null, 2),
          "utf8",
        );
      } catch (err) {
        let diag = String(err);
        if (pid) {
          try {
            const seen = await client.seatDialogs(pid);
            writeFileSync(
              join(runDir(run, checkout), "ev", `${label}-dialogs.json`),
              JSON.stringify(seen, null, 2),
              "utf8",
            );
            const desc = seen.dialogs
              .map(
                (w) => `${JSON.stringify(w.title)} ${JSON.stringify(w.buttons.map((b) => b.text))}`,
              )
              .join("; ");
            diag = `${diag}; Revit ${pid} shows ${desc || "no window"}`;
          } catch {
            diag = `${diag}; failed to inspect dialogs on pid ${pid}`;
          }
        }
        throw new Failed(`Model open failed: ${diag}. Receipts under ${label}; use teardown`);
      }
    }
  } finally {
    await pipe.close();
  }
}

async function startRevitSession(
  run: string,
  state: RunState,
  args: readonly string[],
  onPlanned?: () => Promise<void> | void,
): Promise<void> {
  const checkout = state.checkout || CHECKOUT;
  const session = `acc-${run}`;
  const installed = state.lane === "installed";
  const foreground = args.includes("--foreground");
  const allAddins = args.includes("--all-addins");
  const expectedShape = allAddins ? "userWithAddins" : "isolated";
  const reuse =
    args.includes("--reuse") || Boolean(state.reuse) || process.env.PE_KEEP_WARM === "1";
  const configuration =
    valueList(args, "--configuration")[0]?.trim() || state.configuration || null;
  const snapshot = args.includes("--hot-reload")
    ? false
    : args.includes("--snapshot")
      ? true
      : (state.snapshot ?? true);
  const client = createSdkClient(state);
  try {
    const startReq = installed
      ? {
          revitMajorYear: 2025,
          lane: "installed",
          launchId: session,
          products: [
            {
              productId: PRODUCT_ID,
              productSlug: PRODUCT_SLUG,
              sourceAddinPath: installedAddinManifest("2025", state.installation!.root),
            },
          ],
          reuseExisting: reuse,
          background: !foreground,
        }
      : {
          revitMajorYear: Number(state.devYear || DEV_REVIT_YEAR),
          lane: "dev",
          launchId: session,
          projectPaths: [resolve(checkout, ADDIN)],
          configuration,
          snapshot,
          allAddins,
          reuseExisting: reuse,
          background: !foreground,
          stateRoot: sdkStateRoot(state),
        };
    const plan = await client.planSession(startReq);
    writeFileSync(
      join(runDir(run, checkout), "ev", "session-start-plan.json"),
      JSON.stringify(plan, null, 2),
      "utf8",
    );
    if (installed && plan.lane !== "installed")
      throw new Failed("Installed session plan did not establish installed payload");
    if (!installed && (plan.shape !== expectedShape || Boolean(plan.snapshot) !== snapshot))
      throw new Failed(
        `Start plan mismatch: shape=${plan.shape} snapshot=${String(plan.snapshot)}`,
      );
    if (onPlanned) await onPlanned();
    state.sessions.push(session);
    saveRun(run, state, checkout);
    const started = await client.startSession(startReq);
    writeFileSync(
      join(runDir(run, checkout), "ev", "session-start.json"),
      JSON.stringify(started, null, 2),
      "utf8",
    );
    recordRevit(run, state, started);
    if (started.session.state.toLowerCase() !== "ready")
      throw new Failed("Start did not establish a Ready session; use teardown");
    if (!installed && started.session.shape !== expectedShape)
      throw new Failed(`Session shape mismatch: ${started.session.shape}`);
    if (state.addinBuilds?.length) {
      const stale = addinNotBuiltHere(state.addinBuilds, [started.session]);
      if (stale) throw new Failed(`${stale}. Nothing was tested; use teardown`);
    }
    const pid = started.session.process?.pid ?? started.statuses[0]?.process.pid ?? null;
    await openDocs(run, state, client, session, foreground, pid);
  } finally {
    await client.close();
  }
  await census(run, "setup", checkout);
}

async function launchInstalledHost(run: string, state: RunState): Promise<void> {
  const checkout = state.checkout || CHECKOUT;
  const inst = state.installation!;
  appendRunLog(run, `installed ${inst.version}: actual home ${state.home}`, checkout);
  refuseOwner(state, state.serviceBefore?.pid, state.serviceBefore?.port);
  const fd = openSync(join(runDir(run, checkout), "host.log"), "a");
  const proc = spawn(inst.host, [], {
    cwd: inst.root,
    env: buildRunEnv(state),
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  });
  closeSync(fd);
  let svc = null;
  try {
    const deadline = Date.now() + 60_000;
    while (proc.exitCode === null && Date.now() < deadline) {
      const cand = discoverRunService(state);
      if (cand && cand.pid === proc.pid && cand.instanceId) {
        svc = cand;
        break;
      }
      await sleep(1000);
    }
    if (!svc)
      throw new Failed(
        `Installed host ${proc.pid} did not claim its service (exit=${proc.exitCode})`,
      );
    refuseOwner(state, svc.pid, svc.port);
    state.host = {
      pid: proc.pid,
      port: svc.port,
      service: svc.file,
      instanceId: svc.instanceId,
      owned: true,
    };
    state.web = `http://127.0.0.1:${svc.port}`;
    saveRun(run, state, checkout);
  } catch (err) {
    proc.kill();
    throw err;
  }
  const status = await rawHttp(state, "service", "GET", "/host/status", undefined, {
    svc,
    timeoutSec: 10,
  });
  writeFileSync(
    join(runDir(run, checkout), "ev", "host-status.json"),
    JSON.stringify(status, null, 2),
    "utf8",
  );
  const b = (status.body ?? {}) as Record<string, unknown>;
  if (
    status.status !== 200 ||
    b.lane !== "installed" ||
    b.sourceRoot ||
    b.serviceName !== "host" ||
    b.processId !== svc.pid ||
    !samePath(String(b.installedRoot ?? ""), inst.root) ||
    !samePath(String(b.executablePath ?? ""), inst.host)
  ) {
    throw new Failed("Installed host status identity mismatch; no model opened");
  }
}

export async function setupRun(
  run: string,
  args: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv; checkout?: string },
): Promise<RunState> {
  const checkout = opts?.checkout ?? CHECKOUT;
  await requireSetupAdmission(
    args.includes("--host-only") ? "browser" : "revit-drive",
    Number(valueList(args, "--wait-admission")[0] ?? 0),
    checkout,
  );
  const installed = args.includes("--installed");
  const hostOnly = args.includes("--host-only");
  const web = args.includes("--web");
  const years = valueList(args, "--year");
  const year = years[0] ?? DEV_REVIT_YEAR;
  const configs = valueList(args, "--configuration");
  const configuration = configs[0]?.trim() || undefined;
  const snapshot = !args.includes("--hot-reload");
  const t3Dirs = valueList(args, "--t3-dir");
  const t3Dir = t3Dirs[0] ? resolve(t3Dirs[0]) : null;
  if (
    args.includes("--year") &&
    (installed || hostOnly || years.length !== 1 || !["2025", "2026"].includes(year))
  )
    throw new Failed("--year requires one dev Revit year, 2025 or 2026");
  if (year === "2025" && !args.includes("--all-addins"))
    throw new Failed("Revit 2025 requires --all-addins");
  if (
    args.includes("--configuration") &&
    (installed ||
      hostOnly ||
      configs.length !== 1 ||
      !configuration ||
      configuration.startsWith("-"))
  )
    throw new Failed("--configuration requires one dev build configuration");
  if (args.includes("--snapshot") && args.includes("--hot-reload"))
    throw new Failed("--snapshot and --hot-reload are mutually exclusive");
  if ((args.includes("--snapshot") || args.includes("--hot-reload")) && (installed || hostOnly))
    throw new Failed("--snapshot/--hot-reload require dev Revit setup");
  if (
    args.includes("--hot-reload") &&
    configuration &&
    !configuration.toLowerCase().startsWith("debug")
  )
    throw new Failed("--hot-reload requires Debug configuration");
  if (
    args.includes("--t3-dir") &&
    (t3Dirs.length !== 1 ||
      installed ||
      !existsSync(join(t3Dir!, "apps", "server", "dist", "bin.mjs")))
  )
    throw new Failed("--t3-dir requires one built T3 directory and dev setup");
  if (hostOnly && (installed || args.includes("--model")))
    throw new Failed("--host-only requires dev and takes no models");
  if (installed && web) throw new Failed("--web is a checkout frontend option");
  const root = runDir(run, checkout);
  if (!hostOnly && !existsSync(join(root, "run.json"))) {
    const targetYear = installed ? "2025" : year;
    refuseModelYear(pickModels(args, targetYear), targetYear);
  }
  const owner = hostOnly ? null : ownerHome();
  const installation = installed ? installedIdentity() : null;
  if (existsSync(root) && readdirSync(root).some((name) => name !== "ev")) {
    const prior = existsSync(join(root, "run.json")) ? loadRun(run, checkout) : null;
    if (
      prior?.host?.launcher &&
      (prior.host.pid === undefined || prior.web === true) &&
      prior.sessions.length === 0
    ) {
      appendRunLog(run, `resume: adopting host launcher ${prior.host.launcher}`, checkout);
      await adoptHost(run, prior, prior.host.launcher, () => pidAlive(prior.host!.launcher));
      if (!hostOnly) await startRevitSession(run, prior, args);
      return loadRun(run, checkout);
    }
    throw new Failed(`${root} exists; pick a new run name or tear it down`);
  }
  let builtStamps: string[] | null = null;
  if (!installed) {
    buildHost(web, t3Dir, {
      reuse: true,
      addin: hostOnly ? null : addinBuildArgs(year, configuration),
      checkout,
    });
    if (!hostOnly && !args.includes("--hot-reload"))
      builtStamps = buildAddin(year, configuration, checkout);
  }
  const models = hostOnly ? [] : pickModels(args, installed ? "2025" : year);
  const priorRevit = await revitPids();
  mkdirSync(join(root, "ev"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  const home = installed ? owner! : createIsolatedHome(owner, hostOnly);
  const docs: string[] = [];
  const modelCopies: ModelCopy[] = [];
  for (const [srcSpec, alias] of models) {
    const target = join(root, "docs", alias || basename(srcSpec));
    if (installed && (!isSubpath(target, join(root, "docs")) || existsSync(target)))
      throw new Failed(`Model destination must be a fresh file under docs: ${target}`);
    const source = resolve(srcSpec);
    const sourceHash = copyHashed(source, target);
    const targetHash = sha256File(target);
    if (sourceHash !== targetHash)
      throw new Failed(`Model copy bytes differ from source: ${source} -> ${target}`);
    modelCopies.push({ source, copy: target, sourceSha256: sourceHash, copySha256: targetHash });
    docs.push(target);
  }
  const roots = hostOnly ? [] : [owner!, localInstallRoot()];
  const beforePath = join(root, "owner-before.json");
  writeFileSync(beforePath, JSON.stringify(ownerFiles(roots)), "utf8");
  const state: RunState = {
    run,
    checkout,
    home,
    docs,
    lane: installed ? "installed" : "dev",
    installation,
    productHomeIsolated: !installed,
    modelCopies,
    ownerRoots: roots,
    ownerBefore: beforePath,
    sessions: [],
    host: null,
    web,
    hostOnly,
    commit: git(["rev-parse", "HEAD"], checkout),
    revitBefore: priorRevit,
    addinBuilds: builtStamps,
    t3Dir,
    ...(web ? { t3Port: await freePort() } : {}),
    ...(!installed && !hostOnly
      ? {
          devYear: year,
          snapshot,
          ...(args.includes("--reuse") || process.env.PE_KEEP_WARM === "1" ? { reuse: true } : {}),
          ...(configuration ? { configuration } : {}),
        }
      : {}),
  };
  if (installed) {
    const priorSvc = discoverRunService(state);
    state.serviceBefore = priorSvc ? { pid: priorSvc.pid, port: priorSvc.port } : null;
    state.unrelatedServicesBefore = ownerFiles([join(localInstallRoot(), "services")]);
  }
  saveRun(run, state, checkout);
  appendRunLog(
    run,
    `setup ${run} at ${state.commit}: home ${home}, docs ${JSON.stringify(docs)}`,
    checkout,
  );
  if (installed) await startRevitSession(run, state, args, () => launchInstalledHost(run, state));
  else if (hostOnly) await launchHost(run, state, opts?.env);
  else await startRevitSession(run, state, args, () => launchHost(run, state, opts?.env));
  return loadRun(run, checkout);
}
