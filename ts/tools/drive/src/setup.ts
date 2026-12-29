import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { addinBuildArgs, buildAddin, buildHost } from "./build.ts";
import {
  appendRunLog,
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
  runDir,
  saveRun,
  sha256File,
  valueList,
  type ModelCopy,
  type RunState,
} from "./env.ts";
import { Failed, requireSetupAdmission } from "./fleet.ts";
import { adoptHost, discoverRunService, launchHost } from "./host.ts";
import { installedIdentity, pickModels, refuseModelYear } from "./models.ts";
import { revitPids } from "./sdk-cli.ts";
import { devSession, installedSession } from "./session.ts";

export async function setupRun(
  run: string,
  args: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv; checkout?: string },
): Promise<RunState> {
  const checkout = opts?.checkout ?? CHECKOUT;
  const waitVals = valueList(args, "--wait-admission");
  const kind = args.includes("--host-only") ? "browser" : "revit-drive";
  await requireSetupAdmission(kind, waitVals[0] ? Number(waitVals[0]) : 0, checkout);
  const installed = args.includes("--installed");
  const hostOnly = args.includes("--host-only");
  const web = args.includes("--web");
  const years = valueList(args, "--year");
  if (
    args.includes("--year") &&
    (installed ||
      hostOnly ||
      args.filter((a) => a === "--year").length !== 1 ||
      (years[0] !== "2025" && years[0] !== "2026"))
  ) {
    throw new Failed("--year requires one dev Revit year, 2025 or 2026");
  }
  const year = years[0] ?? DEV_REVIT_YEAR;
  if (year === "2025" && !args.includes("--all-addins")) {
    throw new Failed("Revit 2025 requires --all-addins because private startup is unproven");
  }
  const configs = valueList(args, "--configuration");
  if (
    args.includes("--configuration") &&
    (installed ||
      hostOnly ||
      args.filter((a) => a === "--configuration").length !== 1 ||
      !configs[0]?.trim() ||
      configs[0].startsWith("-"))
  ) {
    throw new Failed(
      "--configuration requires one non-empty dev build configuration (e.g. Release.R25)",
    );
  }
  const configuration = configs[0]?.trim() || undefined;
  if (args.includes("--snapshot") && args.includes("--hot-reload")) {
    throw new Failed("--snapshot and --hot-reload are mutually exclusive");
  }
  if ((args.includes("--snapshot") || args.includes("--hot-reload")) && (installed || hostOnly)) {
    throw new Failed("--snapshot and --hot-reload require a dev Revit setup");
  }
  if (
    args.includes("--hot-reload") &&
    configuration &&
    !configuration.toLowerCase().startsWith("debug")
  ) {
    throw new Failed(
      `--hot-reload cannot be combined with non-Debug configuration ${configuration}`,
    );
  }
  const snapshot = !args.includes("--hot-reload");
  const t3Dirs = valueList(args, "--t3-dir");
  if (args.includes("--t3-dir") && (t3Dirs.length !== 1 || installed)) {
    throw new Failed("--t3-dir requires one built T3 directory and a dev setup");
  }
  const t3Dir = t3Dirs[0] ? resolve(t3Dirs[0]) : null;
  if (t3Dir && !existsSync(join(t3Dir, "apps", "server", "dist", "bin.mjs"))) {
    throw new Failed("--t3-dir must contain apps/server/dist/bin.mjs");
  }
  if (hostOnly && (installed || args.includes("--model"))) {
    throw new Failed("--host-only requires dev and takes no models");
  }
  const root = runDir(run, checkout);
  if (!hostOnly && !existsSync(join(root, "run.json"))) {
    const targetYear = installed ? "2025" : year;
    refuseModelYear(pickModels(args, targetYear), targetYear);
  }
  const owner = hostOnly ? null : ownerHome();
  if (installed && web) {
    throw new Failed("--web is a checkout frontend option; installed serves its packaged frontend");
  }
  const installation = installed ? installedIdentity() : null;
  if (existsSync(root) && readdirSync(root).some((name) => name !== "ev")) {
    const prior = existsSync(join(root, "run.json")) ? loadRun(run, checkout) : null;
    const host = prior?.host ?? {};
    const pending = host.pid === undefined || prior?.web === true;
    if (prior && host.launcher && pending && prior.sessions.length === 0) {
      if ((prior.devYear ?? DEV_REVIT_YEAR) !== year) {
        throw new Failed("Resume with the same Revit year as the original run");
      }
      if ((prior.configuration ?? "").toLowerCase() !== (configuration ?? "").toLowerCase()) {
        throw new Failed("Resume with the same --configuration setting as the original run");
      }
      if (!hostOnly && (prior.snapshot ?? true) !== snapshot) {
        throw new Failed(
          "Resume with the same --snapshot/--hot-reload setting as the original run",
        );
      }
      if (Boolean(prior.hostOnly) !== hostOnly) {
        throw new Failed("Resume with the same --host-only setting as the original run");
      }
      if (Boolean(prior.t3Port) !== web) {
        throw new Failed("Resume with the same --web setting as the original run");
      }
      if ((prior.t3Dir ?? null) !== t3Dir) {
        throw new Failed("Resume with the same --t3-dir setting as the original run");
      }
      appendRunLog(run, `resume: adopting the host of launcher ${host.launcher}`, checkout);
      await adoptHost(run, prior, host.launcher, () => pidAlive(host.launcher));
      if (!hostOnly) await devSession(run, prior, args);
      return loadRun(run, checkout);
    }
    throw new Failed(`${root} exists; pick a new run name or tear it down and delete it`);
  }
  let builtStamps: string[] | null = null;
  if (!installed) {
    buildHost(web, t3Dir, {
      reuse: true,
      addin: hostOnly ? null : addinBuildArgs(year, configuration),
      checkout,
    });
    if (!hostOnly && !args.includes("--hot-reload")) {
      builtStamps = buildAddin(year, configuration, checkout);
    }
  }
  if (builtStamps === null) {
    const why = installed
      ? "the installed add-in runs"
      : hostOnly
        ? "this setup starts no Revit"
        : "with --hot-reload pe-revit builds it";
    process.stdout.write(`add-in build not checked: ${why}\n`);
  }
  const models = hostOnly ? [] : pickModels(args, installed ? "2025" : year);
  const priorRevit = revitPids(undefined, checkout);
  mkdirSync(join(root, "ev"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  const home = installed ? owner! : createIsolatedHome(owner, hostOnly);
  const docs: string[] = [];
  const modelCopies: ModelCopy[] = [];
  for (const [srcSpec, alias] of models) {
    const target = join(root, "docs", alias || basename(srcSpec));
    if (installed && (!isSubpath(target, join(root, "docs")) || existsSync(target))) {
      throw new Failed(
        `Model destination must be a fresh file under ${join(root, "docs")}: ${target}`,
      );
    }
    const source = resolve(srcSpec);
    const sourceHash = copyHashed(source, target);
    const targetHash = sha256File(target);
    if (sourceHash !== targetHash) {
      throw new Failed(`Model copy bytes differ from source: ${source} -> ${target}`);
    }
    modelCopies.push({
      source,
      copy: target,
      sourceSha256: sourceHash,
      copySha256: targetHash,
    });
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
  };
  if (installed) {
    const priorSvc = discoverRunService(state);
    state.serviceBefore = priorSvc ? { pid: priorSvc.pid, port: priorSvc.port } : null;
    state.unrelatedServicesBefore = ownerFiles([join(localInstallRoot(), "services")]);
  }
  if (web) state.t3Port = await freePort();
  if (!installed && !hostOnly) {
    state.devYear = year;
    state.snapshot = snapshot;
    if (args.includes("--reuse") || process.env.PE_KEEP_WARM === "1") state.reuse = true;
    if (configuration) state.configuration = configuration;
  }
  saveRun(run, state, checkout);
  appendRunLog(
    run,
    `setup ${run} at ${state.commit}: home ${home}, docs ${JSON.stringify(docs)}, Revit before ${JSON.stringify(state.revitBefore)}`,
    checkout,
  );
  if (installed) {
    await installedSession(run, state, args);
    return loadRun(run, checkout);
  }
  if (hostOnly) {
    await launchHost(run, state, opts?.env);
    return loadRun(run, checkout);
  }
  await devSession(run, state, args, { onPlanned: () => launchHost(run, state, opts?.env) });
  return loadRun(run, checkout);
}
