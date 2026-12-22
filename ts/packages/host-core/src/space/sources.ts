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
  basis: documentBasisSchema.nullable(),
  availability: z.enum(["loaded", "unloaded", "unavailable"]),
  toHost: z.array(z.number().refine(Number.isFinite)).length(16),
  openWorksets: z.string(),
});
type SpaceSource = z.output<typeof sourceSchema>;

const sourceRevisionSchema = z.looseObject({
  kind: z.enum(["observed", "unavailable"]),
  changeRevision: z.int().nullish(),
  version: z.string().nullish(),
  reason: z.enum(["not-recorded", "source-unread", "nested"]).nullish(),
  opening: openFenceSchema.nullish(),
  basis: documentBasisSchema.nullish(),
});

export const wirePlacementSchema = z.looseObject({
  hostDocumentKey: documentKeySchema,
  linkUniqueId: z.string().min(1).nullish(),
});

export const sourceObservationSchema = z.looseObject({
  placement: wirePlacementSchema,
  documentKey: documentKeySchema.nullish(),
  revision: sourceRevisionSchema,
  toHost: z.array(z.number()),
  availability: z.enum(["loaded", "unloaded", "unavailable"]),
  openWorksets: z.string(),
});
type SourceObservation = z.output<typeof sourceObservationSchema>;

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

export const completeSource = (row: unknown): row is SpaceSource => {
  const parsed = sourceSchema.safeParse(row);
  return parsed.success && (parsed.data.availability === "loaded") === (parsed.data.basis !== null);
};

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

export const sourcesKey = (sources: ReadonlyArray<SourceObservation>) =>
  canonicalRouteInput(
    sources
      .map(sourceIdentityOf)
      .map((s) => ({ order: canonicalRouteInput(s.placement), s }))
      .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
      .map(({ s }) => s),
  );
