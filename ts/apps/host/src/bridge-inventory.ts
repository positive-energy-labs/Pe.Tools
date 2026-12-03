import { addressSchema, documentKeySchema, sameOpenFence } from "@pe/agent-contracts";
import type { BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import type { HostBridgeEvent } from "@pe/host-internal/bridge";

/** Decode native inventory once: detached PathName values are labels, not file addresses. */
export const decodeInventoryState = (state: BridgeStateSnapshot): BridgeStateSnapshot => ({
  ...state,
  openDocuments: state.openDocuments.map((document) => ({
    ...document,
    address: addressSchema.safeParse(document.address).data ?? null,
  })),
});
export const rosterKeys = (state: Pick<BridgeStateSnapshot, "openDocuments">) =>
  state.openDocuments.flatMap((row) => documentKeySchema.safeParse(row.key).data ?? []);
function removedLifetimes(from: BridgeStateSnapshot, to: BridgeStateSnapshot) {
  return rosterKeys({
    openDocuments: from.openDocuments.filter(
      (before) =>
        !to.openDocuments.some(
          (after) =>
            after.key === before.key &&
            after.openId === before.openId &&
            (before.fence && after.fence
              ? sameOpenFence(before.fence, after.fence)
              : before.fence == null && after.fence == null),
        ),
    ),
  });
}

export function rosterChange(
  sessionId: string,
  before: BridgeStateSnapshot,
  after: BridgeStateSnapshot,
) {
  return {
    sessionId,
    kind: "state-sync",
    documents: rosterKeys(after),
    closedDocuments: removedLifetimes(before, after),
    openedDocuments: removedLifetimes(after, before),
    changedDocuments: rosterKeys({
      openDocuments: after.openDocuments.filter((next) =>
        before.openDocuments.some(
          (previous) =>
            previous.key === next.key &&
            (previous.projectHome !== next.projectHome || previous.isActive !== next.isActive),
        ),
      ),
    }),
    docTitle: after.activeDocumentTitle ?? null,
    ...(before.activeDocumentKey !== after.activeDocumentKey
      ? { docChanged: true, prevDocTitle: before.activeDocumentTitle ?? null }
      : {}),
  } satisfies HostBridgeEvent;
}

/**
 * An unreadable list means any document of the session may have changed.
 */
export function changedDocuments(payloadJson: string | null | undefined) {
  try {
    return (
      documentKeySchema
        .array()
        .transform((keys) => ({ changedDocuments: keys }))
        .safeParse(JSON.parse(payloadJson ?? "{}")?.changedDocumentKeys).data ?? {}
    );
  } catch {
    return {};
  }
}
