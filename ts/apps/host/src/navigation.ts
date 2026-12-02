import { z } from "zod";
import {
  routeAddress,
  ROUTE_DIRECTORY,
  addressSchema,
  documentKeySchema,
  encodeDocumentKeyForUrl,
  routeAt,
  workKey,
  READING_MAX_FRAME_BYTES,
  type ThreadWorkSnapshot,
  type WorkResume,
  type WorkKey,
} from "@pe/agent-contracts";
import type { RouteWorkspace } from "@pe/runtime";
import type { ThreadWorkContext } from "./thread-work-context.ts";
import { workFileName } from "./route-document-store.ts";

const documentSchema = z.object({
  key: documentKeySchema.nullable(),
  address: addressSchema.nullable(),
});
export interface NavigationSources {
  documents(): Promise<unknown>;
  contexts?(): readonly { threadId: string; context: ThreadWorkContext | null }[];
  subscribe?(notify: () => void): () => void;
}

/**
 * Work records that did not decode this host session. A record is set aside by the read that finds
 * it, so the census after that no longer lists it; its chat keeps saying so until the host restarts.
 */
const setAside = new Set<string>();
function rememberSetAside(id: string) {
  setAside.add(id);
  // ponytail: a bounded memory; the Desk's set-aside notice is the durable record.
  if (setAside.size > 500) setAside.delete(setAside.values().next().value!);
}
function gapsOf(context: ThreadWorkContext | null, unparsed: ReadonlySet<string>) {
  const lost =
    context?.works.filter(
      ({ key }) =>
        setAside.has(workKey(key)) || unparsed.has(workFileName(workKey(key), key.route)),
    ).length ?? 0;
  return context === null || lost ? { gaps: { links: context === null, setAside: lost } } : {};
}

let loggedGaps = "";
function logGaps(gaps: readonly string[]) {
  const line = gaps.join("; ");
  if (line === loggedGaps) return;
  loggedGaps = line;
  if (line) console.warn(`Work discovery is incomplete: ${line}.`);
}

/** Joins existing Work to remembered connections. No body read, carry-over, or native authority. */
export async function readThreadWork(
  workspace: RouteWorkspace,
  sources?: NavigationSources,
): Promise<ThreadWorkSnapshot> {
  const [workResult, contextResult, documentResult] = await Promise.allSettled([
    workspace.instances(),
    Promise.resolve().then(() => sources?.contexts?.() ?? null),
    sources ? sources.documents().then((value) => z.array(documentSchema).parse(value)) : null,
  ]);
  const census = workResult.status === "fulfilled" ? workResult.value : null;
  const contexts = contextResult.status === "fulfilled" ? contextResult.value : null;
  const documents = documentResult.status === "fulfilled" ? documentResult.value : null;
  // A chat's own gaps are drawn on its row (`gaps`); the rest, which no chat owns and a person
  // cannot act on, goes to the host log once per change.
  for (const work of census?.works ?? [])
    if (work.state === "unreadable") rememberSetAside(work.id);
  // A file that does not parse names no Work; its name is the store's address for a linked one.
  const unparsed = new Set(census?.unreadableFiles ?? []);
  const unreadable = census?.unreadable ?? 0;
  logGaps(
    [
      !contexts && "remembered chat connections are unavailable",
      !census?.available && "saved Work could not be listed",
      census?.unindexed && `${census.unindexed} saved Work files have no identity`,
      unreadable && `${unreadable} saved Work files could not be read and were left unchanged`,
      !documents && "which documents are open is unknown",
      (census?.truncated || (contexts?.length ?? 0) > 200) && "the Work list was cut short",
    ].filter((gap): gap is string => typeof gap === "string"),
  );
  const snapshot: ThreadWorkSnapshot = {
    observedAt: new Date().toISOString(),
    threads: (contexts ?? []).slice(0, 200).map(({ threadId, context }) => ({
      threadId,
      ...gapsOf(context, unparsed),
      ...(context?.works.at(-1) ? { place: context.works.at(-1)!.key.route } : {}),
      documents: (context?.documents ?? []).flatMap((doc) =>
        doc.name === null
          ? []
          : [
              {
                id: doc.id,
                name: doc.name,
                availability:
                  documents === null
                    ? ("unknown" as const)
                    : documents.some((open) => open.key === doc.key)
                      ? ("open" as const)
                      : ("closed" as const),
              },
            ],
      ),
      works: (census?.works ?? []).flatMap((work) => {
        if (work.state !== "ready" || work.unfinished === 0 || !context) return [];
        const link = context.works.find(({ key }) => workKey(key) === work.id);
        if (!link) return [];
        const document = context.documents.find(({ id }) => id === link.documentId);
        return [
          {
            id: work.id,
            documentId: document?.name ? document.id : null,
            route: work.route,
            intent: work.title,
            unfinished: work.unfinished,
          },
        ];
      }),
    })),
  };
  // The batch shares the normal Reading frame limit; an oversized row cannot blank every row.
  let remaining = READING_MAX_FRAME_BYTES - 8192;
  snapshot.threads = snapshot.threads.filter((thread) => {
    const bytes = Buffer.byteLength(JSON.stringify(thread));
    if (bytes > remaining) return false;
    remaining -= bytes;
    return true;
  });
  return snapshot;
}

export async function resumeWork(
  workspace: RouteWorkspace,
  id: string,
  _sources?: NavigationSources,
): Promise<WorkResume | null> {
  const census = await workspace.instances();
  if (!census.available) throw new Error("Persisted Work discovery is unavailable");
  const work = census.works.find((item) => item.id === id);
  if (!work) return null;
  return { id, key: work.scope, ...destination(work.scope, work.state) };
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
  if (scope.binding === "workspace")
    return unlinked("This tool has no URL that resumes this named Work workspace.");
  if (scope.binding === "host")
    return unlinked("This route requires a document; its host-only Work has no document binding.");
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

const context = (scope: WorkKey) => scope.target ?? scope.work ?? "Host workspace";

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
      ...(census.unindexed ? ["Some older Work files have no discoverable identity."] : []),
      ...(census.unreadable ? ["Some Work files could not be read or verified."] : []),
    ],
  };
}
