import { stateKind, read, updateState, StateOverLimit } from "@pe/host-contracts/node/kinds";
import type { AdmittedRoutes } from "@pe/host-contracts/agent";
import { canonicalPlace, openerOf, routeAt, type Place } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { DesktopHostConfig } from "./desktop-config.ts";
import { z } from "zod";
import { MAX_SAVED_BYTES } from "@pe/host-internal/sqlite";
import {
  addressSchema,
  bindWork,
  documentKeySchema,
  type DocumentKey,
  workKey,
  parseWorkKey,
  workKeySchema,
  type Address,
} from "@pe/host-contracts/agent";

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
function rememberPlace(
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
  // A Place links a file's Work by its key, or its document's Work; a Schedule is document Work.
  const named = place.work ? parseWorkKey(place.work) : null;
  const key = named?.binding === "file" ? named : document ? bindWork(route, document.key) : null;
  if (!key) return context;
  const id = workKey(key);
  const documentId = document?.id ?? null;
  const previous = context.works.filter(
    (held) => !(workKey(held.key) === id && held.documentId === documentId),
  );
  return { ...context, works: [...previous, { key, documentId }] };
}

const threadWork = stateKind({
  place: () => "Thread Work links",
  schema: z.record(z.string(), threadWorkContextSchema),
  segments: () => ["thread-work.json"],
  empty: () => ({}),
  maxBytes: MAX_SAVED_BYTES,
});

export const openThreadWork = Effect.fn("ThreadWork.open")(function* (
  admittedRoutes: AdmittedRoutes,
) {
  const desktop = yield* DesktopHostConfig;
  const file = threadWork.in(desktop.stateTree());
  const listeners = new Set<() => void>();
  return {
    /** A chat's links; null when the links file could not be read (unavailable, including over
     *  16 MiB), distinct from having none. A file that does not decode is absent, as every store reads it. */
    context: (threadId: string): ThreadWorkContext | null => {
      const saved = read(file);
      return saved.kind === "unavailable"
        ? null
        : ((saved.kind === "ok" ? saved.value[threadId] : undefined) ?? emptyWorkContext());
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    /** "over-limit": keeping these links would take the file past its limit, so nothing was kept
     *  and the file stays readable as it was. */
    remember(
      threadId: string,
      links: readonly string[],
      titleOf?: Parameters<typeof rememberPlace>[3],
    ): "kept" | "unchanged" | "over-limit" {
      let changed = false;
      try {
        updateState(file, (stored) => {
          const prior = stored?.[threadId] ?? emptyWorkContext();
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
          changed = JSON.stringify(prior) !== JSON.stringify(context);
          return changed ? { ...stored, [threadId]: context } : stored;
        });
      } catch (error) {
        if (error instanceof StateOverLimit) return "over-limit";
        throw error;
      }
      if (!changed) return "unchanged";
      listeners.forEach((notify) => notify());
      return "kept";
    },
  };
});
