/**
 * One model state's sources (the host and each link placement) as a Space capture records them and
 * as Revit reports them now. A capture's manifest keeps a reduced row per source for its own
 * bindings; live-state compares the full C# `SourceObservation`s, as `SameSources` does.
 *
 * Portable: no Node module.
 */
import {
  canonicalRouteInput,
  documentBasisSchema,
  documentKeySchema,
  openFenceSchema,
} from "@pe/host-contracts/agent";
import { z } from "zod";

const placementSchema = z.strictObject({
  hostDocumentKey: documentKeySchema,
  linkUniqueId: z.string().min(1).nullable(),
});
export const sourceSchema = z.strictObject({
  placement: placementSchema,
  /** Present exactly when the source was loaded and read; the full SDK basis it was read at. */
  basis: documentBasisSchema.nullable(),
  availability: z.enum(["loaded", "unloaded", "unavailable"]),
  toHost: z.array(z.number().refine(Number.isFinite)).length(16),
  openWorksets: z.string(),
});
type SpaceSource = z.output<typeof sourceSchema>;

/** C# `SourceRevision` as Newtonsoft writes it (null members omitted). */
const sourceRevisionSchema = z.looseObject({
  kind: z.enum(["observed", "unavailable"]),
  changeRevision: z.int().nullish(),
  /** Revit's document version GUID: a link re-saved at the same change count is another state. */
  version: z.string().nullish(),
  reason: z.enum(["not-recorded", "source-unread", "nested"]).nullish(),
  opening: openFenceSchema.nullish(),
  basis: documentBasisSchema.nullish(),
});

/** C# `Placement` as Newtonsoft writes it: the host document and, for a link, its instance UniqueId. */
export const wirePlacementSchema = z.looseObject({
  hostDocumentKey: documentKeySchema,
  linkUniqueId: z.string().min(1).nullish(),
});

/** C# `SourceObservation` as Newtonsoft writes it (null members omitted): a capture's or Revit's now. */
export const sourceObservationSchema = z.looseObject({
  placement: wirePlacementSchema,
  documentKey: documentKeySchema.nullish(),
  revision: sourceRevisionSchema,
  toHost: z.array(z.number()),
  availability: z.enum(["loaded", "unloaded", "unavailable"]),
  openWorksets: z.string(),
});
type SourceObservation = z.output<typeof sourceObservationSchema>;

/** The one projection of a C# `SourceObservation` onto the source row a manifest keeps and compares. */
export const sourceReadingOf = (s: SourceObservation) => ({
  placement: {
    hostDocumentKey: s.placement.hostDocumentKey,
    linkUniqueId: s.placement.linkUniqueId ?? null,
  },
  basis: s.availability === "loaded" ? (s.revision.basis ?? null) : null,
  availability: s.availability,
  toHost: s.toHost,
  openWorksets: s.openWorksets,
});

/** A source row as a manifest admits one: a basis exactly when loaded, a finite 4×4 placement. */
export const completeSource = (row: unknown): row is SpaceSource => {
  const parsed = sourceSchema.safeParse(row);
  return parsed.success && (parsed.data.availability === "loaded") === (parsed.data.basis !== null);
};

/**
 * Every member C# `SourceObservations.SameSources` compares, each spelled once (an omitted member
 * is null): placement, document, the full revision (kind, change count, version, reason, opening,
 * basis), availability, transform and open worksets. Unknown wire members are no part of it.
 */
const sourceIdentityOf = (s: SourceObservation) => ({
  placement: {
    hostDocumentKey: s.placement.hostDocumentKey,
    linkUniqueId: s.placement.linkUniqueId ?? null,
  },
  documentKey: s.documentKey ?? null,
  revision: {
    kind: s.revision.kind,
    changeRevision: s.revision.changeRevision ?? null,
    version: s.revision.version ?? null,
    reason: s.revision.reason ?? null,
    opening: s.revision.opening ?? null,
    basis: s.revision.basis ?? null,
  },
  availability: s.availability,
  toHost: s.toHost,
  openWorksets: s.openWorksets,
});

/**
 * Every source of one model state compared whole, as C# `SourceObservations.SameSources` does:
 * each placement once, field for field (`sourceIdentityOf`). Sorted by placement, so a moved,
 * added, removed, reloaded, re-opened or re-versioned placement is another state.
 */
export const sourcesKey = (sources: ReadonlyArray<SourceObservation>) =>
  canonicalRouteInput(
    sources
      .map(sourceIdentityOf)
      .map((s) => ({ order: canonicalRouteInput(s.placement), s }))
      .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
      .map(({ s }) => s),
  );
