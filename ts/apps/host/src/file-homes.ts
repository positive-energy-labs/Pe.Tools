import { readdirSync } from "node:fs";
import { Effect } from "effect";
import type { RevitFleet } from "@pe/host-core";
import { join } from "node:path";
import type { FileAddress, FileHome } from "@pe/host-contracts/agent";
import { projectSettingsHomeId, tierHome } from "@pe/host-internal/settings-files";
import { productPodsRoots, readPackage, type PodsRoots } from "./packages.ts";
import type { DocumentRow } from "./session-inventory.ts";

type OpenModels = readonly Pick<DocumentRow, "projectHome">[];

/** The models every connected Revit session has open: what resolves a `project:<id>` home. */
export const bridgeOpenModels = (
  fleet: Pick<RevitFleet["Service"], "roster">,
): Promise<OpenModels> =>
  // effect-edge: island, phase 5
  Effect.runPromise(fleet.roster).then((roster) =>
    roster.documents.map((doc) => ({
      projectHome: (doc as { readonly projectHome?: string | null }).projectHome ?? null,
    })),
  );

/**
 * The one file-home resolver a runtime owns (ADR 0071 Seam 3): its open models and its Pods roots.
 * Every file-Work door (route-state binding, command admission, the Timeline's Pod files) resolves
 * a home through one of these, so the doors cannot drift on what `<home>/<path>` names.
 */
export type FileHomes = {
  /** The folder a file address is relative to, or null when its home does not resolve here. */
  readonly resolve: (home: FileHome) => Promise<string | null>;
  /** Why a file cannot bind Work here, or null: its home resolves and its path has its disk casing. */
  readonly admit: (file: FileAddress) => Promise<string | null>;
};

/**
 * `documents` answers the open models at each use; `podsRoots` absent means the product's own Pods
 * roots, read at each use.
 */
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

/**
 * The folder a file address is relative to, or null when it does not resolve here (ADR 0071
 * Seam 3: an unresolved home refuses at bind). `project:<id>` resolves through the open model whose
 * accepted project home has that id (`projectSettingsHomeId`); no open model, no project home. A
 * Pod resolves to its folder; the write door still re-checks that the Pod is enabled.
 */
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
  const id = home.slice("project:".length);
  const pointer = documents.find(
    ({ projectHome }) => projectHome && projectSettingsHomeId(projectHome) === id,
  )?.projectHome;
  return pointer ? tierHome("project", pointer).home : null;
}

/**
 * Why a file cannot bind Work, or null. Its home must resolve, and each existing segment its caller
 * spells must match a directory entry exactly: NTFS folds case, so `Fans.json` and `fans.json`
 * would otherwise mint two Works for one file. A segment that does not exist yet binds as spelled.
 * A home's `Settings` folder is the contract's spelling, never the caller's (`HOME_SETTINGS_FILE`
 * admits no other), so it binds over whatever casing that folder has on disk.
 */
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
