import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  CHECKOUT,
  localInstallRoot,
  mainCheckout,
  MODEL_CATALOG_REL,
  sha256File,
  valueList,
  type InstalledIdentity,
} from "./env.ts";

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

export function catalogFile(checkout = CHECKOUT): string {
  const root =
    process.env.PE_PRIVATE_FIXTURES || join(mainCheckout(checkout), ".private", "fixtures");
  return join(root, MODEL_CATALOG_REL);
}

export function loadModelCatalog(file = catalogFile()): ModelCatalog {
  if (!existsSync(file)) {
    return { defaults: {}, models: [], missing: file };
  }
  return JSON.parse(readFileSync(file, "utf8")) as ModelCatalog;
}

export function localModels(catalog: ModelCatalog): Record<string, ModelCatalogEntry> {
  const out: Record<string, ModelCatalogEntry> = {};
  for (const m of catalog.models) {
    const p = m.path?.value;
    if (p && existsSync(p) && statSync(p).isFile()) {
      out[m.key] = m;
    }
  }
  return out;
}

export function pickModels(
  args: readonly string[],
  year: string,
  catalogOverride?: ModelCatalog,
): [string, string][] {
  const raw = valueList(args, "--model").map((m): [string, string?] => {
    const eq = m.indexOf("=");
    return eq >= 0 ? [m.slice(0, eq), m.slice(eq + 1)] : [m];
  });
  if (raw.length > 0 && raw.every((m) => m[0].toLowerCase().endsWith(".rvt"))) {
    return raw.map(([src, alias]) => [src, alias ?? basename(src)]);
  }
  const catalog = catalogOverride ?? loadModelCatalog();
  const given: [string, string?][] =
    raw.length > 0
      ? raw
      : (() => {
          const def = catalog.defaults[year];
          if (!def) {
            throw new Error(
              `No --model given and no default Revit ${year} model in ${catalog.missing || "the model catalog"}; pass --model ALIAS or --model PATH`,
            );
          }
          return [[def, "A.rvt"]];
        })();
  const local = localModels(catalog);
  return given.map(([spec, alias]) => {
    if (spec.toLowerCase().endsWith(".rvt")) {
      return [spec, alias ?? basename(spec)];
    }
    const found = local[spec];
    if (!found || !found.path.value) {
      const avail = Object.keys(local).sort().join(", ") || "none";
      throw new Error(`No model ${spec} on this machine. It has: ${avail}`);
    }
    return [found.path.value, alias ?? `${spec}.rvt`];
  });
}

export function formatModelList(catalog = loadModelCatalog()): string {
  const local = localModels(catalog);
  const defaults = new Set(Object.values(catalog.defaults));
  const lines: string[] = [];
  for (const key of Object.keys(local).sort()) {
    const m = local[key]!;
    const median = m.openSeconds?.value?.median;
    const def = defaults.has(key) ? "  default" : "";
    lines.push(`${key}  Revit ${m.revitYear.value}  opens in ${median ?? "?"} s${def}`);
  }
  lines.push(
    catalog.missing
      ? `No catalog at ${catalog.missing}`
      : "Contents, links and traps: catalog.md beside the catalog.",
  );
  return lines.join("\n");
}

export function readModelHeader(filePath: string, field: string): string {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return "";
  const needle = Buffer.from(`${field}: `, "utf16le");
  const chunkSize = 1 << 20;
  const overlap = needle.length + 256;
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(chunkSize + overlap);
  let carry = 0;
  try {
    for (;;) {
      const read = readSync(fd, buf, carry, chunkSize, null);
      if (read === 0) break;
      const total = carry + read;
      const idx = buf.subarray(0, total).indexOf(needle);
      if (idx >= 0) {
        const end = Math.min(total, idx + 200);
        const decoded = buf.subarray(idx, end).toString("utf16le");
        const prefix = `${field}: `;
        const after = decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded;
        return after.split(/\r?\n|\0/)[0] ?? "";
      }
      if (total > overlap) {
        buf.copy(buf, 0, total - overlap, total);
        carry = overlap;
      } else {
        carry = total;
      }
    }
  } finally {
    closeSync(fd);
  }
  return "";
}

export function modelYear(filePath: string): string | null {
  const match = /^20\d\d/.exec(readModelHeader(filePath, "Format"));
  return match ? match[0] : null;
}

