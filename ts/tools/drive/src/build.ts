import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ADDIN, CHECKOUT, git, NOT_BUILT, sha256File } from "./env.ts";
import { Failed } from "./fleet.ts";

export interface BuildReceipt {
  commit: string;
  madeFrom: Record<string, unknown>;
  outputs: Record<string, string | [number, number]>;
}

export function sourceDigest(without: readonly string[] = [], cwd = CHECKOUT): string {
  const pathSpecs = ["--", ".", ...without.map((p) => `:!${p}`)];
  const digest = createHash("sha256");
  for (const part of [
    ["ls-files", "-s"],
    ["diff", "HEAD"],
  ]) {
    digest.update(git([...part, ...pathSpecs], cwd));
    digest.update("\0");
  }
  const untracked = git(["ls-files", "--others", "--exclude-standard", ...pathSpecs], cwd)
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  for (const rel of untracked) {
    const full = join(cwd, rel);
    if (existsSync(full) && statSync(full).isFile()) {
      digest.update(`${rel}\0${sha256File(full)}\0`);
    }
  }
  return digest.digest("hex");
}

export function buildReceiptPath(kind: "host" | "addin", checkout = CHECKOUT): string {
  return join(checkout, ".artifacts", "accept", `${kind}-build.json`);
}

export function alreadyBuilt(
  kind: "host" | "addin",
  madeFrom: Record<string, unknown>,
  outputs: Record<string, unknown>,
  checkout = CHECKOUT,
): boolean {
  if (Object.keys(outputs).length === 0) return false;
  try {
    const last = JSON.parse(readFileSync(buildReceiptPath(kind, checkout), "utf8")) as BuildReceipt;
    const same =
      JSON.stringify(last.madeFrom) === JSON.stringify(madeFrom) &&
      JSON.stringify(last.outputs) === JSON.stringify(outputs);
    if (same) {
      process.stdout.write(
        `Reusing the ${kind} build of ${last.commit.slice(0, 9)}: its sources and outputs are unchanged\n`,
      );
    }
    return same;
  } catch {
    return false;
  }
}

export function recordBuild(
  kind: "host" | "addin",
  madeFrom: Record<string, unknown>,
  outputs: Record<string, string | [number, number]>,
  checkout = CHECKOUT,
  commit?: string,
): void {
  const receipt = buildReceiptPath(kind, checkout);
  mkdirSync(dirname(receipt), { recursive: true });
  const pending = `${receipt}.${process.pid}.tmp`;
  const payload: BuildReceipt = {
    commit: commit ?? git(["rev-parse", "HEAD"], checkout),
    madeFrom,
    outputs,
  };
  writeFileSync(pending, JSON.stringify(payload), "utf8");
  renameSync(pending, receipt);
}

export function revitRuntimeArgs(year: string, programFiles = process.env.ProgramFiles): string[] {
  if (!programFiles) return [];
  const config = join(programFiles, "Autodesk", `Revit ${year}`, "RevitNET.runtimeconfig.json");
  if (!existsSync(config) || !statSync(config).isFile()) return [];
  const text = readFileSync(config, "utf8").replace(/^\uFEFF/, "");
  const parsed = JSON.parse(text) as { runtimeOptions?: { tfm?: string } };
  const tfm = parsed.runtimeOptions?.tfm;
  return tfm ? [`-p:PeRevitClr=${tfm}`] : [];
}

export function addinBuildArgs(
  year: string,
  configuration?: string | null,
  programFiles = process.env.ProgramFiles,
): string[] {
  const config = configuration || `Debug.R${String(Number(year) % 100).padStart(2, "0")}`;
  return ["-c", config, ...revitRuntimeArgs(year, programFiles)];
}

