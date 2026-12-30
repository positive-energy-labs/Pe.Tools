import type { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import type { PeRouteInput, PeRouteOutput } from "@pe/host-contracts/pe-api";
import { call } from "./ipc.ts";
export { readArtifact, type Artifact } from "./ipc.ts";

export const nouns = [
  "actions.admit",
  "actions.read",
  "operation.call",
  "reads.value",
  "work.apply",
  "view.open",
  "view.set",
  "view.get",
  "contributions.read",
  "blobs.put",
  "pages.launch",
  "places.get",
  "places.put",
  "page.publish",
  "documents.list",
  "targets.resolve",
  "work.get",
  "work.list",
  "work.history",
  "cells.edit",
  "readings.publish",
  "captures.list",
  "activity.observe",
  "features.get",
  "homes.get",
  "homes.put",
  "plugins.list",
  "plugin.update",
] as const satisfies readonly (keyof Routes)[];
export function host<K extends (typeof nouns)[number]>(
  id: K,
  input: PeRouteInput<Routes, K>,
): Promise<PeRouteOutput<Routes, K>> {
  return call<PeRouteOutput<Routes, K>>("host." + id, input);
}
export const place = {
  publishPage: (page: Omit<PeRouteInput<Routes, "page.publish">["body"], "kind">) =>
    host("page.publish", { body: { ...page, kind: "page" } }),
  list: () => host("places.get", {}),
};

type Routes = typeof httpRoutes;
