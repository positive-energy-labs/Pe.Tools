import { productPathNames } from "@pe/host-contracts/contracts";
import { containsPath } from "@pe/host-contracts/node/service-identity";
import type { ServeSessionProductSpec } from "@pe/revit-client/operator-protocol";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { checkoutLayout, type DesktopHostConfigValue } from "../desktop-config.ts";

const PE_TOOLS_PRODUCT_ID = "Pe.Tools" as const;
const PE_TOOLS_PRODUCT_SLUG = "PeTools" as const;
const DEFAULT_ADDIN_NAME = "Pe.App" as const;

const manifestSchema = z.object({
  payloads: z.array(
    z.object({
      type: z.string(),
      name: z.string(),
      entry: z.unknown().optional(),
      entryPath: z.unknown().optional(),
      revitYears: z.array(z.number().int()).optional(),
    }),
  ),
});

const safeRelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.includes("\\") &&
      !value.includes(":") &&
      !value.startsWith("/") &&
      value
        .split("/")
        .every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
  );

const safeSegmentSchema = z.string().regex(/^(?!.*\.\.)[^\\/:]+$/);

export function isExistingFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

export function installedAppExecutable(installedRoot: string | null, name: string): string {
  if (!installedRoot || !isAbsolute(installedRoot))
    throw Error(`The installed host has no verified installed root for its '${name}' program.`);
  const root = resolve(installedRoot);
  const manifestPath = join(root, productPathNames.installManifestFileName);
  const { payloads } = readManifest(manifestPath);
  const app = payloads.find((row) => row.type === "VersionedApp" && row.name === name);
  const appDir = resolve(root, "apps", name);
  const executable = resolveVersionedAppPath(root, appDir, app, manifestPath, name);
  if (!isExistingFile(executable))
    throw Error(
      `Installed program not found at '${executable}'. Reinstall Pe.Tools to restore it.`,
    );
  return executable;
}

export function resolveSessionLaunchSpec(
  config: Pick<DesktopHostConfigValue, "lane" | "sourceRoot" | "installedRoot" | "rootPath">,
  year: number,
): {
  readonly projectPaths?: string[];
  readonly products?: ServeSessionProductSpec[];
} {
  if (config.lane === "dev") {
    return config.sourceRoot
      ? {
          projectPaths: [join(config.sourceRoot, checkoutLayout.dotnet, "Pe.App", "Pe.App.csproj")],
        }
      : {};
  }
  const addinName = resolveInstalledAddinName(config.installedRoot ?? config.rootPath);
  const appData = process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
  const sourceAddinPath = join(
    appData,
    "Autodesk",
    "Revit",
    "Addins",
    String(year),
    `${addinName}.addin`,
  );
  return {
    products: [
      {
        productId: PE_TOOLS_PRODUCT_ID,
        productSlug: PE_TOOLS_PRODUCT_SLUG,
        sourceAddinPath,
      },
    ],
  };
}

function resolveVersionedAppPath(
  root: string,
  appDir: string,
  app: { readonly entry?: unknown; readonly entryPath?: unknown } | undefined,
  manifestPath: string,
  name: string,
): string {
  if (app?.entryPath !== undefined && app.entryPath !== null) {
    const entryPath = safeRelativePathSchema.safeParse(app.entryPath);
    if (!entryPath.success)
      throw Error(`Install manifest '${manifestPath}' has no valid VersionedApp:${name} entry.`);
    const resolved = resolve(root, entryPath.data);
    if (!containsPath(appDir, resolved))
      throw Error(`Install manifest '${manifestPath}' has no valid VersionedApp:${name} entry.`);
    return resolved;
  }
  const entry = safeRelativePathSchema.safeParse(app?.entry);
  if (!entry.success)
    throw Error(`Install manifest '${manifestPath}' has no valid VersionedApp:${name} entry.`);
  const resolved = resolve(appDir, entry.data);
  if (!containsPath(appDir, resolved))
    throw Error(`Install manifest '${manifestPath}' has no valid VersionedApp:${name} entry.`);
  return resolved;
}

function resolveInstalledAddinName(installedRoot: string | null): string {
  if (!installedRoot) return DEFAULT_ADDIN_NAME;
  const manifestPath = join(resolve(installedRoot), productPathNames.installManifestFileName);
  if (!existsSync(manifestPath)) return DEFAULT_ADDIN_NAME;
  try {
    const { payloads } = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    const addin = payloads.find((row) => row.type === "VersionedAddin");
    const parsed = safeSegmentSchema.safeParse(addin?.name);
    return parsed.success ? parsed.data : DEFAULT_ADDIN_NAME;
  } catch {
    return DEFAULT_ADDIN_NAME;
  }
}

function readManifest(path: string) {
  try {
    return manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (cause) {
    throw Error(`Install manifest '${path}' is missing or damaged. Reinstall Pe.Tools.`, { cause });
  }
}
