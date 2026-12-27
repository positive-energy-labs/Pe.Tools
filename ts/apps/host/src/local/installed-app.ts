import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

const manifestSchema = z.object({
  payloads: z.array(
    z.object({ type: z.string(), name: z.string(), entry: z.unknown().optional() }),
  ),
});
const entrySchema = z.string().regex(/^(?!.*\.\.)[^\\/:]+$/);

export function isExistingFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

export function installedAppExecutable(installedRoot: string | null, name: string): string {
  if (!installedRoot || !isAbsolute(installedRoot))
    throw Error(`The installed host has no verified installed root for its '${name}' program.`);
  const root = resolve(installedRoot);
  const manifestPath = join(root, "product.payloads.json");
  const { payloads } = readManifest(manifestPath);
  const app = payloads.find((row) => row.type === "VersionedApp" && row.name === name);
  const entry = entrySchema.safeParse(app?.entry);
  if (!entry.success)
    throw Error(`Install manifest '${manifestPath}' has no valid VersionedApp:${name} entry.`);
  const executable = join(root, "bin", name, entry.data);
  if (!isExistingFile(executable))
    throw Error(
      `Installed program not found at '${executable}'. Reinstall Pe.Tools to restore it.`,
    );
  return executable;
}

function readManifest(path: string) {
  try {
    return manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (cause) {
    throw Error(`Install manifest '${path}' is missing or damaged. Reinstall Pe.Tools.`, { cause });
  }
}
