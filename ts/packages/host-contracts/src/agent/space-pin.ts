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
 * Asks the host to derive the verdict: it replays a `clearance` question (C# `SweepClearanceRequest`
 * minus `polyline`, which is the pin's own `path`) over the pinned observation. Pe.Space validates
 * the payload; the host copies verdict, value and witness from that answer, never from the caller.
 */
const derivedRequestSchema = z.strictObject({
  derive: z.literal("clearance"),
  clearance: z
    .record(z.string(), z.unknown())
    .refine((c) => !Object.hasOwn(c, "polyline"), "The pin path is the swept polyline"),
});

/** What the pin keeps: who measured, and for a host verdict the exact question it replayed. */
export const spacePinMeasurementSchema = z.discriminatedUnion("by", [
  sampledMeasurementSchema.extend({ by: z.literal("caller") }),
  z.strictObject({
    by: z.literal("host"),
    verdict: z.enum(["full-clear", "full-blocked", "unknown"]),
    /** Smallest surface gap among blocking segments; null when no surface was within clearance. */
    valueFt: z.number().nullable(),
    method: z.literal("clearance-replay"),
    clearance: z.record(z.string(), z.unknown()),
    /** The nearest blocking element's native Handle, or the unverified shell for `unknown`. */
    witness: z.unknown().nullable(),
  }),
]);

/**
 * Host internal feet. A pin saves the evaluated picture, independent of subsequent Page changes.
 * Pinning is a live-view act: the exact `observationId` (with its basis) names the evidence, and a
 * History point is named only by the request header, where every write (this one included) is refused.
 */
const pinFields = spaceSceneAnswerSchema.pick({ omissions: true }).extend({
  selection: z.strictObject({ basis: documentBasisSchema, observationId: spaceSceneSchema }),
  scene: spaceSceneSchema,
  subject: spaceElementKeySchema,
  path: z.array(z.tuple([z.number(), z.number(), z.number()])).min(2),
  stationFt: z.number().nonnegative(),
  section: sceneSectionSchema,
  camera: orbitViewportSchema,
});
const onPath = ({ stationFt, path }: z.output<typeof pinFields>) => {
  const length = path
    .slice(1)
    .reduce((sum, p, i) => sum + Math.hypot(...p.map((v, j) => v - path[i]![j]!)), 0);
  return length > 0 && Number.isFinite(length) && stationFt <= length;
};

export const spacePinInputSchema = pinFields
  .extend({ measurement: z.union([sampledMeasurementSchema, derivedRequestSchema]) })
  .refine(onPath, "Station must lie on the path");

export const spacePinSchema = pinFields
  .extend({ measurement: spacePinMeasurementSchema, id: z.uuid() })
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
