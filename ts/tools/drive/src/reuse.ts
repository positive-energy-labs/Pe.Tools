import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { RevitAgentClient } from "@pe/revit-client/client";
import {
  ADDIN_GENERATION,
  copyHashed,
  git,
  isSubpath,
  loadRun,
  pidAlive,
  runDir,
  samePath,
  saveRun,
  sha256File,
  type RunState,
} from "./env.ts";
import { Failed, holdSessionLock, readSessionHolder } from "./fleet.ts";
import { detachArgs, isWorksharedModel, pickModels, refuseModelYear } from "./models.ts";
import { revitPids } from "./sdk-cli.ts";
import type { DocumentRow, StepRecord } from "./drive.ts";

export interface HostCodeSnapshot {
  base: string;
  build: string[];
  contracts: string;
  ts: string;
}

export interface DriveReuseContext {
  readonly given: string;
  readonly session: string | null;
  readonly owner: string | null;
  readonly checkout: string;
  readonly run: string;
  readonly root: string;
  readonly evidence: string;
  readonly tag: string;
  opened(): Record<string, unknown>;
  leftOpen(): string[];
  record(args: readonly string[], ready: boolean): void;
  keep(name: string, value: unknown, numbered?: boolean): string;
  step<T>(name: string, fn: (row: StepRecord) => Promise<T> | T): Promise<T>;
  check(name: string, truth: unknown, detail?: unknown): Promise<void>;
  dialog(): Promise<Record<string, unknown> | null>;
  teardown(run?: string): Promise<void>;
  restartHost(opts?: {
    web?: boolean;
    reuseBuild?: boolean;
    env?: NodeJS.ProcessEnv;
  }): Promise<void>;
  sdk(): RevitAgentClient;
  sdkCli(name: string, args: readonly string[], opts?: { refused?: string }): Promise<unknown>;
  activeSessionId(): string;
  openModel(name: string, modelPath: string, extraArgs?: readonly string[]): Promise<unknown>;
  document(name?: string, limitSec?: number): Promise<DocumentRow>;
  script<T = Record<string, unknown>>(
    name: string,
    source: string,
    doc: DocumentRow,
    opts?: { input?: Record<string, unknown>; rollback?: boolean; limit?: number },
  ): Promise<T>;
}

export function settingsOf(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--model") {
      i += 1;
      continue;
    }
    out.push(args[i]!);
  }
  return out;
}

export function hostCode(base: string, checkout: string): HostCodeSnapshot {
  const buildSpecs = ["dotnet", ".config", ":(glob)*", ":!*.cs", ":!*.md", ":!dotnet/*Tests/*"];
  const untracked = git(
    ["ls-files", "--others", "--exclude-standard", "--", ...buildSpecs],
    checkout,
  )
    .split(/\r?\n/)
    .filter(Boolean);
  return {
    base,
    build: [
      git(["diff", base, "--", ...buildSpecs], checkout),
      ...untracked.map((n) => `${n} ${sha256File(join(checkout, n))}`),
    ],
    contracts: git(
      ["diff", base, "--", "dotnet/Pe.Shared.HostContracts", "ts/pnpm-lock.yaml"],
      checkout,
    ),
    ts: git(
      [
        "diff",
        base,
        "--",
        "ts",
        ":!ts/pnpm-lock.yaml",
        ":!ts/tests",
        ":!ts/products/**/journeys/**",
      ],
      checkout,
    ),
  };
}

export function hostStartedFrom(ctx: DriveReuseContext): HostCodeSnapshot {
  const file = join(ctx.evidence, "host-code.json");
  if (existsSync(file)) {
    return JSON.parse(readFileSync(file, "utf8")) as HostCodeSnapshot;
  }
  return { base: loadRun(ctx.run, ctx.checkout).commit, contracts: "", build: [""], ts: "" };
}

