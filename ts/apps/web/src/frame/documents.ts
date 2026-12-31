import { useMemo, useRef } from "react";
import {
  documentKeyCodec,
  openFenceSchema,
  type DocumentActTarget,
  type DocumentKey,
  type OpenFence,
} from "@pe/host-contracts/agent";
import type { BridgeSessionListEntry } from "@pe/host-contracts/operation-types";
import { previousOf, useInventory } from "#/host/environment-state";

interface OpenDocument {
  readonly key: DocumentKey;
  readonly fence: OpenFence | null;
  readonly title: string;
  readonly family: boolean;
  readonly front: boolean;
  readonly session: string;
}
interface RevitSession {
  readonly id: string;
  readonly year: string | undefined;
  readonly title: string;
  readonly label: string | undefined;
}
type Opening =
  | { readonly kind: "none" }
  | { readonly kind: "checking" }
  | { readonly kind: "closed" }
  | { readonly kind: "ambiguous" }
  | {
      readonly kind: "bound";
      readonly document: OpenDocument;
      readonly act: DocumentActTarget | null;
    };
export interface Documents {
  readonly ready: boolean;
  readonly all: readonly OpenDocument[];
  readonly revits: readonly RevitSession[];
  opening(key: DocumentKey | null): Opening;
}

type Open = NonNullable<BridgeSessionListEntry["openDocuments"]>[number];
type SessionDocuments = Pick<
  BridgeSessionListEntry,
  "connected" | "sessionId" | "revitVersion" | "sdkSessionId" | "processId"
> & {
  readonly openDocuments?:
    | readonly Pick<Open, "key" | "fence" | "title" | "isFamilyDocument" | "isActive">[]
    | null;
};

function documentsOf(sessions: readonly SessionDocuments[] | undefined, ready: boolean): Documents {
  const connected = (sessions ?? []).filter((session) => session.connected);
  const all = connected.flatMap((session) =>
    (session.openDocuments ?? []).flatMap((doc): OpenDocument[] => {
      const key = documentKeyCodec.safeParse(doc.key).data;
      return key
        ? [
            {
              key,
              fence: openFenceSchema.safeParse(doc.fence).data ?? null,
              title: doc.title,
              family: doc.isFamilyDocument,
              front: doc.isActive,
              session: session.sessionId,
            },
          ]
        : [];
    }),
  );
  return {
    ready,
    all,
    revits: connected.map((session) => ({
      id: session.sessionId,
      year: session.revitVersion ?? undefined,
      title: session.revitVersion ? "Revit " + session.revitVersion : "Revit",
      label:
        session.sdkSessionId ??
        (session.processId == null ? undefined : "pid " + session.processId),
    })),
    opening(key) {
      if (!key) return { kind: "none" };
      const opens = all.filter((doc) => doc.key === key);
      if (opens.length > 1) return { kind: "ambiguous" };
      const [document] = opens;
      if (!document) return { kind: sessions && ready ? "closed" : "checking" };
      return { kind: "bound", document, act: document.fence && { key, fence: document.fence } };
    },
  };
}

export function useDocuments() {
  const inventory = useInventory();
  const sessions = previousOf(inventory)?.sessions;
  const ready = inventory.state === "ready";
  const pending = inventory.state === "loading" && !sessions;
  const documents = useMemo(() => documentsOf(sessions, ready), [sessions, ready]);
  const titles = useRef(new Map<string, string>());
  for (const doc of documents.all) titles.current.set(doc.key, doc.title);
  return useMemo(
    () => ({
      ...documents,
      pending,
      titleOf: (key: string | null) => titles.current.get(key ?? "") ?? null,
    }),
    [documents, pending],
  );
}
