/**
 * The members of a C# `SpaceObservationSnapshot` whose shape decides what replay may prove, spelled
 * as Newtonsoft writes them (null members omitted, enums as their wire strings). Staging and the
 * manifest both parse a capture through these, so neither admits evidence Pe.Space would refuse.
 *
 * Every supplied extent needs six finite, ordered coordinates: replay reads "does not overlap the
 * ask" as proof of absence, so an inverted, coordinate-less or non-finite box would certify clear.
 * An absent extent (null or omitted) is unknown, and withholds everything it could touch.
 *
 * Portable: no Node module.
 */
import { documentKeySchema } from "@pe/host-contracts/agent";
import { z } from "zod";
import { wirePlacementSchema } from "./sources.ts";

/** C# `int.MaxValue`: the largest count a coverage gap carries. */
const INT32_MAX = 2_147_483_647;

/** C# `Aabb` in host feet. `z.number()` already refuses NaN and ±Infinity. */
const aabbSchema = z
  .strictObject({
    minX: z.number(),
    minY: z.number(),
    minZ: z.number(),
    maxX: z.number(),
    maxY: z.number(),
    maxZ: z.number(),
  })
  .refine((b) => b.minX <= b.maxX && b.minY <= b.maxY && b.minZ <= b.maxZ, {
    message: "bounds need ordered minimum and maximum coordinates",
  });
/** An extent that may be unknown: absent or null, never a malformed box. */
const extentSchema = aabbSchema.nullish();

const coverageReasonSchema = z.enum([
  "source-unread",
  "partial-geometry",
  "failed-geometry",
  "deferred",
  "approximate",
  "nested",
]);
const sourceKindSchema = z.enum(["Host", "RevitLink", "IfcLink"]);
const subjectExclusionSchema = z.looseObject({
  documentKey: documentKeySchema,
  placement: wirePlacementSchema,
  subjectUniqueId: z.string().min(1),
});

/** C# `SpaceCaptureRules`: every list present, no null entry, only defined kinds. */
const captureRulesSchema = z.looseObject({
  sources: z.array(sourceKindSchema),
  categories: z.array(z.string()),
  kinds: z.array(z.enum(["Solid", "Mesh", "Curve2D", "Element"])),
  layers: z.array(z.string()),
  exclusions: z.array(subjectExclusionSchema),
  acquisitionRequested: z.boolean().optional(),
});

const omissionSchema = z.looseObject({
  placement: wirePlacementSchema,
  subjectUniqueId: z.string().min(1).nullish(),
  reason: coverageReasonSchema,
  box: extentSchema,
});

/**
 * C# `SpaceSearch`: the exact axis-aligned boxes one capture searched at one ordered detail under one
 * rule set, and every omission it found, each once. Pe.Space resolves each box's omissions. A
 * focus-only capture records no search at all, never a search without a box.
 */
export const spaceSearchSchema = z.looseObject({
  boxes: z.array(aabbSchema).min(1),
  detail: z.enum(["outline", "mesh", "mesh-with-curves"]),
  rules: captureRulesSchema,
  omissions: z.array(omissionSchema),
});

/**
 * C# `CoverageGap`: one subject, or (subject absent) a whole placement. A placement's deferrals are
 * one gap counting them all, bounded by their union or unbounded when any extent is unknown.
 */
export const coverageGapSchema = z.looseObject({
  placement: wirePlacementSchema,
  subjectUniqueId: z.string().min(1).nullish(),
  reason: coverageReasonSchema,
  /** C# `int Count`: a JSON integer in positive Int32 range, as Pe.Space reads it. */
  count: z.int().min(1).max(INT32_MAX),
  box: extentSchema,
});

type WireSearch = z.output<typeof spaceSearchSchema>;
type WireCoverageGap = z.output<typeof coverageGapSchema>;
const placementKey = (p: z.output<typeof wirePlacementSchema>) =>
  JSON.stringify([p.hostDocumentKey, p.linkUniqueId ?? null]);
const isPlacementDeferral = (g: WireCoverageGap) =>
  g.reason === "deferred" && (g.subjectUniqueId ?? null) === null;

/**
 * Pe.Space `SnapshotDefect`'s deferral rules, so neither door admits what replay refuses. The
 * counted total (each subject gap once, every placement-wide gap its own count) fits a C# `int`.
 * A capture that searched pairs each placement's deferral gap with a deferral omission on that
 * placement: a gap without one claims the search covered what it deferred, and composition would
 * have no deferring box to prove replaced. A focus-only capture (no search) needs no omission.
 */
export const deferralDefect = (snapshot: {
  readonly searches: ReadonlyArray<WireSearch>;
  readonly coverage: ReadonlyArray<WireCoverageGap>;
}): string | null => {
  const deferrals = snapshot.coverage.filter((g) => g.reason === "deferred");
  // A subject gap is a C# record: the same placement, subject, count and box twice is one gap.
  const subjects = new Map(
    deferrals
      .filter((g) => !isPlacementDeferral(g))
      .map((g) => [
        JSON.stringify([placementKey(g.placement), g.subjectUniqueId, g.count, g.box ?? null]),
        g.count,
      ]),
  );
  const placementWide = deferrals.filter(isPlacementDeferral).map((g) => g.count);
  const total = [...subjects.values(), ...placementWide].reduce((sum, count) => sum + count, 0);
  if (total > INT32_MAX) return "the snapshot defers more elements than a coverage count can carry";
  if (snapshot.searches.length === 0) return null;
  const omitted = new Set(
    snapshot.searches.flatMap((s) =>
      s.omissions.filter((o) => o.reason === "deferred").map((o) => placementKey(o.placement)),
    ),
  );
  return deferrals.some((g) => isPlacementDeferral(g) && !omitted.has(placementKey(g.placement)))
    ? "a placement's deferral gap needs a deferral omission on that placement in a search"
    : null;
};

/** C# `PlacedSourceSnapshot` and its `PlacedElementRef`s, each with a valid or unknown extent. */
export const placedSourceSchema = z.looseObject({
  sourceIndex: z.int(),
  kind: sourceKindSchema,
  placement: wirePlacementSchema,
  documentKey: documentKeySchema.nullish(),
  elements: z.array(
    z.looseObject({
      elementId: z.int(),
      subjectUniqueId: z.string().min(1),
      chunkSha256: z.string().nullish(),
      outcome: z.enum([
        "acquired",
        "empty",
        "partial",
        "failed",
        "deferred",
        "approximate",
        "outside-scope",
      ]),
      reason: z.enum(["none", "geometry-read", "triangulate", "budget", "unsupported"]),
      hostBox: extentSchema,
    }),
  ),
});

/** C# `FocusReading`. */
export const focusReadingSchema = z.looseObject({
  subject: subjectExclusionSchema,
  status: z.enum(["present", "confirmed-absent"]),
  bounds: extentSchema,
});

/** C# `SpatialEvidence.HostInternalFt`: the one frame a snapshot is recorded in. */
export const SNAPSHOT_FRAME = "host-internal-ft";
