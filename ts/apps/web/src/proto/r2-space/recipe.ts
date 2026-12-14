import { orbitViewportSchema } from "@pe/host-contracts/agent";
import { z } from "zod";
import { lengthOf } from "./geometry";
import { artifactId, corridor, xyz, profile } from "./engine-client";

const recipeSchema = z
  .object({
    version: z.literal(2),
    scene: z.enum([artifactId, "fixture-v1"]),
    frame: z.literal("revit-internal-feet-z-up"),
    events: z.array(z.literal("remove-rv7")).max(1),
    camera: orbitViewportSchema.refine((c) => c.zoom > 0 && c.zoom <= 100),
    cuts: z
      .array(z.number())
      .length(6)
      .refine((b) =>
        [0, 1, 2].every(
          (i) => b[i] >= corridor[i] && b[i] < b[i + 3] && b[i + 3] <= corridor[i + 3],
        ),
      ),
    layers: z.array(z.string().max(80)).max(64),
    ghost: z.boolean(),
    profile: z.object({
      widthFt: z.literal(profile.widthFt),
      heightFt: z.literal(profile.heightFt),
      clearanceFt: z.literal(profile.clearanceFt),
    }),
    path: z.array(xyz).min(2).max(4096),
    via: xyz.nullable(),
    station: z.number().nonnegative(),
    pins: z
      .array(z.object({ station: z.number().nonnegative(), subject: z.string().nullable() }))
      .max(12),
    subjects: z.array(z.string()).max(12),
    omissions: z.object({ links: z.literal(3), witnesses: z.number().nonnegative() }),
    receipt: z.object({
      status: z.literal("UNKNOWN"),
      legCount: z.number(),
      verified: z.boolean(),
      gapFt: z.number().nullable(),
      relation: z.string().nullable(),
    }),
  })
  .refine((r) => {
    const total = lengthOf(r.path) + 1e-8;
    return (
      r.station <= total &&
      r.pins.every((p) => p.station <= total) &&
      r.receipt.legCount === r.path.length - 1
    );
  });
export type Recipe = z.infer<typeof recipeSchema>;
export const home: Recipe["camera"] = {
  kind: "orbit",
  projection: "parallel",
  pivot: [449, 681.35, 14.4],
  zoom: 1.12,
  yaw: -70,
  elev: 30,
};
async function hash(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function encode(input: Recipe) {
  const data = JSON.stringify(recipeSchema.parse(input));
  return "v2." + (await hash(data)) + "." + data;
}
export async function decode(input: string) {
  const data = input.slice(68);
  if (
    input[67] !== "." ||
    !input.startsWith("v2.") ||
    input.length > 50000 ||
    input.slice(3, 67) !== (await hash(data))
  )
    throw Error("Invalid picture hash");
  return recipeSchema.parse(JSON.parse(data));
}
