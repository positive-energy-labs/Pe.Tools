import {
  keptStateKind,
  read,
  writeState,
  type StateRoot,
  type StateDirectory,
} from "@pe/host-contracts/kinds";
import type { AdmittedRoutes } from "@pe/agent-contracts";
import { canonicalPlace, openerOf, routeAt, type Place } from "@pe/agent-contracts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  addressSchema,
  bindWork,
  documentKeySchema,
  type DocumentKey,
  workKey,
  workKeySchema,
  type Address,
} from "@pe/agent-contracts";

/** Remembered context never participates in resolution, native consent, or turn targeting. */
const threadWorkContextSchema = z.object({
  documents: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1).nullable(),
      address: addressSchema.nullable(),
      key: documentKeySchema,
    }),
  ),
  works: z.array(z.object({ key: workKeySchema, documentId: z.string().min(1).nullable() })),
});
export type ThreadWorkContext = z.infer<typeof threadWorkContextSchema>;
const emptyWorkContext = (): ThreadWorkContext => ({ documents: [], works: [] });

function rememberDocument(
  context: ThreadWorkContext,
  input: { key: DocumentKey; address: Address | null; name?: string },
): { context: ThreadWorkContext; document: ThreadWorkContext["documents"][number] | null } {
  const matches = context.documents.filter((doc) => doc.key === input.key);
  const held = matches[0];
  const document = {
    id: held?.id ?? randomUUID(),
    key: input.key,
    // No title evidence means no label. A cloud id or an open lifetime is not a document name.
    name:
      input.name?.trim() ||
      held?.name ||
      (input.address && /[\\/]/.test(input.address) ? input.address.split(/[\\/]/).at(-1) : null) ||
      null,
    address: input.address ?? held?.address ?? null,
  };
  return {
    document,
    context: {
      ...context,
      documents: held
        ? context.documents.map((doc) => (doc.id === held.id ? document : doc))
        : [...context.documents, document],
    },
  };
}

/** A visited Place links existing Work; closing the tab never deletes that relationship. */
export function rememberPlace(
  context: ThreadWorkContext,
  route: string,
  place: Pick<Place, "document" | "work" | "fields">,
  titleOf?: (key: DocumentKey) => string | undefined,
): ThreadWorkContext {
  let document: ThreadWorkContext["documents"][number] | null = null;
  if (place.document) {
    ({ context, document } = rememberDocument(context, {
      key: place.document,
      address: null,
      name: titleOf?.(place.document),
    }));
  }
  const held = place.fields.workspaceId;
  const workspace = place.work ?? (typeof held === "string" ? held : undefined);
  const key = bindWork(route, document?.key ?? null, workspace);
  const id = workKey(key);
  const documentId = document?.id ?? null;
  const previous = context.works.filter(
    (held) => !(workKey(held.key) === id && held.documentId === documentId),
  );
  return { ...context, works: [...previous, { key, documentId }] };
}

const threadWork = keptStateKind({
  place: () => "Thread Work links",
  schema: z.record(z.string(), threadWorkContextSchema),
  segments: () => ["thread-work.json"],
});

export function openThreadWork(root: StateRoot | StateDirectory, admittedRoutes: AdmittedRoutes) {
  const file = threadWork.in(root);
  const saved = read(file);
  const entries = new Map(saved.kind === "ok" ? Object.entries(saved.value) : []);
  const listeners = new Set<() => void>();
  return {
    /** A chat's links; null when the links file could not be read, distinct from having none. */
    context: (threadId: string): ThreadWorkContext | null =>
      saved.kind === "kept" ? null : (entries.get(threadId) ?? emptyWorkContext()),
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    remember(
      threadId: string,
      links: readonly string[],
      titleOf?: Parameters<typeof rememberPlace>[3],
    ) {
      const prior = entries.get(threadId) ?? emptyWorkContext();
      let context = prior;
      for (const link of links) {
        const place = URL.parse(link, "http://place.invalid");
        if (!place || place.origin !== "http://place.invalid") continue;
        const route =
          routeAt(place.pathname) ??
          admittedRoutes().find(({ address }) => address === place.pathname)?.key;
        if (!route) continue;
        const registered = admittedRoutes().find(({ key }) => key === route);
        const read = openerOf(route, place.searchParams, registered);
        const canonical = read.ok && canonicalPlace(route, read.opener, registered);
        if (read.ok && canonical && canonical.ok)
          context = rememberPlace(
            context,
            route,
            { ...read.opener, fields: canonical.fields },
            titleOf,
          );
      }
      if (JSON.stringify(prior) === JSON.stringify(context)) return;
      if (saved.kind === "kept")
        throw Error("Thread Work links are unreadable. Their file was kept.");
      writeState(file, JSON.stringify(Object.fromEntries([...entries, [threadId, context]])));
      entries.set(threadId, context);
      listeners.forEach((notify) => notify());
    },
  };
}