export async function checkUnusable(
  ctx: DriveReuseContext,
  args: readonly string[],
): Promise<string | null> {
  const before = ctx.opened();
  if (!before.ready) return "the last setup did not finish";
  if (
    JSON.stringify(settingsOf((before.args as string[]) ?? [])) !== JSON.stringify(settingsOf(args))
  ) {
    return "the setup arguments changed";
  }
  const state = loadRun(ctx.run, ctx.checkout);
  if (!pidAlive(state.host?.pid)) return "its Host has ended";
  if (!state.hostOnly && !(state.revitPids ?? []).some((p) => pidAlive(p))) {
    return "its Revit has ended";
  }
  const asks = await ctx.dialog();
  if (asks) return `its Revit is waiting on the dialog ${JSON.stringify(asks.title)}`;
  const started = hostStartedFrom(ctx);
  const now = hostCode(started.base, ctx.checkout);
  if (now.contracts !== started.contracts) return "the Host's contracts or packages changed";
  if (!state.hostOnly && state.web && now.ts !== started.ts) {
    return "TypeScript changed and rebuilding the web app needs Revit closed first";
  }
  if (!state.hostOnly && JSON.stringify(now.build) !== JSON.stringify(started.build)) {
    return "a file Revit is built from changed, and it is not C#";
  }
  return null;
}

export async function endIdleRuns(ctx: DriveReuseContext): Promise<void> {
  for (const run of ctx.leftOpen()) {
    const row = JSON.parse(
      readFileSync(join(runDir(run, ctx.checkout), "ev", "open.json"), "utf8"),
    ) as { session?: string | null; owner?: string | null };
    const needLock = Boolean(row.session && row.session !== ctx.session);
    const held = needLock ? holdSessionLock(row.session!, ctx.given, ctx.checkout) : null;
    if (needLock && !held) {
      process.stdout.write(
        `  leaving ${run} alone: session ${row.session} is in use by ${readSessionHolder(row.session!, ctx.checkout)}\n`,
      );
      continue;
    }
    try {
      if ((row.owner ?? null) === ctx.owner) {
        await ctx.teardown(run);
        continue;
      }
      const whose = `it belongs to ${row.owner || "a drive started by hand"}`;
      const live = new Set(revitPids(undefined, ctx.checkout));
      const theirs = loadRun(run, ctx.checkout).revitPids ?? [];
      if (theirs.some((p) => live.has(p))) {
        await ctx.step("no Revit of another owner is open here", () => {
          throw new Failed(
            `${run} still has its Revit open and ${whose}, so nothing was set up. If its owner is done with it: node ts/tools/drive/src/cli.ts teardown ${run}`,
          );
        });
      }
      process.stdout.write(`  leaving ${run} alone: ${whose}, and its Revit is gone\n`);
    } finally {
      held?.release();
    }
  }
}

async function swapModels(ctx: DriveReuseContext, args: readonly string[]): Promise<RunState> {
  return await ctx.step("copy the models of this drive", () => {
    const state = loadRun(ctx.run, ctx.checkout);
    const year = state.devYear ?? "2026";
    const chosen = pickModels(args, year);
    refuseModelYear(chosen, year);
    for (const old of state.modelCopies) old.replaced = true;
    state.docs = [];
    for (const [src, alias] of chosen) {
      const source = resolve(src);
      const target = join(ctx.root, "docs", alias || basename(source));
      const digest = copyHashed(source, target);
      state.modelCopies.push({ source, copy: target, sourceSha256: digest, copySha256: digest });
      state.docs.push(target);
    }
    saveRun(ctx.run, state, ctx.checkout);
    ctx.record(args, true);
    return state;
  });
}