export function isWorksharedModel(filePath: string): boolean {
  const shared = readModelHeader(filePath, "Worksharing");
  return Boolean(shared) && !shared.startsWith("Not enabled");
}

export function detachArgs(filePath: string): string[] {
  return isWorksharedModel(filePath) ? ["--detach"] : [];
}

export function refuseModelYear(models: readonly [string, string][], year: string): void {
  for (const [src] of models) {
    const saved = modelYear(src);
    if (saved && saved !== year) {
      throw new Error(
        `${src} was saved in Revit ${saved}, and this setup starts Revit ${year}. Pass a ${year} model, or the year it was saved in.`,
      );
    }
  }
}

export function installedAddinManifest(
  year: string,
  installRoot = localInstallRoot(),
  appData?: string,
): string {
  const roaming = appData || process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  const addinsDir = join(roaming, "Autodesk", "Revit", "Addins", year);
  for (const name of ["Pe.App.addin", "PeTools.addin"]) {
    const candidate = join(addinsDir, name);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  if (existsSync(addinsDir)) {
    for (const name of readdirSync(addinsDir).sort()) {
      if (!name.endsWith(".addin")) continue;
      const candidate = join(addinsDir, name);
      const text = readFileSync(candidate, "utf8");
      if (text.includes("Pe.App.dll") || text.includes("PeTools")) return candidate;
    }
  }
  const stagedDir = join(installRoot, "addins", "Pe.App", year);
  if (existsSync(stagedDir)) {
    for (const name of readdirSync(stagedDir).sort()) {
      if (name.endsWith(".addin")) return join(stagedDir, name);
    }
  }
  throw new Error(
    `Missing installed Revit ${year} add-in manifest under ${addinsDir} or ${stagedDir}`,
  );
}

export function installedIdentity(installRoot = localInstallRoot()): InstalledIdentity {
  const manifest = join(installRoot, "product.install.json");
  const data = JSON.parse(readFileSync(manifest, "utf8")) as {
    product?: string;
    vendor?: string;
    version?: string;
    payloads: Array<{ type: string; name: string; entry?: string; entryPath?: string }>;
  };
  if (data.product !== "Pe.Tools" || data.vendor !== "Positive Energy") {
    throw new Error(`Unexpected installed manifest: ${manifest}`);
  }
  const cli = data.payloads.find((p) => p.type === "Cli" && p.name === "pe-revit");
  const host = data.payloads.find((p) => p.type === "VersionedApp" && p.name === "host");
  const pea = data.payloads.find((p) => p.type === "VersionedApp" && p.name === "pea");
  if (!cli || !host || !pea) {
    throw new Error(`Incomplete payloads in installed manifest: ${manifest}`);
  }
  const resolveEntry = (
    entry: { name: string; entry?: string; entryPath?: string },
    defaultDir: string,
    defaultFile: string,
  ): string => {
    const rel = entry.entryPath || `${defaultDir}/${entry.name}/${entry.entry || defaultFile}`;
    return join(installRoot, ...rel.replaceAll("\\", "/").split("/"));
  };
  const paths: Record<string, string> = {
    manifest,
    sdk: resolveEntry(cli, "cli", `${cli.name}.exe`),
    host: resolveEntry(host, "apps", host.entry || "host.exe"),
    pea: resolveEntry(pea, "apps", pea.entry || "pea.exe"),
  };
  for (const cand of [
    join(installRoot, "Pe.Revit.Updater.exe"),
    join(installRoot, "cli", cli.name, "Pe.Revit.Updater.exe"),
  ]) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      paths.updater = cand;
      break;
    }
  }
  const resolvedRoot = resolve(installRoot);
  const sha256: Record<string, string> = {};
  for (const [k, p] of Object.entries(paths)) {
    const rp = resolve(p);
    const rel = relative(resolvedRoot, rp);
    if (!existsSync(rp) || !statSync(rp).isFile() || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Missing or noncanonical installed payload: ${p}`);
    }
    sha256[k] = sha256File(rp);
  }
  return {
    root: installRoot,
    version: data.version ?? null,
    manifest: paths.manifest!,
    sdk: paths.sdk!,
    host: paths.host!,
    pea: paths.pea!,
    ...(paths.updater ? { updater: paths.updater } : {}),
    sha256,
  };
}
