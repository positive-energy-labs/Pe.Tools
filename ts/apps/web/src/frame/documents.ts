import { useMemo, useRef } from "react";
import {
  documentKeyCodec,
  openFenceSchema,
  type DocumentActTarget,
  type DocumentKey,
  type OpenFence,
} from "@pe/host-contracts/agent";
import type { BridgeSessionListEntry } from "@pe/host-contracts/operation-types";
// The one inventory import of the document binding: the read hook is the only line that moves.
import { previousOf, useInventory } from "#/work/host-reading";

/** One open of a document in one Revit: its key, and the fence of this exact opening. */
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
/** What a document key is bound to now. Two opens of one key are ambiguous, never guessed. */
type Opening =
  | { readonly kind: "none" }
  | { readonly kind: "checking" }
  | { readonly kind: "closed" }
  | { readonly kind: "ambiguous" }
  | {
      readonly kind: "bound";
      readonly document: OpenDocument;
      /** The opening an act names; null while the host has not fenced it. */
      readonly act: DocumentActTarget | null;
    };
export interface Documents {
  readonly ready: boolean;
  readonly all: readonly OpenDocument[];
  readonly revits: readonly RevitSession[];
  opening(key: DocumentKey | null): Opening;
}

type Open = NonNullable<BridgeSessionListEntry["openDocuments"]>[number];
/** What the binding reads of one Revit session: who it is and what it has open. */
export type SessionDocuments = Pick<
  BridgeSessionListEntry,
  "connected" | "sessionId" | "revitVersion" | "sdkSessionId" | "processId"
> & {
  readonly openDocuments?:
    | readonly Pick<Open, "key" | "fence" | "title" | "isFamilyDocument" | "isActive">[]
    | null;
};

/** The open documents of every connected Revit, from one inventory value. */
export function documentsOf(
  sessions: readonly SessionDocuments[] | undefined,
  ready: boolean,
): Documents {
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
      // A list not yet read says nothing about a document it does not name.
      if (!document) return { kind: sessions && ready ? "closed" : "checking" };
      return { kind: "bound", document, act: document.fence && { key, fence: document.fence } };
    },
  };
}

/**
 * The single opening and document binding of the window: the sentence line, the shown Place and
 * the frame all read this one answer. `titleOf` remembers a document's name after it closes.
 */
export function useDocuments(enabled = true) {
  const inventory = useInventory(enabled);
  const sessions = previousOf(inventory)?.sessions;
  const ready = inventory.state === "ready";
  const documents = useMemo(() => documentsOf(sessions, ready), [sessions, ready]);
  const titles = useRef(new Map<string, string>());
  for (const doc of documents.all) titles.current.set(doc.key, doc.title);
  return useMemo(
    () => ({
      ...documents,
      titleOf: (key: string | null) => titles.current.get(key ?? "") ?? null,
    }),
    [documents],
  );
}
