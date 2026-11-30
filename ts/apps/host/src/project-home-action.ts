import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { productIdentity, productPathNames } from "@pe/host-contracts/contracts";
import {
  markerTier,
  portableProjectPath,
  sharedDriveRootOf,
} from "@pe/host-contracts/product-paths";
import { homeKind, writeHome } from "@pe/host-contracts/kinds";
import { contentFirmHome, contentRootsReady } from "./content-roots.ts";
import { hostState } from "./host-ownership.ts";

export const projectHomeOperation = "project.home.set";
export const projectMarkerStep = "project.home.marker";

export const projectFolderSchema = z.strictObject({
  shared: z.string(),
  project: z.string(),
  pointer: z.string(),
});
type ProjectFolder = z.infer<typeof projectFolderSchema>;

const markerKind = homeKind({
  schema: z.strictObject({ tier: z.literal("project") }),
  segments: () => [productPathNames.homeMarkerFileName],
  place: () => "Project home marker",
});

const homePath = (folder: ProjectFolder) => join(folder.project, productIdentity.productName);
export const projectMarkerPath = (folder: ProjectFolder) =>
  join(homePath(folder), productPathNames.homeMarkerFileName);

/** Resolve the actual project directory before sealing its path into an action. */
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
  return { shared, project, pointer };
}

function requireProjectHomeDirectory(folder: ProjectFolder) {
  const home = homePath(folder);
  try {
    mkdirSync(home);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!lstatSync(home).isDirectory() || relative(home, realpathSync(home)) !== "")
    throw Error(
      `The project Pe.Tools folder '${home}' must be a directory inside the selected project.`,
    );
}

function existingProjectMarker(path: string): boolean {
  const marker = lstatSync(path, { throwIfNoEntry: false });
  if (!marker) return false;
  if (!marker.isFile() || markerTier(readFileSync(path, "utf8")) !== "project")
    throw Error(`The existing marker '${path}' does not identify a project home. It was kept.`);
  return true;
}

/** The marker is an independent receipt step, so its outcome survives a failed native write. */
export async function ensureProjectMarker(folder: ProjectFolder) {
  const current = await bindProjectFolder(folder.pointer);
  if (
    current.shared !== folder.shared ||
    current.project !== folder.project ||
    portableProjectPath(folder.shared, realpathSync(folder.project)) !== folder.pointer
  )
    throw Error("The selected project folder moved since admission.");
  requireProjectHomeDirectory(folder);
  const path = projectMarkerPath(folder);
  if (existingProjectMarker(path)) return { path, outcome: "already-present" as const };
  const marker = markerKind.in(hostState().home({ root: homePath(folder), tier: "project" }));
  const wrote = writeHome(marker, '{"tier":"project"}\n', null);
  if (wrote.ok) return { path, outcome: "created" as const };
  if (existingProjectMarker(path)) return { path, outcome: "already-present" as const };
  throw Error(
    `The marker '${path}' changed while it was being created. Choose the project folder again.`,
  );
}
