import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";

type ProductManifest = {
  years?: string[];
  legacy?: string[];
  payloads?: { type: string; name: string }[];
};
export type AddinRoots = { user: string; machine: string; programFiles: string[] };

function foreignAddins(manifest: ProductManifest, roots: AddinRoots) {
  const addin = manifest.payloads?.find((p) => p.type === "VersionedAddin")?.name;
  const named = (scope: string) =>
    (manifest.legacy ?? []).flatMap((spec) => {
      const m = /^(addins|allusersaddins):\*\/([^/]+)$/.exec(spec);
      return m?.[1] === scope ? [m[2]!] : [];
    });
  const own = addin ? [addin] : [];
  const years = new Set<string>();
  let count = 0;
  for (const year of manifest.years ?? []) {
    const ownDir = addin ? join(roots.user, year, addin) : null;
    const candidates = new Set([
      ...[...named("addins"), ...own, ...own.map((n) => `00-${n}`)].map((n) =>
        join(roots.user, year, `${n}.addin`),
      ),
      ...[...named("allusersaddins"), ...own].flatMap((n) => [
        join(roots.machine, year, `${n}.addin`),
        ...roots.programFiles.map((root) => join(root, `Revit ${year}`, "AddIns", `${n}.addin`)),
      ]),
    ]);
    for (const path of candidates) {
      if (!existsSync(path)) continue;
      const assembly = /<Assembly>\s*([^<]+?)\s*<\/Assembly>/i.exec(
        readFileSync(path, "utf8"),
      )?.[1];
      const target = assembly ? resolve(dirname(path), assembly).toLowerCase() : "";
      if (
        ownDir &&
        path === `${ownDir}.addin` &&
        target.startsWith(`${ownDir}${sep}`.toLowerCase())
      )
        continue;
      count++;
      years.add(year);
    }
  }
  return { foreignAddinCount: count, foreignAddinYears: [...years] };
}

export function installedForeignAddins(
  config: Pick<DesktopHostConfigValue, "rootPath"> = resolveDesktopHostConfig(),
) {
  try {
    const manifest = JSON.parse(
      readFileSync(join(config.rootPath, "product.payloads.json"), "utf8"),
    ) as ProductManifest;
    const env = process.env;
    return foreignAddins(manifest, {
      user: join(env.APPDATA ?? "", "Autodesk", "Revit", "Addins"),
      machine: join(env.ProgramData ?? "C:\\ProgramData", "Autodesk", "Revit", "Addins"),
      programFiles: [env.ProgramFiles, env["ProgramFiles(x86)"]].flatMap((root) =>
        root ? [join(root, "Autodesk")] : [],
      ),
    });
  } catch {
    return {};
  }
}
