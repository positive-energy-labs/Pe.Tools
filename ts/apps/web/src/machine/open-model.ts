import {
  cloudIdentity,
  isCloudSource,
  modelPathKey,
  recentModels,
  type CapabilityRecent,
  type ComposerDocument,
  type DiscoverySession,
} from "@pe/host-contracts/agent";

export type Recents = { result?: { recents?: CapabilityRecent[] } };

export type OpenSource = Pick<ComposerDocument, "title" | "path" | "selector" | "cloud" | "year">;

export function modelRows(
  sessions: readonly DiscoverySession[],
  recents: readonly CapabilityRecent[],
) {
  const paths = new Set<string>();
  const clouds = new Set<string>();
  for (const session of sessions) {
    for (const { key } of session.documents ?? []) {
      const id = cloudIdentity({
        path: key.modelPath,
        projectGuid: key.cloudProjectGuid,
        modelGuid: key.cloudModelGuid,
      });
      if (id) clouds.add(id);
      if (key.modelPath) paths.add(modelPathKey(key.modelPath));
    }
  }
  return recentModels(recents, paths, clouds);
}

export function pastedModel(text: string): OpenSource | undefined {
  const path = text.trim().replace(/^"(.+)"$/, "$1");
  const cloud = isCloudSource(path);
  if (!cloud && !/^(?:[a-z]:[\\/]|\\\\|\/).+\.r(?:vt|fa)$/i.test(path)) return;
  return { title: path.split(/[\\/]/).at(-1) || path, path, selector: path, cloud, year: null };
}
