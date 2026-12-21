import { documentKeySchema } from "@pe/host-contracts/agent";
import { z } from "zod";
import { wirePlacementSchema } from "./sources.ts";

const INT32_MAX = 2_147_483_647;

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

export const spaceSearchSchema = z.looseObject({
  boxes: z.array(aabbSchema).min(1),
  detail: z.enum(["outline", "mesh", "mesh-with-curves"]),
  rules: captureRulesSchema,
  omissions: z.array(omissionSchema),
});

export const coverageGapSchema = z.looseObject({
  placement: wirePlacementSchema,
  subjectUniqueId: z.string().min(1).nullish(),
  reason: coverageReasonSchema,
  count: z.int().min(1).max(INT32_MAX),
  box: extentSchema,
});

type WireSearch = z.output<typeof spaceSearchSchema>;
type WireCoverageGap = z.output<typeof coverageGapSchema>;
const placementKey = (p: z.output<typeof wirePlacementSchema>) =>
  JSON.stringify([p.hostDocumentKey, p.linkUniqueId ?? null]);
const isPlacementDeferral = (g: WireCoverageGap) =>
  g.reason === "deferred" && (g.subjectUniqueId ?? null) === null;

export const deferralDefect = (snapshot: {
  readonly searches: ReadonlyArray<WireSearch>;
  readonly coverage: ReadonlyArray<WireCoverageGap>;
}): string | null => {
  const deferrals = snapshot.coverage.filter((g) => g.reason === "deferred");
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

export const focusReadingSchema = z.looseObject({
  subject: subjectExclusionSchema,
  status: z.enum(["present", "confirmed-absent"]),
  bounds: extentSchema,
});

export const SNAPSHOT_FRAME = "host-internal-ft";
