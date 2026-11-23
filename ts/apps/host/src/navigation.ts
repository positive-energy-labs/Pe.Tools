import { z } from "zod";
import {
  routeAddress,
  ROUTE_DIRECTORY,
  addressSchema,
  documentKeySchema,
  encodeDocumentKeyForUrl,
  documentRefSchema,
  harnessThreadSummarySchema,
  routeAt,
  targetsLabel,
  workKey,
  READING_MAX_FRAME_BYTES,
  type ThreadWorkSnapshot,
  type WorkResume,
  type NavigationSnapshot,
  type NavigationWork,
  type WorkKey,
} from "@pe/agent-contracts";
import type { RouteWorkspace } from "@pe/runtime";
import type { ThreadWorkContext } from "./thread-work-context.ts";

const documentSchema = documentRefSchema.extend({
  key: documentKeySchema.nullable(),
  address: addressSchema.nullable(),
});
export interface NavigationSources {
  threads(): Promise<unknown>;
  documents(): Promise<unknown>;
  contexts?(): readonly { threadId: string; context: ThreadWorkContext | null }[];
  subscribe?(notify: () => void): () => void;
}

/** Joins existing Work to remembered connections. No body read, carry-over, or native authority. */
export async function readThreadWork(
  workspace: RouteWorkspace,
  sources?: NavigationSources,
): Promise<ThreadWorkSnapshot> {
  const observations: string[] = [];
  const [workResult, contextResult, documentResult] = await Promise.allSettled([
    workspace.instances(),
    Promise.resolve().then(() => sources?.contexts?.() ?? null),
    sources ? sources.documents().then((value) => z.array(documentSchema).parse(value)) : null,
  ]);
  const census = workResult.status === "fulfilled" ? workResult.value : null;
  const contexts = contextResult.status === "fulfilled" ? contextResult.value : null;
  const documents = documentResult.status === "fulfilled" ? documentResult.value : null;
  if (!contexts) observations.push("Remembered thread connections are unavailable.");
  if (!census?.available) observations.push("Persisted Work discovery is unavailable.");
  if (census?.unindexed)
    observations.push(`${census.unindexed} stored Work files have no discoverable identity.`);
  const unreadable =
    (census?.unreadable ?? 0) + (census?.works.filter((w) => w.state !== "ready").length ?? 0);
  if (unreadable)
    observations.push(
      `${unreadable} saved Work records could not be inspected; they were left unchanged.`,
    );
  if (!documents) observations.push("Current document availability is unknown.");
  if (contexts?.some(({ context }) => context?.documents.some((doc) => doc.name === null)))
    observations.push(
      "Some older document connections have no remembered name; their conversation titles are retained.",
    );
  if (contexts?.some(({ context }) => context === null))
    observations.push(
      "Some remembered thread connections could not be read; they were left unchanged.",
    );
  const snapshot: ThreadWorkSnapshot = {
    observedAt: new Date().toISOString(),
    observations,
    truncated: Boolean(census?.truncated || (contexts?.length ?? 0) > 200),
    threads: (contexts ?? []).slice(0, 200).map(({ threadId, context }) => ({
      threadId,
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
        const scope = work.scope;
        const links = context.works.filter(({ key }) => workKey(key) === work.id);
        const matches = context.documents.filter(
          (doc) =>
            links.some((link) => link.documentId === doc.id) ||
            (scope.binding === "document" && doc.key === scope.target),
        );
        const explicit = links.length > 0;
        if (!matches.length && !explicit) return [];
        return [
          {
            id: work.id,
            documentId: matches.length === 1 && matches[0]!.name !== null ? matches[0]!.id : null,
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
    if (bytes > remaining) {
      snapshot.truncated = true;
      return false;
    }
    remaining -= bytes;
    return true;
  });
  if (snapshot.truncated)
    observations.push(
      "This is a bounded Work snapshot; additional stored items were not included.",
    );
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

/** Projects the canonical store and existing harness summaries. No Work read may create or migrate state. */
export async function readNavigation(
  workspace: RouteWorkspace,
  sources?: NavigationSources,
): Promise<NavigationSnapshot> {
  const observations: string[] = [];
  const [workResult, threadResult] = await Promise.allSettled([
    workspace.instances(),
    sources
      ? sources.threads().then((value) => z.array(harnessThreadSummarySchema).parse(value))
      : Promise.resolve(null),
  ]);
  const census = workResult.status === "fulfilled" ? workResult.value : null;
  const threads = threadResult.status === "fulfilled" ? threadResult.value : null;
  if (!census || !census.available) observations.push("Persisted Work discovery is unavailable.");
  if (census?.unindexed)
    observations.push(
      `${census.unindexed} legacy hash-only files have no discoverable Work identity; exact-key reads remain available.`,
    );
  if (census?.unreadable)
    observations.push(
      `${census.unreadable} stored files could not be read or verified; they were left unchanged.`,
    );
  if (!threads) observations.push("Pea thread summaries are unavailable.");
  const works: NavigationWork[] = (census?.works ?? []).slice(0, 200).map((work) => ({
    id: work.id,
    route: work.route,
    label: work.title.slice(0, 300),
    context: context(work.scope),
    state: work.state,
    revision: work.revision,
    staged: work.unfinished,
    ...destination(work.scope, work.state),
  }));
  const truncated = Boolean(
    census?.truncated || (census?.works.length ?? 0) > 200 || (threads?.length ?? 0) > 200,
  );
  if (truncated)
    observations.push(
      "Navigation is a bounded snapshot; additional stored items were not included.",
    );
  return {
    observedAt: new Date().toISOString(),
    works,
    threads: (threads ?? []).slice(0, 200).map((thread) => ({
      id: thread.id,
      route: "chat",
      label: thread.title.slice(0, 300),
      context: targetsLabel(thread.head.targets) ?? thread.providerName,
      state: thread.activity.state,
      revision: thread.head.revision,
      url: routeAddress("chat").link({}, { thread: thread.id }),
      reason: null,
    })),
    observations,
    truncated,
  };
}
