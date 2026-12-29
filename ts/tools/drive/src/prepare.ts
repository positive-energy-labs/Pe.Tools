import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ADDIN,
  CHECKOUT,
  git,
  localInstallRoot,
  mainCheckout,
  NOT_BUILT,
  sha256File,
  valueList,
  walkFileStats,
  type InstalledIdentity,
} from "./env.ts";
import { Failed } from "./fleet.ts";

export interface ModelCatalogEntry {
  key: string;
  path: { value: string | null };
  revitYear: { value: number | string | null };
  openSeconds?: { value: { median?: number } | null };
}

export interface ModelCatalog {
  defaults: Record<string, string>;
  models: ModelCatalogEntry[];
  missing?: string;
}

const catalogFile = (checkout = CHECKOUT) =>
  join(
    process.env.PE_PRIVATE_FIXTURES || join(mainCheckout(checkout), ".private", "fixtures"),
    "models",
    "catalog.json",
  );
export const loadModelCatalog = (file = catalogFile()): ModelCatalog =>
  existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as ModelCatalog)
    : { defaults: {}, models: [], missing: file };
export const localModels = (catalog: ModelCatalog): Record<string, ModelCatalogEntry> =>
  Object.fromEntries(
    catalog.models
      .filter((m) => m.path?.value && existsSync(m.path.value) && statSync(m.path.value).isFile())
      .map((m) => [m.key, m]),
  );

export function pickModels(
  args: readonly string[],
  year: string,
  catalogOverride?: ModelCatalog,
): [string, string][] {
  const raw = valueList(args, "--model").map((m): [string, string?] =>
    m.includes("=") ? [m.slice(0, m.indexOf("=")), m.slice(m.indexOf("=") + 1)] : [m],
  );
  if (raw.length > 0 && raw.every(([s]) => s.toLowerCase().endsWith(".rvt")))
    return raw.map(([s, a]) => [s, a ?? basename(s)]);
  const catalog = catalogOverride ?? loadModelCatalog();
  const given: [string, string?][] =
    raw.length > 0
      ? raw
      : catalog.defaults[year]
        ? [[catalog.defaults[year]!, "A.rvt"]]
        : (() => {
            throw new Error(
              `No --model given and no default Revit ${year} model in ${catalog.missing || "the model catalog"}`,
            );
          })();
  const local = localModels(catalog);
  return given.map(([spec, alias]) => {
    if (spec.toLowerCase().endsWith(".rvt")) return [spec, alias ?? basename(spec)];
    const found = local[spec];
    if (!found?.path.value)
      throw new Error(
        `No model ${spec} on this machine. It has: ${Object.keys(local).sort().join(", ") || "none"}`,
      );
    return [found.path.value, alias ?? `${spec}.rvt`];
  });
}

export function formatModelList(catalog = loadModelCatalog()): string {
  const local = localModels(catalog);
  const defaults = new Set(Object.values(catalog.defaults));
  return [
    ...Object.keys(local)
      .sort()
      .map(
        (k) =>
          `${k}  Revit ${local[k]!.revitYear.value}  opens in ${local[k]!.openSeconds?.value?.median ?? "?"} s${defaults.has(k) ? "  default" : ""}`,
      ),
    catalog.missing
      ? `No catalog at ${catalog.missing}`
      : "Contents, links and traps: catalog.md beside the catalog.",
  ].join("\n");
}

export function readModelHeader(filePath: string, field: string): string {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return "";
  const needle = Buffer.from(`${field}: `, "utf16le");
  const chunk = 1 << 20;
  const overlap = needle.length + 256;
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(chunk + overlap);
  let carry = 0;
  try {
    for (
      let read = readSync(fd, buf, 0, chunk, null);
      read > 0;
      read = readSync(fd, buf, carry, chunk, null)
    ) {
      const total = carry + read;
      const idx = buf.subarray(0, total).indexOf(needle);
      if (idx >= 0) {
        const decoded = buf.subarray(idx, Math.min(total, idx + 200)).toString("utf16le");
        return (
          (decoded.startsWith(`${field}: `) ? decoded.slice(field.length + 2) : decoded).split(
            /\r?\n|\0/,
          )[0] ?? ""
        );
      }
      carry = total > overlap ? (buf.copy(buf, 0, total - overlap, total), overlap) : total;
    }
  } finally {
    closeSync(fd);
  }
  return "";
}

