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
  type DocumentRef,
  type DocumentRequest,
} from "@pe/agent-contracts";

interface DocumentObservation {
  key: DocumentKey | null;
  ref: DocumentRef;
  address: Address | null;
  name: string;
}
export type ObserveDocument = (request: DocumentRequest) => DocumentObservation | null;

/** Remembered context never participates in resolution, native consent, or turn targeting. */
export const threadWorkContextSchema = z.object({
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
export const readWorkContext = (value: unknown): ThreadWorkContext | null =>
  value === undefined
    ? emptyWorkContext()
    : (threadWorkContextSchema.safeParse(value).data ?? null);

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

export function rememberTarget(
  context: ThreadWorkContext,
  request: DocumentRequest,
  label: string | undefined,
  observe?: ObserveDocument,
) {
  const live = observe?.(request);
  return rememberDocument(context, {
    key: request.key,
    address: live?.address ?? null,
    name: live?.name || label,
  });
}

/** A visited Place links existing Work; closing the tab never deletes that relationship. */
export function rememberPlace(
  context: ThreadWorkContext,
  route: string,
  link: string,
  _observe?: ObserveDocument,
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
