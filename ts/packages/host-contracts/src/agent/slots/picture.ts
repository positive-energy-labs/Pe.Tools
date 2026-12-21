import { z } from "zod";
import { viewportKey, viewportSchema } from "../page-keys.ts";
import { sceneViewSchema } from "../scene-view.ts";
import { subjectRefCodeSchema, type SubjectRefCode } from "../subject-ref.ts";

export type Vec3 = readonly [number, number, number];
type Vec2 = readonly [number, number];
interface Frame {
  readonly origin: Vec3;
  readonly x: Vec3;
  readonly y: Vec3;
}

export type PictureScope =
  | { readonly kind: "subjects"; readonly refs: readonly SubjectRefCode[] }
  | { readonly kind: "box"; readonly min: Vec3; readonly max: Vec3 }
  | {
      readonly kind: "prism";
      readonly frame: Frame;
      readonly polygon: readonly Vec2[];
      readonly depth: Vec2;
    };

const MARK_KINDS = ["ring", "outline", "bar", "volume", "label"] as const;
type MarkKind = (typeof MARK_KINDS)[number];

type MarkAt =
  | SubjectRefCode
  | { readonly point: Vec3 }
  | { readonly from: Vec3; readonly to: Vec3 };

export interface Mark {
  readonly kind: MarkKind;
  readonly at: MarkAt;
  readonly ink?: string;
  readonly says?: string;
}

export type XY = readonly [number, number];
type PlanRaster = {
  readonly href: string;
  readonly registration: {
    readonly width: number;
    readonly height: number;
    readonly topLeft: XY;
    readonly topRight: XY;
    readonly bottomLeft: XY;
  };
};
export type PlanPicture = {
  readonly raster: PlanRaster | null;
  readonly polygons: readonly {
    readonly subject: SubjectRefCode;
    readonly rings: readonly (readonly XY[])[];
    readonly ink?: string;
  }[];
};

const vec3 = z.tuple([z.number(), z.number(), z.number()]).readonly();
export const markSchema = z.strictObject({
  kind: z.enum(MARK_KINDS),
  at: z.union([
    subjectRefCodeSchema,
    z.strictObject({ point: vec3 }),
    z.strictObject({ from: vec3, to: vec3 }),
  ]),
  ink: z.string().min(1).optional(),
  says: z.string().optional(),
});

const PICTURE_CONTEXT = ["off", "lines", "glass"] as const;
export const picturePoseSchemas = {
  contextRadiusFt: z.number().min(0).max(64).default(10),
  sceneView: sceneViewSchema.default({ preset: "all", section: null }),
  viewport: viewportKey(viewportSchema),
  context: z.enum(PICTURE_CONTEXT).default("glass"),
  layers: z
    .union([z.array(z.string().min(1).max(200)).max(64), z.literal("default")])
    .default("default"),
  encoding: z.string().max(200).default(""),
  picture: z.string().min(1).max(200).default("model"),
};