export async function reloadRun(
  ctx: DriveReuseContext,
  args: readonly string[],
): Promise<string | null> {
  let state = loadRun(ctx.run, ctx.checkout);
  let session = ctx.activeSessionId();
  const started = hostStartedFrom(ctx);
  const now = hostCode(started.base, ctx.checkout);
  if (now.ts !== started.ts) {
    await ctx.restartHost();
    ctx.keep("host-code", now, false);
  }
  if (state.hostOnly) return null;
  const listed = await ctx.sdkCli("list models", ["docs", "list", "--launch", session]);
  const docsList = Array.isArray(listed)
    ? listed
    : ((listed as { documents?: unknown[] })?.documents ?? []);
  for (let i = 0; i < docsList.length; i += 1) {
    const doc = docsList[i] as { key?: { id?: string }; fence?: unknown };
    const closeArgs = ["docs", "close", "--launch", session, "--doc-id", String(doc.key?.id ?? "")];
    if (doc.fence) closeArgs.push("--fence-json", JSON.stringify(doc.fence));
    await ctx.sdkCli(`close model ${i + 1}`, closeArgs);
  }
  const edits = git(
    ["diff", "-U0", state.commit, "--", "dotnet/*.cs", ":!dotnet/*Tests/*"],
    ctx.checkout,
  );
  const loadedFile = join(ctx.root, "loaded.diff");
  const edited = edits !== (existsSync(loadedFile) ? readFileSync(loadedFile, "utf8") : "");
  const snapshot = Boolean(state.snapshot);
  if (!snapshot || edited) {
    await ctx.step(snapshot ? "restart Revit for C# edits" : "hot reload", async () => {
      const adopt = (launchId?: string | null) => {
        if (!launchId) return;
        session = launchId;
        const cur = loadRun(ctx.run, ctx.checkout);
        if (!cur.sessions.includes(launchId)) cur.sessions.push(launchId);
        cur.activeSession = launchId;
        saveRun(ctx.run, cur, ctx.checkout);
      };
      const res = await ctx.sdk().hotReloadSession({
        launchId: session,
        projectPath: resolve(ctx.checkout, ADDIN_GENERATION),
        restart: snapshot,
      });
      if (res.restartedSession?.session.launchId) {
        adopt(res.restartedSession.session.launchId);
      } else if (res.restartRequired || (edited && !snapshot && !res.applied)) {
        const restarted = await ctx.sdk().hotReloadSession({
          launchId: session,
          projectPath: resolve(ctx.checkout, ADDIN_GENERATION),
          restart: true,
        });
        adopt(restarted.restartedSession?.session.launchId);
      }
      writeFileSync(loadedFile, edits, "utf8");
    });
  }
  if (JSON.stringify(ctx.opened().args) !== JSON.stringify(args)) {
    state = await swapModels(ctx, args);
  }
  const copies = state.modelCopies.filter((m) => !m.central && !m.replaced);
  for (let i = 0; i < copies.length; i += 1) {
    const m = copies[i]!;
    copyFileSync(m.source, m.copy);
    await ctx.openModel(`open model ${i + 1}`, m.copy, detachArgs(m.copy));
  }
  return null;
}

export async function templateCentralRun(
  ctx: DriveReuseContext,
  centralPath: string,
  localPath: string,
): Promise<void> {
  const folder = resolve(dirname(centralPath));
  await ctx.check(
    "central and local belong to this run",
    isSubpath(centralPath, join(ctx.root, "docs")) && resolve(dirname(localPath)) === folder,
    { central: centralPath, local: localPath },
  );
  const code = [
    "using Autodesk.Revit.DB;",
    'var path = Arg<string>("central");',
    "var seed = app.Application.NewProjectDocument(app.Application.DefaultProjectTemplate);",
    'seed.EnableWorksharing("Shared Levels and Grids", "Workset1");',
    "var save = new SaveAsOptions();",
    "save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });",
    "seed.SaveAs(path, save);",
    "var missing = ExternalFileUtils.GetAllExternalFileReferences(seed)",
    "    .Select(id => ExternalFileUtils.GetExternalFileReference(seed, id))",
    "    .Where(file => file.GetLinkedFileStatus() is LinkedFileStatus.NotFound or LinkedFileStatus.Invalid)",
    '    .Select(file => ModelPathUtils.ConvertModelPathToUserVisiblePath(file.GetAbsolutePath())).Where(file => file != "").ToArray();',
    "seed.Close(false);",
    'WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(path), ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("local")));',
    "Result(new { missing });",
  ].join("\n");
  const res = await ctx.script<{ missing: string[] }>(
    "make a central and a local of it",
    code,
    await ctx.document(),
    { input: { central: centralPath, local: localPath } },
  );
  for (const file of res.missing) {
    await ctx.check(
      `the missing ${basename(file)} belongs in this run`,
      isSubpath(file, folder),
      file,
    );
    writeFileSync(file, "", "utf8");
  }
}

