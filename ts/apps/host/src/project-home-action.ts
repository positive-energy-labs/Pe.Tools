import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import {
  acceptProjectHomeAsync,
  portableProjectPath,
  projectHomeRefusalText,
  sharedDriveRootOf,
} from "@pe/host-contracts/node/product-paths";
import { contentFirmHome, contentRootsReady } from "./content-roots.ts";

export const projectHomeOperation = "project.home.set";

export const projectFolderSchema = z.strictObject({ pointer: z.string() });
type ProjectFolder = z.infer<typeof projectFolderSchema>;

/**
 * Resolve the actual project directory before sealing its pointer into an action. The pointer
 * alone makes it a project home (ADR 0064); nothing is written into the folder. Admission runs the
 * readers' rule (`acceptProjectHome`), so a refused folder never reaches the native pointer write.
 */
export async function bindProjectFolder(path: string): Promise<ProjectFolder> {
  await contentRootsReady();
  const firm = contentFirmHome().root;
  const base = sharedDriveRootOf(firm);
  if (!firm || !base)
    throw Error("Set your firm home in Settings before choosing a project folder.");
  if (!path.trim() || (!isAbsolute(path) && (path.includes(":") || /^[\\/]/.test(path))))
    throw Error("Choose a project folder under the shared drive root.");
  const shared = await realpath(base);
  const selected = isAbsolute(path) ? path : resolve(base, path);
  const project = await realpath(selected).catch(() => null);
  const pointer = project && portableProjectPath(shared, project);
  if (!pointer) throw Error("Choose an existing project folder under the shared drive root.");
  const accepted = await acceptProjectHomeAsync(pointer, firm);
  if (accepted.kind === "refused") throw Error(projectHomeRefusalText(accepted.reason, pointer));
  return { pointer };
}
