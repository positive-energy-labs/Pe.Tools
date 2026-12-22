import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { FileAddress, FileHome } from "@pe/host-contracts/agent";
import { desktopProject } from "@pe/host-internal/home-files";
import { projectHomeAcceptance } from "@pe/host-internal/target-homes";
import { tierHome } from "@pe/host-internal/settings-files";
import { productPodsRoots, readPackage, type PodsRoots } from "./pod-index.ts";
import type { DocumentRow } from "./session-inventory.ts";

type OpenModels = readonly Pick<DocumentRow, "projectHome">[];

export type FileHomes = {
  readonly resolve: (home: FileHome) => Promise<string | null>;
  readonly admit: (file: FileAddress) => Promise<string | null>;
};

export function fileHomes(
  documents: () => OpenModels | Promise<OpenModels>,
  podsRoots?: PodsRoots,
): FileHomes {
  const resolve = async (home: FileHome) =>
    resolveFileHome(home, await documents(), podsRoots ?? productPodsRoots(null));
  return {
    resolve,
    admit: async (file) => fileWorkRefusal(file, await resolve(file.home)),
  };
}

async function resolveFileHome(
  home: FileHome,
  documents: OpenModels,
  podsRoots: PodsRoots,
): Promise<string | null> {
  if (home === "user" || home === "firm") return tierHome(home, null).home;
  if (home.startsWith("pod:"))
    return readPackage(home.slice(4), { podsRoots }).then(
      (pod) => pod.directory,
      () => null,
    );
  return openProject(home, documents)?.root ?? null;
}

export function openProject(home: FileHome, documents: OpenModels) {
  for (const { projectHome } of documents) {
    if (!projectHome) continue;
    const accepted = projectHomeAcceptance(projectHome);
    if (accepted.kind === "refused") continue;
    const project = desktopProject(accepted);
    if (home === `project:${project.publicId}`) return project;
  }
  return null;
}

export function fileWorkRefusal(file: FileAddress, root: string | null): string | null {
  if (root === null) return `The ${file.home} home does not resolve here; no Work was bound.`;
  const contractSpelled = file.home.startsWith("pod:") ? 0 : 1;
  let folder = root;
  for (const [index, segment] of file.path.split("/").entries()) {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return null;
    }
    const actual = names.includes(segment)
      ? segment
      : names.find((name) => name.toUpperCase() === segment.toUpperCase());
    if (actual === undefined) return null;
    if (actual !== segment && index >= contractSpelled)
      return `${file.path} names "${actual}" on disk as "${segment}"; bind it with the casing it has there.`;
    folder = join(folder, actual);
  }
  return null;
}