export async function centralRun(
  ctx: DriveReuseContext,
  name: string,
  source?: string,
  opts?: { locals?: number; limit?: number },
): Promise<{ central: string; locals: DocumentRow[] }> {
  const localsCount = opts?.locals ?? 2;
  const limitSec = opts?.limit ?? 1200;
  const folder = join(ctx.root, "docs", `${ctx.tag}${name}`);
  const startPath = join(folder, `${name}-start.rvt`);
  const centralPath = join(folder, `${name}.rvt`);
  await ctx.step(`copy ${name}`, (row) => {
    const state = loadRun(ctx.run, ctx.checkout);
    if (state.hostOnly) throw new Failed("a central needs Revit, and this run is --host-only");
    const year = state.devYear ?? "2026";
    const firstSource = state.modelCopies.find((m) => !m.replaced)?.source;
    const chosen = pickModels(["--model", source ?? firstSource ?? ""], year);
    refuseModelYear(chosen, year);
    const original = resolve(chosen[0]![0]);
    if (!isWorksharedModel(original)) {
      throw new Failed(
        `${source || "the first model of setup"} is not a workshared model on this machine`,
      );
    }
    mkdirSync(folder, { recursive: true });
    const digest = copyHashed(original, startPath);
    row.evidence = folder;
    if (!state.modelCopies.some((m) => m.source === original)) {
      state.modelCopies.push({
        source: original,
        copy: startPath,
        sourceSha256: digest,
        copySha256: digest,
        central: true,
      });
      saveRun(ctx.run, state, ctx.checkout);
    }
  });
  const opened = (await ctx.openModel(`open ${name} detached`, startPath, ["--detach"])) as Record<
    string,
    unknown
  >;
  const openedDoc = (opened.document as Record<string, unknown>) ?? opened;
  const docId = String((openedDoc.key as { id?: string } | undefined)?.id ?? "");
  const saveArgs = [
    "docs",
    "save",
    "--launch",
    ctx.activeSessionId(),
    "--doc-id",
    docId,
    "--mode",
    "save-as",
    "--target",
    centralPath,
    "--save-as-worksets",
  ];
  if (openedDoc.fence) saveArgs.push("--fence-json", JSON.stringify(openedDoc.fence));
  await ctx.sdkCli(`save ${name} as a new central`, saveArgs);
  const paths = Array.from({ length: localsCount }, (_, i) =>
    join(folder, `${name}-local-${i + 1}.rvt`),
  );
  const makeLocalsCs = [
    "using Autodesk.Revit.DB;",
    "using Newtonsoft.Json.Linq;",
    'var central = ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central"));',
    "var links = TransmissionData.ReadTransmissionData(central);",
    "if (links is { IsTransmitted: true }) { links.IsTransmitted = false; TransmissionData.WriteTransmissionData(central, links); }",
    'foreach (var local in (JArray)Input["locals"]!) WorksharingUtils.CreateNewLocal(central, ModelPathUtils.ConvertUserVisiblePathToModelPath(local.ToString()));',
    "Result(new { made = true });",
  ].join("\n");
  await ctx.script(`create locals of ${name}`, makeLocalsCs, await ctx.document(), {
    input: { central: centralPath, locals: paths },
    limit: limitSec,
  });
  const rows: DocumentRow[] = [];
  for (const localPath of paths) {
    const res = (await ctx.openModel(`open ${basename(localPath, ".rvt")}`, localPath)) as Record<
      string,
      unknown
    >;
    const docInfo = (res.document as Record<string, unknown>) ?? res;
    const openedCentral =
      (docInfo.key as { centralPath?: string } | undefined)?.centralPath ??
      (docInfo.centralPath as string | undefined);
    await ctx.check(
      `${basename(localPath, ".rvt")} belongs to this run's central`,
      samePath(openedCentral, centralPath),
      docInfo,
    );
    rows.push(await ctx.document(basename(localPath)));
  }
  return { central: centralPath, locals: rows };
}
