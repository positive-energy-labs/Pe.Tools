import { z } from "zod";
import type { RevitDetailSpaceScene } from "../../generated/host-ops.generated.ts";
import { nativeResponseDefinitionSchema, nativeResponseSchema } from "../native-schemas.ts";
import { documentBasisSchema } from "./document-key.ts";
import { orbitViewportSchema } from "./page-keys.ts";
import { spaceElementKeySchema } from "./routes/space.ts";
import { sceneSectionSchema } from "./scene-view.ts";
import { spaceSceneSchema } from "./space-view.ts";

const coverageGapSchema =
  nativeResponseDefinitionSchema<RevitDetailSpaceScene.Artifact.CoverageGap>(
    "revit.detail.space-scene",
    "CoverageGap",
    "artifact",
  ).refine(
    ({ box }) => !box || (box.minX <= box.maxX && box.minY <= box.maxY && box.minZ <= box.maxZ),
    "A gap's box needs ordered minimum and maximum coordinates",
  );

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

const sampledMeasurementSchema = z.strictObject({
  valueFt: z.number(),
  method: z.string().trim().min(1),
  verdict: z.enum(["sampled-gap", "unknown"]),
});

const sweptProfileSchema = z.strictObject({
  widthFt: z.number().positive(),
  heightFt: z.number().positive(),
  clearanceFt: z.number().nonnegative(),
});

const derivedRequestSchema = z.strictObject({
  derive: z.literal("clearance"),
  clearance: sweptProfileSchema,
});

export const spacePinMeasurementSchema = z.discriminatedUnion("by", [
  sampledMeasurementSchema.extend({ by: z.literal("caller") }),
  z.strictObject({
    by: z.literal("host"),
    verdict: z.enum(["full-clear", "full-blocked", "sampled-gap", "unknown"]),
    valueFt: z.number().nullable(),
    method: z.literal("engine-sweep"),
    clearance: sweptProfileSchema,
    obstructions: z.array(z.unknown()),
  }),
]);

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
