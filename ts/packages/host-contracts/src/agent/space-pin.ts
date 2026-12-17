import { z } from "zod";
import type { RevitDetailSpaceScene } from "../../generated/host-ops.generated.ts";
import { nativeResponseDefinitionSchema, nativeResponseSchema } from "../native-schemas.ts";
import { documentBasisSchema } from "./document-key.ts";
import { orbitViewportSchema } from "./page-keys.ts";
import { spaceElementKeySchema } from "./routes/space.ts";
import { sceneSectionSchema } from "./scene-view.ts";
import { spaceSceneSchema } from "./space-view.ts";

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
  omissions: z.array(
    nativeResponseDefinitionSchema<RevitDetailSpaceScene.Artifact.CoverageGap>(
      "revit.detail.space-sweep",
      "CoverageGap",
    ),
  ),
});

/** Host internal feet. A pin saves the evaluated picture, independent of subsequent Page changes. */
export const spacePinInputSchema = spaceSceneAnswerSchema
  .pick({ omissions: true })
  .extend({
    selection: z
      .strictObject({
        basis: documentBasisSchema,
        observationId: spaceSceneSchema,
        point: z.string().min(1).nullable(),
        intent: z.enum(["live", "saved", "analysis"]),
      })
      .refine((s) => (s.point === null) === (s.intent === "live")),
    scene: spaceSceneSchema,
    subject: spaceElementKeySchema,
    path: z.array(z.tuple([z.number(), z.number(), z.number()])).min(2),
    stationFt: z.number().nonnegative(),
    section: sceneSectionSchema,
    camera: orbitViewportSchema,
    measurement: z.strictObject({
      valueFt: z.number(),
      method: z.string().trim().min(1),
      verdict: z.enum(["sampled-gap", "full-clear", "full-blocked", "unknown"]),
    }),
  })
  .refine(({ stationFt, path }) => {
    const length = path
      .slice(1)
      .reduce((sum, p, i) => sum + Math.hypot(...p.map((v, j) => v - path[i]![j]!)), 0);
    return length > 0 && Number.isFinite(length) && stationFt <= length;
  }, "Station must lie on the path")
  .refine(
    (p) => p.measurement.verdict !== "full-clear" || !p.omissions.length,
    "Omissions cannot certify clearance",
  );

export const spacePinSchema = spacePinInputSchema.safeExtend({ id: z.uuid() });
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