export function clearBuildStamps(binConfigDir: string): void {
  if (!existsSync(binConfigDir)) return;
  for (const entry of readdirSync(binConfigDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const stamp = join(binConfigDir, entry.name, "Pe.BuildStamp.txt");
    if (existsSync(stamp)) unlinkSync(stamp);
  }
}

export function readBuildStamps(binConfigDir: string): string[] {
  if (!existsSync(binConfigDir)) return [];
  const stamps = new Set<string>();
  for (const entry of readdirSync(binConfigDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const stamp = join(binConfigDir, entry.name, "Pe.BuildStamp.txt");
    if (existsSync(stamp) && statSync(stamp).isFile()) {
      const value = readFileSync(stamp, "utf8")
        .replace(/^\uFEFF/, "")
        .trim();
      if (value) stamps.add(value);
    }
  }
  return [...stamps].sort();
}

export function addinNotBuiltHere(
  built: readonly string[],
  sessions: readonly { buildStamp?: string | null }[],
): string | null {
  const loaded = [...new Set(sessions.map((s) => String(s.buildStamp ?? null)))].sort();
  const said = `Revit loaded add-in build ${loaded.join(", ")}; this run built ${built.join(", ")}`;
  process.stdout.write(`add-in build: ${said}\n`);
  const allowed = new Set(built);
  return loaded.every((s) => allowed.has(s)) ? null : said;
}

function runSyncCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  envOverrides?: NodeJS.ProcessEnv,
): number {
  const res = spawnSync(cmd, [...args], {
    cwd,
    env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
    stdio: "inherit",
    shell: process.platform === "win32" && cmd === "pnpm",
  });
  return res.status ?? 1;
}

export function buildHost(
  web: boolean,
  t3Dir: string | null,
  opts?: {
    reuse?: boolean;
    forbidFreshWeb?: string | null;
    addin?: readonly string[] | null;
    checkout?: string;
  },
): void {
  const checkout = opts?.checkout ?? CHECKOUT;
  const outputs = (wantWeb: boolean): Record<string, string> => {
    const paths = [
      "packages/ui/dist/pe-ui.css",
      "packages/ui/dist/pe-ui.js",
      ...(wantWeb
        ? ["apps/host/dist/pe-plugin.mjs", "apps/web/dist/client/pe-web-build.json"]
        : []),
    ];
    const found: Record<string, string> = {};
    for (const rel of paths) {
      const full = join(checkout, "ts", rel);
      if (!existsSync(full) || !statSync(full).isFile()) return {};
      found[rel] = sha256File(full);
    }
    return found;
  };
  const madeFrom = (wantWeb: boolean): Record<string, unknown> => ({
    source: sourceDigest(NOT_BUILT, checkout),
    web: wantWeb,
    t3Dir: String(t3Dir || process.env.T3CODE_PE_DIR || ""),
  });
  if (
    opts?.reuse &&
    existsSync(join(checkout, "ts", "node_modules")) &&
    (web ? [true] : [false, true]).some((kind) =>
      alreadyBuilt("host", madeFrom(kind), outputs(kind), checkout),
    )
  ) {
    return;
  }
  if (web && opts?.forbidFreshWeb) {
    throw new Failed(opts.forbidFreshWeb);
  }
  const receipt = buildReceiptPath("host", checkout);
  if (existsSync(receipt)) unlinkSync(receipt);
  const stageCode = runSyncCommand(
    "python",
    [join(checkout, "tools", "workstation.py"), "stage-npm-client"],
    checkout,
  );
  if (stageCode !== 0) {
    throw new Failed(
      `Staging the SDK client this checkout pins failed with exit ${stageCode}; setup did not acquire resources.`,
    );
  }
  const installCode = runSyncCommand(
    "pnpm",
    ["install", "--frozen-lockfile", "--prefer-offline"],
    join(checkout, "ts"),
  );
  if (installCode !== 0) {
    throw new Failed(
      `Frozen workspace install failed with exit ${installCode}; setup did not acquire resources.`,
    );
  }
  const began = madeFrom(web);
  const catalogCode = runSyncCommand(
    "node",
    ["packages/host-contracts/scripts/ops-catalog-hash.ts"],
    join(checkout, "ts"),
    opts?.addin ? { PE_ADDIN_BUILD: opts.addin.join(" ") } : undefined,
  );
  if (catalogCode !== 0) {
    throw new Failed("Host operation catalog preparation failed before launch.");
  }
  if (runSyncCommand("pnpm", ["--filter", "@pe/ui", "build"], join(checkout, "ts")) !== 0) {
    throw new Failed("Page UI build failed; setup did not acquire resources.");
  }
  if (!t3Dir && !process.env.T3CODE_PE_DIR) {
    const t3Code = runSyncCommand(
      "node",
      ["scripts/stage-t3-runtime.mjs", "--cache"],
      join(checkout, "ts", "apps", "host"),
    );
    if (t3Code !== 0) {
      throw new Failed("Pinned T3 runtime preparation failed; setup did not acquire resources.");
    }
  }
  if (web) {
    if (
      runSyncCommand("pnpm", ["--filter", "@pe/host", "build:plugin"], join(checkout, "ts")) !== 0
    ) {
      throw new Failed("Pe plugin build failed; setup did not acquire resources.");
    }
    if (
      runSyncCommand("pnpm", ["--filter", "@pe/web", "build"], join(checkout, "ts"), {
        PE_WEB_CHECKOUT_HOST: "1",
      }) !== 0
    ) {
      throw new Failed("Pe web build failed; setup did not acquire resources.");
    }
  }
  const built = outputs(web);
  if (Object.keys(built).length > 0 && JSON.stringify(madeFrom(web)) === JSON.stringify(began)) {
    recordBuild("host", began, built, checkout);
  }
}

function walkOutputStats(folder: string): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  if (!existsSync(folder)) return out;
  const stack = [folder];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const st = statSync(full);
        const rel = full.slice(folder.length + 1).replaceAll("\\", "/");
        out[rel] = [st.size, Math.trunc(st.mtimeMs * 1_000_000)];
      }
    }
  }
  return out;
}

