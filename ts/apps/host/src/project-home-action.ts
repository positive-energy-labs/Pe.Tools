import {
  acceptProjectHomeAsync,
  projectHomeRefusalText,
  sharedDriveRootOf,
  stableProjectSegment,
} from "@pe/host-internal/target-homes";
import { mkdir, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

import { contentFirmHome, contentRootsReady } from "./content-roots.ts";
import { storeFolders } from "./local/content-store.ts";

import { productPath } from "@pe/host-contracts/node/windows-path";
function portableProjectPath(root: string, project: string): string | null {
  const path = productPath(root);
  if (path !== productPath(project)) return null;
  const { isAbsolute, relative, sep } = path;
  const away = relative(root, project);
  if (isAbsolute(away) || away === ".." || away.startsWith(`..${sep}`)) return null;
  const segments = away.split(sep);
  if (segments.some((segment) => !stableProjectSegment(segment))) return null;
  return segments.join("/");
}

export const projectHomeOperation = "project.home.set";

export const projectFolderSchema = z.strictObject({ pointer: z.string() });
type ProjectFolder = z.infer<typeof projectFolderSchema>;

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
  const create = async (name: string) => {
    const { target, folders } = await storeFolders(accepted.root, [".pe", name]);
    if (!folders.length) await mkdir(target, { recursive: true });
  };
  for (const name of ["decisions", "blobs"]) await create(name).catch(() => {});
  return { pointer };
}
