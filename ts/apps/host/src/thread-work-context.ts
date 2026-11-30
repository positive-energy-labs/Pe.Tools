import {
  keptStateKind,
  read,
  writeState,
  type StateRoot,
  type StateDirectory,
} from "@pe/host-contracts/kinds";
import { canonicalHostPlace, type AdmittedRoutes } from "./shell-place-intent.ts";
import { routeAt } from "@pe/agent-contracts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  addressSchema,
  bindWork,
  documentKeySchema,
  routeAddress,
  routeOf,
  placeCarry,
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
  link: string,
  titleOf?: (key: DocumentKey) => string | undefined,
): ThreadWorkContext {
  const carry = placeCarry(route, link);
  const builtin = routeOf(route);
  const page = builtin
    ? routeAddress(builtin).read(
        Object.fromEntries(new URL(link, "http://place.invalid").searchParams),
      ).page
    : {};
  let document: ThreadWorkContext["documents"][number] | null = null;
  const parsed = documentKeySchema.safeParse(carry.target);
  if (parsed.success) {
    ({ context, document } = rememberDocument(context, {
      key: parsed.data,
      address: null,
      name: titleOf?.(parsed.data),
    }));
  }
  const workspace =
    carry.work ||
    ("workspaceId" in page && typeof page.workspaceId === "string" ? page.workspaceId : undefined);
  if (carry.target && !document) return context;
  const key = bindWork(route, document?.key ?? null, workspace);
  const id = workKey(key);
  const documentId = document?.id ?? null;
  const previous = context.works.filter(
    (held) => !(workKey(held.key) === id && held.documentId === documentId),
  );
  return { ...context, works: [...previous, { key, documentId }] };
}

const previousWork = keptStateKind({
  place: () => "Earlier thread Work links",
  schema: z.record(z.string(), z.object({ work: threadWorkContextSchema })),
  segments: () => ["session-metadata.json"],
});

const threadWork = keptStateKind({
  place: () => "Thread Work links",
  schema: z.record(z.string(), threadWorkContextSchema),
  segments: () => ["thread-work.json"],
});

export function openThreadWork(root: StateRoot | StateDirectory, admittedRoutes: AdmittedRoutes) {
  const file = threadWork.in(root);
  const saved = read(file);
  const earlier = saved.kind === "missing" ? read(previousWork.in(root)) : undefined;
  const entries = new Map(
    saved.kind === "ok"
      ? Object.entries(saved.value)
      : earlier?.kind === "ok"
        ? Object.entries(earlier.value).map(
            ([id, { work }]) =>
              [
                id,
                {
                  ...work,
                  documents: work.documents.filter((doc) =>
                    work.works.some(({ documentId }) => documentId === doc.id),
                  ),
                },
              ] as const,
          )
        : [],
  );
  const listeners = new Set<() => void>();
  return {
    context: (threadId: string) => entries.get(threadId) ?? emptyWorkContext(),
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
        const canonical = canonicalHostPlace(route, link, admittedRoutes);
        if (canonical.ok) context = rememberPlace(context, route, canonical.link, titleOf);
      }
      if (JSON.stringify(prior) === JSON.stringify(context)) return;
      if (saved.kind === "kept" || earlier?.kind === "kept")
        throw Error("Thread Work links are unreadable. Their file was kept.");
      writeState(file, JSON.stringify(Object.fromEntries([...entries, [threadId, context]])));
      entries.set(threadId, context);
      listeners.forEach((notify) => notify());
    },
  };
}
