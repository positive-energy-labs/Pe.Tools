import {
  appRouteByKey,
  addressSchema,
  documentKeySchema,
  oneName,
  routeAddress,
  threadWorkSnapshotSchema,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { z } from "zod";

import type { RouteWorkspace } from "@pe/runtime";
import { podPage } from "./pod-index.ts";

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

function destination(scope: WorkKey, state: string) {
  const unlinked = (reason: string) => ({ url: null, reason });
  if (state === "unreadable") return unlinked("Saved Work is unreadable.");
  if (state !== "ready") return unlinked("This Work's tool is not registered.");
  if (scope.binding === "file")
    return scope.route === "settings"
      ? { url: routeAddress("settings").link(), reason: null }
      : unlinked("A file's Work resumes from the file in Settings or Pods, not a document route.");
  const route = appRouteByKey(scope.route);
  const page = podPage(scope.route);
  if (page) {
    const named = { page: oneName(`${scope.route}--${page}`) };
    return { url: routeAddress("page").link(named, { target: scope.target }), reason: null };
  }
  if (route?.resume !== "document")
    return unlinked("This Work has no document route that accepts its identity.");
  return { url: routeAddress(route.key).link({}, { target: scope.target }), reason: null };
}

const context = (scope: WorkKey) =>
  scope.binding === "document" ? scope.target : `${scope.file.home}/${scope.file.path}`;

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
