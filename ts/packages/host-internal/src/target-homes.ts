import { Effect } from "effect";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  documentKeySchema,
  sameOpenFence,
  type Address,
  type DocumentActTarget,
  type DocumentKey,
  type OpenFence,
} from "@pe/host-contracts/agent";

/** Structural view of a `@pe/host-core` `FleetDocument` (plus optional desktop metadata). */
export interface TargetDocumentRow {
  readonly sessionId: string;
  readonly act: DocumentActTarget;
  readonly title: string;
  readonly isActive: boolean;
  readonly changeRevision: number;
  readonly isFamilyDocument?: boolean;
  readonly address?: Address | null;
  readonly projectHome?: string | null;
}

/** Structural view of `@pe/host-core` `RevitFleet["Service"]` so `host-internal` stays below `host-core`. */
export interface TargetRosterSource {
  readonly roster: Effect.Effect<{
    readonly documents: ReadonlyArray<TargetDocumentRow>;
  }>;
}

/** Find a connected roster row by exact fence, or resolve an unqualified key if it is unique. */
export function matchRosterDocument(
  documents: ReadonlyArray<TargetDocumentRow>,
  key: DocumentKey,
  fence?: OpenFence,
): TargetDocumentRow | undefined {
  const rows = documents.filter(
    (doc) => doc.act.key === key && (!fence || sameOpenFence(doc.act.fence, fence)),
  );
  return rows.length === 1 ? rows[0] : undefined;
}

/**
 * The home list a call reads (ADR 0037): the pointer of the document the call targets, as the
 * fleet's open-document snapshot reports it. A call that targets no open document has no project
 * home, and a targeted document with no pointer is `null`.
 */
export const targetHomeDocument = Effect.fnUntraced(function* (
  fleet: TargetRosterSource,
  scope: HostSessionScope | undefined,
) {
  if (!scope?.documentKey) return;
  const { documents } = yield* fleet.roster;
  const filtered =
    scope.bridgeSessionId === undefined
      ? documents
      : documents.filter((doc) => doc.sessionId === scope.bridgeSessionId);
  const matched = matchRosterDocument(
    filtered,
    documentKeySchema.parse(scope.documentKey),
    scope.documentFence,
  );
  return matched ? { sessionId: matched.sessionId, document: matched } : undefined;
});

export const targetHomes = Effect.fnUntraced(function* (
  fleet: TargetRosterSource,
  scope: HostSessionScope | undefined,
) {
  const target = yield* targetHomeDocument(fleet, scope);
  if (!target) return {};
  return { pointer: target.document.projectHome ?? null };
});