export function buildAddin(
  year: string,
  configuration?: string | null,
  checkout = CHECKOUT,
): string[] {
  const buildArgs = addinBuildArgs(year, configuration);
  const config = buildArgs[1]!;
  const binFolder = join(checkout, dirname(ADDIN), "bin", config);
  const madeFrom = (): Record<string, unknown> => ({
    source: sourceDigest([...NOT_BUILT, "ts"], checkout),
    build: buildArgs,
  });
  const began = madeFrom();
  const cachedOutputs = walkOutputStats(binFolder);
  if (alreadyBuilt("addin", began, cachedOutputs, checkout)) {
    const existingStamps = readBuildStamps(binFolder);
    if (existingStamps.length > 0) return existingStamps;
  }
  const receipt = buildReceiptPath("addin", checkout);
  if (existsSync(receipt)) unlinkSync(receipt);
  clearBuildStamps(binFolder);
  const withSdk = [join(checkout, "tools", "workstation.py"), "with-sdk-source", "--", "dotnet"];
  const restoreCode = runSyncCommand("python", [...withSdk, "tool", "restore"], checkout);
  if (restoreCode !== 0) {
    throw new Failed(
      `Restoring the pe-revit tool this checkout pins failed with exit ${restoreCode}; setup did not acquire resources.`,
    );
  }
  const buildCode = runSyncCommand("python", [...withSdk, "build", ADDIN, ...buildArgs], checkout);
  if (buildCode !== 0) {
    throw new Failed(
      `Building ${ADDIN} for ${config} failed with exit ${buildCode}; setup did not acquire resources.`,
    );
  }
  const builtStamps = readBuildStamps(binFolder);
  if (builtStamps.length === 0) {
    throw new Failed(
      `Building ${ADDIN} left no Pe.BuildStamp.txt under ${binFolder}, so nothing could tell which build Revit loads.`,
    );
  }
  const outputs = walkOutputStats(binFolder);
  if (Object.keys(outputs).length > 0 && JSON.stringify(madeFrom()) === JSON.stringify(began)) {
    recordBuild("addin", began, outputs, checkout);
  }
  return builtStamps;
}
