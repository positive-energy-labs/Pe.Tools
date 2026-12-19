import { z } from "zod";
import type { RevitDetailSpaceScene } from "../../generated/host-ops.generated.ts";
import { nativeResponseDefinitionSchema, nativeResponseSchema } from "../native-schemas.ts";
import { documentBasisSchema } from "./document-key.ts";
import { orbitViewportSchema } from "./page-keys.ts";
import { spaceElementKeySchema } from "./routes/space.ts";
import { sceneSectionSchema } from "./scene-view.ts";
import { spaceSceneSchema } from "./space-view.ts";

/**
 * C# `CoverageGap` as generated: its count is a positive Int32 (`[Range]` on the DTO). JSON Schema
 * cannot order a box's corners, so a supplied box is checked here as Pe.Space checks it: an
 * inverted box would read as "outside the ask". An absent box stays unknown.
 */
const coverageGapSchema =
  nativeResponseDefinitionSchema<RevitDetailSpaceScene.Artifact.CoverageGap>(
    "revit.detail.space-scene",
    "CoverageGap",
    "artifact",
  ).refine(
    ({ box }) => !box || (box.minX <= box.maxX && box.minY <= box.maxY && box.minZ <= box.maxZ),
    "A gap's box needs ordered minimum and maximum coordinates",
  );

/** The scene arm of space.query. Reuse the native receipt and per-placement coverage contract. */
export const spaceSceneAnswerSchema = z.strictObject({
  artifact: nativeResponseSchema("revit.detail.space-scene").refine(
    ({ id, evidence }) =>
      spaceSceneSchema.safeParse(id).success &&
      id === evidence.artifact.id &&
      !evidence.staging &&
      spaceSceneSchema.safeParse(evidence.observationId).success,
    "A public projection needs verified scene and observation digests",
  ),
  omissions: z.array(coverageGapSchema),
});

/** A caller's own sample along the path. It can never claim a full verdict. */
const sampledMeasurementSchema = z.strictObject({
  valueFt: z.number(),
  method: z.string().trim().min(1),
  verdict: z.enum(["sampled-gap", "unknown"]),
});

/**
 * The swept profile, and nothing else. The host sweeps it along the pin's own `path` over the whole
 * pinned observation: no caller filter, exclusion or extra key can narrow what the engine sees, so a
 * host verdict is always over the unfiltered world (r-host-derive-filter-launders).
 */
const sweptProfileSchema = z.strictObject({
  widthFt: z.number().positive(),
  heightFt: z.number().positive(),
  clearanceFt: z.number().nonnegative(),
});

/** Asks the host to derive the verdict; Pe.Space decides it, the caller only names the profile. */
const derivedRequestSchema = z.strictObject({
  derive: z.literal("clearance"),
  clearance: sweptProfileSchema,
});

/** What the pin keeps: who measured, and for a host verdict the engine's own answer. */
export const spacePinMeasurementSchema = z.discriminatedUnion("by", [
  sampledMeasurementSchema.extend({ by: z.literal("caller") }),
  z.strictObject({
    by: z.literal("host"),
    /** C# `SweepAnswer.Verdict`: `full-*` only over complete coverage, else `sampled-gap`. */
    verdict: z.enum(["full-clear", "full-blocked", "sampled-gap", "unknown"]),
    /** C# `SweepAnswer.MinClearanceFt`: nearest obstruction distance, null when none. */
    valueFt: z.number().nullable(),
    method: z.literal("engine-sweep"),
    clearance: sweptProfileSchema,
    /** C# `SweepAnswer.Obstructions`: every distinct blocking subject, nearest first. */
    obstructions: z.array(z.unknown()),
  }),
]);

/**
 * Host internal feet. A pin saves the evaluated picture, independent of subsequent Page changes.
 * Pinning is a live-view act: the exact `observationIds` set (with its basis) names the evidence, and a
 * History point is named only by the request header, where every write (this one included) is refused.
 */
const pinFields = spaceSceneAnswerSchema.pick({ omissions: true }).extend({
  selection: z.strictObject({
    basis: documentBasisSchema,
    observationIds: z
      .array(spaceSceneSchema)
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
  scene: spaceSceneSchema,
  subject: spaceElementKeySchema,
  path: z.array(z.tuple([z.number(), z.number(), z.number()])).min(2),
  stationFt: z.number().nonnegative(),
  section: sceneSectionSchema,
  camera: orbitViewportSchema,
});
const onPath = ({ stationFt, path }: Pick<z.output<typeof pinFields>, "stationFt" | "path">) => {
  const length = path
    .slice(1)
    .reduce((sum, p, i) => sum + Math.hypot(...p.map((v, j) => v - path[i]![j]!)), 0);
  return length > 0 && Number.isFinite(length) && stationFt <= length;
};

export const spacePinInputSchema = pinFields
  .extend({
    // As with space.query, the selector names the side. Only observed pins can be stored.
    selection: z.union([
      pinFields.shape.selection,
      z.strictObject({
        alternative: z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() }),
      }),
    ]),
    measurement: z.union([sampledMeasurementSchema, derivedRequestSchema]),
  })
  .refine(onPath, "Station must lie on the path");

export const spacePinSchema = pinFields
  .extend({
    measurement: spacePinMeasurementSchema,
    id: z.uuid(),
    /** When the host kept it (its clock); the Timeline dates the pin by it, never its evidence. */
    pinnedAtMs: z.int().nonnegative(),
  })
  .refine(onPath, "Station must lie on the path")
  .refine(
    (p) => p.measurement.verdict !== "full-clear" || !p.omissions.length,
    "Omissions cannot certify clearance",
  );
export const spacePinReadSchema = z.strictObject({
  pin: spacePinSchema,
  gaps: z.array(
    z.strictObject({
      role: z.enum(["manifest", "scene", "chunk"]),
      sha256: spaceSceneSchema,
      reason: z.enum(["missing", "corrupt"]),
    }),
  ),
});
