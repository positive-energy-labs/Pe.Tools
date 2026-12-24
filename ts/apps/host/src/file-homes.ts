import { readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  decisionSetIdSchema,
  type DecisionSetId,
  type FileAddress,
  type FileHome,
} from "@pe/host-contracts/agent";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { z } from "zod";
import { nameMatch, storeFolders } from "./local/content-store.ts";
import { readKvJson, updateKvJson } from "./pe-db-kv.ts";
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

const FOLDERS = ["project-folders", "opened", z.array(z.string())] as const;

export const openedProjectFolders = (state: StateDirectory): OpenModels =>
  (readKvJson(state, ...FOLDERS) ?? []).map((projectHome) => ({ projectHome }));

export const keepProjectFolder = (state: StateDirectory, pointer: string, keep: boolean) =>
  updateKvJson(state, ...FOLDERS, (held = []) => [
    ...held.filter((folder) => folder !== pointer),
    ...(keep ? [pointer] : []),
  ]);

export const projectFolders = (state: StateDirectory) =>
  Promise.all(
    (readKvJson(state, ...FOLDERS) ?? []).map(async (folder) => {
      const accepted = projectHomeAcceptance(folder);
      if (accepted.kind === "refused") return { folder, home: null, sets: null };
      const { publicId, root } = desktopProject(accepted);
      return {
        folder,
        home: `project:${publicId}`,
        sets: await decisionSets(root).catch(() => null),
      };
    }),
  );

export async function decisionSets(root: string): Promise<DecisionSetId[]> {
  const { folders } = await storeFolders(root, [".pe", "decisions"]);
  const entries = await Promise.all(
    folders.map((folder) => readdir(folder, { withFileTypes: true })),
  );
  const sets = entries.flat().flatMap((entry) => {
    const named = entry.isDirectory() && /[0-9a-f]{32}(?= |$)/.exec(entry.name)?.[0];
    return named && nameMatch(named).test(entry.name) ? [decisionSetIdSchema.parse(named)] : [];
  });
  return [...new Set(sets)].sort();
}

export function fileHomes(
  documents: () => OpenModels | Promise<OpenModels>,
  podsRoots?: PodsRoots,
  folders: () => OpenModels = () => [],
): FileHomes {
  const resolve = async (home: FileHome) =>
    resolveFileHome(
      home,
      [...(await documents()), ...folders()],
      podsRoots ?? productPodsRoots(null),
    );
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
