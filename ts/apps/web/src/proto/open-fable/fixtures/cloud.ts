/**
 * The Autodesk cloud browse tree (Hub → Project → Folder → Model), as `doc list --cloud` walks it.
 * Fixture: derived from the cloud sources in world.ts so a browsed model and a recent one are the
 * same Source by cloud identity, never matched by title.
 */
import type { Source } from "../model.ts";

export interface CloudNode {
  readonly key: string;
  readonly label: string;
  readonly depth: "hub" | "project" | "folder";
  readonly children: readonly (CloudNode | Source)[];
}

export function cloudTree(sources: readonly Source[]): readonly CloudNode[] {
  const cloud = sources.filter((s) => s.cloud);
  const group = <T>(items: readonly T[], of: (item: T) => string) =>
    [...new Set(items.map(of))].map((name) => [name, items.filter((i) => of(i) === name)] as const);
  return group(cloud, (s) => s.cloud!.hub).map(([hub, inHub]) => ({
    key: `hub:${hub}`,
    label: hub,
    depth: "hub",
    children: group(inHub, (s) => s.cloud!.project).map(([project, inProject]) => ({
      key: `project:${hub}/${project}`,
      label: project,
      depth: "project",
      children: group(inProject, (s) => s.cloud!.folder).map(([folder, models]) => ({
        key: `folder:${hub}/${project}/${folder}`,
        label: folder,
        depth: "folder",
        children: models,
      })),
    })),
  }));
}
