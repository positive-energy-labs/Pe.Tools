/**
 * One model state's sources (the host and each link placement) as a Space capture records them and
 * as Revit reports them now. A capture's manifest keeps these rows; live-state compares them whole.
 *
 * Portable: no Node module.
 */
import {
  canonicalRouteInput,
  documentBasisSchema,
  documentKeySchema,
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

/** C# `SourceObservation` as Newtonsoft writes it (null members omitted): a capture's or Revit's now. */
export const sourceObservationSchema = z.looseObject({
  placement: z.looseObject({
    hostDocumentKey: documentKeySchema,
    linkUniqueId: z.string().min(1).nullish(),
  }),
  revision: z.looseObject({ basis: documentBasisSchema.nullish() }).nullish(),
  toHost: z.array(z.number()),
  availability: z.enum(["loaded", "unloaded", "unavailable"]),
  openWorksets: z.string().nullish(),
});

/** The one projection of a C# `SourceObservation` onto the source row a manifest keeps and compares. */
export const sourceReadingOf = (s: z.output<typeof sourceObservationSchema>) => ({
  placement: {
    hostDocumentKey: s.placement.hostDocumentKey,
    linkUniqueId: s.placement.linkUniqueId ?? null,
  },
  basis: s.availability === "loaded" ? (s.revision?.basis ?? null) : null,
  availability: s.availability,
  toHost: s.toHost,
  openWorksets: s.openWorksets ?? "",
});

/** A source row as a manifest admits one: a basis exactly when loaded, a finite 4×4 placement. */
export const completeSource = (row: unknown): row is SpaceSource => {
  const parsed = sourceSchema.safeParse(row);
  return parsed.success && (parsed.data.availability === "loaded") === (parsed.data.basis !== null);
};

/**
 * Every source of one model state compared whole, as C# `SourceObservations.SameSources` does:
 * each placement once, with its basis, availability, transform and open worksets. Sorted by
 * placement, so a moved, added, removed, reloaded or re-opened placement is another state.
 */
export const sourcesKey = (sources: ReadonlyArray<SpaceSource>) =>
  canonicalRouteInput(
    sources
      .map((s) => ({ order: canonicalRouteInput(s.placement), s }))
      .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
      .map(({ s }) => s),
  );