export const modelYear = (filePath: string): string | null =>
  /^20\d\d/.exec(readModelHeader(filePath, "Format"))?.[0] ?? null;
export const isWorksharedModel = (filePath: string): boolean => {
  const s = readModelHeader(filePath, "Worksharing");
  return Boolean(s) && !s.startsWith("Not enabled");
};
export const detachArgs = (filePath: string): string[] =>
  isWorksharedModel(filePath) ? ["--detach"] : [];
export function refuseModelYear(models: readonly [string, string][], year: string): void {
  for (const [src] of models) {
    const saved = modelYear(src);
    if (saved && saved !== year)
      throw new Error(`${src} was saved in Revit ${saved}, and this setup starts Revit ${year}.`);
  }
}

export function installedAddinManifest(
  year: string,
  installRoot = localInstallRoot(),
  appData?: string,
): string {
  const dir = join(
    appData || process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
    "Autodesk",
    "Revit",
    "Addins",
    year,
  );
  for (const name of ["Pe.App.addin", "PeTools.addin"]) {
    const c = join(dir, name);
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  const found = existsSync(dir)
    ? readdirSync(dir)
        .sort()
        .find(
          (n) =>
            n.endsWith(".addin") && /Pe\.App\.dll|PeTools/.test(readFileSync(join(dir, n), "utf8")),
        )
    : undefined;
  if (found) return join(dir, found);
  const staged = join(installRoot, "addins", "Pe.App", year);
  const sFound = existsSync(staged)
    ? readdirSync(staged)
        .sort()
        .find((n) => n.endsWith(".addin"))
    : undefined;
  if (sFound) return join(staged, sFound);
  throw new Error(`Missing installed Revit ${year} add-in manifest under ${dir} or ${staged}`);
}

export function installedIdentity(installRoot = localInstallRoot()): InstalledIdentity {
  const manifest = join(installRoot, "product.install.json");
  const data = JSON.parse(readFileSync(manifest, "utf8")) as {
    product?: string;
    vendor?: string;
    version?: string;
    payloads: Array<{ type: string; name: string; entry?: string; entryPath?: string }>;
  };
  if (data.product !== "Pe.Tools" || data.vendor !== "Positive Energy")
    throw new Error(`Unexpected installed manifest: ${manifest}`);
  const get = (t: string, n: string, dir: string, fb: string) => {
    const e = data.payloads.find((p) => p.type === t && p.name === n);
    if (!e) throw new Error(`Missing ${n} payload in ${manifest}`);
    return join(
      installRoot,
      ...(e.entryPath || `${dir}/${e.name}/${e.entry || fb}`).replaceAll("\\", "/").split("/"),
    );
  };
  const paths: Record<string, string> = {
    manifest,
    sdk: get("Cli", "pe-revit", "cli", "pe-revit.exe"),
    host: get("VersionedApp", "host", "apps", "host.exe"),
    pea: get("VersionedApp", "pea", "apps", "pea.exe"),
  };
  const updater = [
    join(installRoot, "Pe.Revit.Updater.exe"),
    join(installRoot, "cli", "pe-revit", "Pe.Revit.Updater.exe"),
  ].find((c) => existsSync(c) && statSync(c).isFile());
  if (updater) paths.updater = updater;
  const root = resolve(installRoot);
  const sha256: Record<string, string> = {};
  for (const [k, p] of Object.entries(paths)) {
    const rp = resolve(p);
    const rel = relative(root, rp);
    if (!existsSync(rp) || !statSync(rp).isFile() || rel.startsWith("..") || isAbsolute(rel))
      throw new Error(`Invalid installed payload: ${p}`);
    sha256[k] = sha256File(rp);
  }
  return {
    root: installRoot,
    version: data.version ?? null,
    manifest: paths.manifest!,
    sdk: paths.sdk!,
    host: paths.host!,
    pea: paths.pea!,
    ...(updater ? { updater } : {}),
    sha256,
  };
}

export function sourceDigest(without: readonly string[] = [], cwd = CHECKOUT): string {
  const specs = ["--", ".", ...without.map((p) => `:!${p}`)];
  const digest = createHash("sha256");
  for (const part of [
    ["ls-files", "-s"],
    ["diff", "HEAD"],
  ]) {
    digest.update(git([...part, ...specs], cwd));
    digest.update("\0");
  }
  for (const rel of git(["ls-files", "--others", "--exclude-standard", ...specs], cwd)
    .split(/\r?\n/)
    .filter(Boolean)
    .sort()) {
    const full = join(cwd, rel);
    if (existsSync(full) && statSync(full).isFile()) digest.update(`${rel}\0${sha256File(full)}\0`);
  }
  return digest.digest("hex");
}

const receiptPath = (kind: "host" | "addin", checkout = CHECKOUT) =>
  join(checkout, ".artifacts", "accept", `${kind}-build.json`);

export function alreadyBuilt(
  kind: "host" | "addin",
  madeFrom: Record<string, unknown>,
  outputs: Record<string, unknown>,
  checkout = CHECKOUT,
): boolean {
  if (Object.keys(outputs).length === 0) return false;
  try {
    const last = JSON.parse(readFileSync(receiptPath(kind, checkout), "utf8")) as {
      commit: string;
      madeFrom: Record<string, unknown>;
      outputs: Record<string, unknown>;
    };
    const same =
      isDeepStrictEqual(last.madeFrom, madeFrom) && isDeepStrictEqual(last.outputs, outputs);
    if (same)
      process.stdout.write(
        `Reusing the ${kind} build of ${last.commit.slice(0, 9)}: its sources and outputs are unchanged\n`,
      );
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
  const receipt = receiptPath(kind, checkout);
  mkdirSync(dirname(receipt), { recursive: true });
  const pending = `${receipt}.${process.pid}.tmp`;
  writeFileSync(
    pending,
    JSON.stringify({ commit: commit ?? git(["rev-parse", "HEAD"], checkout), madeFrom, outputs }),
    "utf8",
  );
  renameSync(pending, receipt);
}

export function revitRuntimeArgs(year: string, programFiles = process.env.ProgramFiles): string[] {
  if (!programFiles) return [];
  const cfg = join(programFiles, "Autodesk", `Revit ${year}`, "RevitNET.runtimeconfig.json");
  if (!existsSync(cfg) || !statSync(cfg).isFile()) return [];
  const tfm = (
    JSON.parse(readFileSync(cfg, "utf8").replace(/^\uFEFF/, "")) as {
      runtimeOptions?: { tfm?: string };
    }
  ).runtimeOptions?.tfm;
  return tfm ? [`-p:PeRevitClr=${tfm}`] : [];
}

export const addinBuildArgs = (
  year: string,
  configuration?: string | null,
  programFiles = process.env.ProgramFiles,
): string[] => [
  "-c",
  configuration || `Debug.R${String(Number(year) % 100).padStart(2, "0")}`,
  ...revitRuntimeArgs(year, programFiles),
];

const stampFiles = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(dir, e.name, "Pe.BuildStamp.txt"))
        .filter((p) => existsSync(p) && statSync(p).isFile())
    : [];

export const clearBuildStamps = (dir: string): void => {
  for (const s of stampFiles(dir)) unlinkSync(s);
};
export const readBuildStamps = (dir: string): string[] =>
  [
    ...new Set(
      stampFiles(dir)
        .map((p) =>
          readFileSync(p, "utf8")
            .replace(/^\uFEFF/, "")
            .trim(),
        )
        .filter(Boolean),
    ),
  ].sort();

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

function runSyncOrFail(
  cmd: string,
  args: readonly string[],
  cwd: string,
  label: string,
  env?: NodeJS.ProcessEnv,
): void {
  const res = spawnSync(cmd, [...args], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdio: "inherit",
    shell: process.platform === "win32" && cmd === "pnpm",
  });
  if ((res.status ?? 1) !== 0) throw new Failed(`${label} failed (exit ${res.status ?? 1}).`);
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
  const outputs = (w: boolean): Record<string, string> => {
    const rels = [
      "packages/ui/dist/pe-ui.css",
      "packages/ui/dist/pe-ui.js",
      ...(w ? ["apps/host/dist/pe-plugin.mjs", "apps/web/dist/client/pe-web-build.json"] : []),
    ];
    const found: Record<string, string> = {};
    for (const rel of rels) {
      const full = join(checkout, "ts", rel);
      if (!existsSync(full) || !statSync(full).isFile()) return {};
      found[rel] = sha256File(full);
    }
    return found;
  };
  const madeFrom = (w: boolean) => ({
    source: sourceDigest(NOT_BUILT, checkout),
    web: w,
    t3Dir: String(t3Dir || process.env.T3CODE_PE_DIR || ""),
  });
  if (
    opts?.reuse &&
    existsSync(join(checkout, "ts", "node_modules")) &&
    (web ? [true] : [false, true]).some((k) =>
      alreadyBuilt("host", madeFrom(k), outputs(k), checkout),
    )
  )
    return;
  if (web && opts?.forbidFreshWeb) throw new Failed(opts.forbidFreshWeb);
  if (existsSync(receiptPath("host", checkout))) unlinkSync(receiptPath("host", checkout));
  const tsDir = join(checkout, "ts");
  runSyncOrFail(
    "python",
    [join(checkout, "tools", "workstation.py"), "stage-npm-client"],
    checkout,
    "Staging SDK client",
  );
  runSyncOrFail(
    "pnpm",
    ["install", "--frozen-lockfile", "--prefer-offline"],
    tsDir,
    "Frozen workspace install",
  );
  const began = madeFrom(web);
  runSyncOrFail(
    "node",
    ["packages/host-contracts/scripts/ops-catalog-hash.ts"],
    tsDir,
    "Host operation catalog",
    opts?.addin ? { PE_ADDIN_BUILD: opts.addin.join(" ") } : undefined,
  );
  runSyncOrFail("pnpm", ["--filter", "@pe/ui", "build"], tsDir, "Page UI build");
  if (!t3Dir && !process.env.T3CODE_PE_DIR)
    runSyncOrFail(
      "node",
      ["scripts/stage-t3-runtime.mjs", "--cache"],
      join(tsDir, "apps", "host"),
      "Pinned T3 runtime",
    );
  if (web) {
    runSyncOrFail("pnpm", ["--filter", "@pe/host", "build:plugin"], tsDir, "Pe plugin build");
    runSyncOrFail("pnpm", ["--filter", "@pe/web", "build"], tsDir, "Pe web build", {
      PE_WEB_CHECKOUT_HOST: "1",
    });
  }
  const built = outputs(web);
  if (Object.keys(built).length > 0 && isDeepStrictEqual(madeFrom(web), began))
    recordBuild("host", began, built, checkout);
}

