import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { productIdentity } from "@pe/host-contracts/contracts";
import { portableProjectPath, sharedDriveRootOf } from "@pe/host-contracts/product-paths";
import { contentFirmHome, contentRootsReady } from "./content-roots.ts";

export const projectHomeOperation = "project.home.set";

export const projectFolderSchema = z.strictObject({ pointer: z.string() });
type ProjectFolder = z.infer<typeof projectFolderSchema>;

/**
 * Resolve the actual project directory before sealing its pointer into an action. The pointer
 * alone makes it a project home (ADR 0063); nothing is written into the folder.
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
  const project = await realpath(selected);
  const pointer = portableProjectPath(shared, project);
  if (!pointer || !(await stat(project)).isDirectory())
    throw Error("Choose an existing project folder under the shared drive root.");
  if (relative(join(project, productIdentity.productName), await realpath(firm)) === "")
    throw Error("Choose a project folder whose Pe.Tools folder is separate from the firm home.");
  return { pointer };
}
