import {
  ROUTE_DIRECTORY,
  addressSchema,
  documentKeySchema,
  encodeDocumentKeyForUrl,
  routeAddress,
  routeAt,
  threadWorkSnapshotSchema,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { z } from "zod";

import type { RouteWorkspace } from "@pe/runtime";

type ThreadWorkSnapshot = z.infer<typeof threadWorkSnapshotSchema>;

const documentSchema = z.object({
  key: documentKeySchema.nullable(),
  address: addressSchema.nullable(),
});
let loggedGaps = "";
function logGaps(gaps: readonly string[]) {
  const line = gaps.join("; ");
  if (line === loggedGaps) return;
  loggedGaps = line;
  if (line) console.warn(`Work discovery is incomplete: ${line}.`);
}

/** T3 owns thread links. The released read still checks saved Work and open documents for gaps. */
export async function readThreadWork(
  workspace: RouteWorkspace,
  openDocuments: () => Promise<unknown>,
): Promise<ThreadWorkSnapshot> {
  const [workResult, documentResult] = await Promise.allSettled([
    workspace.instances(),
    openDocuments().then((value) => z.array(documentSchema).parse(value)),
  ]);
  const census = workResult.status === "fulfilled" ? workResult.value : null;
  const unreadable = census?.unreadable ?? 0;
  logGaps(
    [
      !census?.available && "saved Work could not be listed",
      unreadable && `${unreadable} saved Work files could not be read and were left unchanged`,
      documentResult.status === "rejected" && "which documents are open is unknown",
      census?.truncated && "the Work list was cut short",
    ].filter((gap): gap is string => typeof gap === "string"),
  );
  return { observedAt: new Date().toISOString(), threads: [] };
}

const documentRoutes: Readonly<Record<string, string | undefined>> = Object.fromEntries(
  ROUTE_DIRECTORY.filter((route) => route.resume === "document").map((route) => [
    route.key,
    route.path,
  ]),
);

function destination(scope: WorkKey, state: string) {
  const unlinked = (reason: string) => ({ url: null, reason });
  if (state === "unreadable") return unlinked("Saved Work is unreadable.");
  if (state !== "ready") return unlinked("This Work's tool is not registered.");
  if (scope.binding === "file")
    return unlinked(
      "A file's Work resumes from the file in Settings or Pods, not a document route.",
    );
  const path = documentRoutes[scope.route];
  if (!path) return unlinked("This Work has no document route that accepts its identity.");
  const target = scope.target;
  const route = routeAt(path);
  return {
    url: route
      ? routeAddress(route).link({}, { target })
      : `${path}?target=${encodeDocumentKeyForUrl(target)}`,
    reason: null,
  };
}

const context = (scope: WorkKey) =>
  scope.binding === "document" ? scope.target : `${scope.file.home}/${scope.file.path}`;

/** Work summaries read the workspace census directly. */
export async function readWorkCensus(workspace: RouteWorkspace) {
  const census = await workspace.instances();
  if (!census.available) throw Error("Persisted Work discovery is unavailable");
  const works = census.works.slice(0, 200).map((work) => ({
    id: work.id,
    route: work.route,
    label: work.title.slice(0, 300),
    context: context(work.scope),
    state: work.state,
    revision: work.revision,
    staged: work.unfinished,
    ...destination(work.scope, work.state),
  }));
  return {
    works,
    truncated: census.truncated || census.works.length > 200,
    observations: [
      ...(census.unreadable ? ["Some Work files could not be read or verified."] : []),
    ],
  };
}