export function buildAddin(
  year: string,
  configuration?: string | null,
  checkout = CHECKOUT,
): string[] {
  const buildArgs = addinBuildArgs(year, configuration);
  const binFolder = join(checkout, dirname(ADDIN), "bin", buildArgs[1]!);
  const madeFrom = () => ({
    source: sourceDigest([...NOT_BUILT, "ts"], checkout),
    build: buildArgs,
  });
  const began = madeFrom();
  if (alreadyBuilt("addin", began, walkFileStats([binFolder], binFolder), checkout)) {
    const existing = readBuildStamps(binFolder);
    if (existing.length > 0) return existing;
  }
  if (existsSync(receiptPath("addin", checkout))) unlinkSync(receiptPath("addin", checkout));
  clearBuildStamps(binFolder);
  const withSdk = [join(checkout, "tools", "workstation.py"), "with-sdk-source", "--", "dotnet"];
  runSyncOrFail("python", [...withSdk, "tool", "restore"], checkout, "Restoring pe-revit");
  runSyncOrFail(
    "python",
    [...withSdk, "build", ADDIN, ...buildArgs],
    checkout,
    `Building ${ADDIN} (${buildArgs[1]!})`,
  );
  const builtStamps = readBuildStamps(binFolder);
  if (builtStamps.length === 0)
    throw new Failed(`Building ${ADDIN} left no Pe.BuildStamp.txt under ${binFolder}.`);
  const outputs = walkFileStats([binFolder], binFolder);
  if (Object.keys(outputs).length > 0 && isDeepStrictEqual(madeFrom(), began))
    recordBuild("addin", began, outputs, checkout);
  return builtStamps;
}
