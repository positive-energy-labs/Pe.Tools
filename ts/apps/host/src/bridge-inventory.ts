import { addressSchema, documentKeySchema, sameOpenFence } from "@pe/agent-contracts";
import {
  bridgeDocumentLineageEventSchema,
  DOCUMENT_IDENTITY_AUTHORITY,
  type BridgeStateSnapshot,
} from "@pe/host-contracts/contracts";
import type { HostBridgeEvent } from "@pe/host-internal/bridge";
import { Schema } from "effect";

const optionalText = Schema.optional(Schema.NullOr(Schema.String));
const document = Schema.Struct({
  openId: Schema.String,
  key: Schema.String,
  fence: Schema.Struct({
    incarnationId: Schema.String,
    openId: Schema.String,
    keyEpoch: Schema.Int,
  }),
  title: Schema.String,
  path: Schema.NullOr(Schema.String),
  centralPath: optionalText,
  persistence: Schema.Literals(["cloud", "local-workshared", "local", "unsaved"]),
  window: Schema.NullOr(Schema.Literals(["windowed", "headless"])),
  isActive: Schema.Boolean,
  isFamily: Schema.Boolean,
  isWorkshared: Schema.optional(Schema.NullOr(Schema.Boolean)),
  isDetached: Schema.optional(Schema.NullOr(Schema.Boolean)),
  modelGuid: optionalText,
  projectGuid: optionalText,
  projectHome: optionalText,
  changeRevision: Schema.Int,
  stamp: Schema.Struct({ isModified: Schema.Boolean }),
});

export const sdkInventoryFrame = Schema.Struct({
  incarnationId: Schema.String,
  seq: Schema.Int,
  documents: Schema.Array(document),
  lineage: Schema.Array(bridgeDocumentLineageEventSchema),
  modal: Schema.NullOr(
    Schema.Struct({
      title: Schema.String,
      class: Schema.String,
      handle: Schema.NullOr(Schema.String),
      waitingObservationId: optionalText,
      waitingMessage: optionalText,
    }),
  ),
  removedOpenIds: Schema.optional(Schema.Array(Schema.String)),
});
type InventoryFrame = typeof sdkInventoryFrame.Type;
export type SdkInventory = Pick<InventoryFrame, "incarnationId" | "seq" | "modal" | "lineage"> & {
  readonly documents: ReadonlyMap<string, typeof document.Type>;
};

export function applySdkInventory(
  previous: SdkInventory | undefined,
  event: string,
  frame: InventoryFrame,
): SdkInventory {
  const prior = event === "snapshot" ? undefined : previous;
  const documents = new Map(prior?.documents);
  for (const id of frame.removedOpenIds ?? []) documents.delete(id);
  for (const row of frame.documents) documents.set(row.openId, row);
  return {
    incarnationId: frame.incarnationId,
    seq: frame.seq,
    documents,
    lineage: prior ? [...prior.lineage, ...frame.lineage] : frame.lineage,
    modal: frame.modal,
  };
}

export function sdkInventoryState(
  inventory: SdkInventory,
  year: number,
  observedAt: number,
): BridgeStateSnapshot {
  const rows = [...inventory.documents.values()];
  const active = rows.find((row) => row.isActive);
  return {
    activeDocumentCloudModelGuid: active?.modelGuid ?? null,
    activeDocumentCloudModelUrn: null,
    activeDocumentCloudProjectGuid: active?.projectGuid ?? null,
    activeDocumentIsFamilyDocument: active?.isFamily ?? false,
    activeDocumentIsModelInCloud: active?.persistence === "cloud",
    activeDocumentIsWorkshared: active?.isWorkshared ?? false,
    activeDocumentKey: active?.key ?? null,
    activeDocumentObservedAtUnixMs: observedAt,
    activeDocumentPath: active?.path ?? null,
    activeDocumentTitle: active?.title ?? null,
    documentIdentity: DOCUMENT_IDENTITY_AUTHORITY,
    documentLineage: inventory.lineage,
    hasActiveDocument: !!active,
    openDocuments: rows.map((row) => ({
      openId: row.openId,
      key: row.key,
      fence: row.fence,
      kind: row.isFamily ? "family" : "project",
      title: row.title,
      path: row.path,
      address:
        addressSchema.safeParse(row.modelGuid ?? (row.isDetached ? null : row.path)).data ?? null,
      centralPath: row.centralPath,
      persistence: row.persistence,
      window: row.window,
      isFamilyDocument: row.isFamily,
      isActive: row.isActive,
      isModified: row.stamp.isModified,
      changeRevision: row.changeRevision,
      projectHome: row.projectHome ?? null,
    })),
    revitVersion: String(year),
    runtimeAssemblies: [],
    runtimeFramework: "unknown",
    sharedParametersFilename: null,
  };
}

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
