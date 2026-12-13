import { z } from "zod";
import { subjectRefCodeSchema, type SubjectRefCode } from "../subject-ref.ts";
import { viewportKey, viewportSchema } from "../page-keys.ts";
import { sceneViewSchema } from "../scene-view.ts";

/*
 * The picture slot (ADR 0035 rules 1 and 2). A scope is a SubjectRef set, a box or a prism with a
 * frame; it is a scope, never an identity. Marks are a closed set the kernel draws on a subject's
 * geometry or at model coordinates. The kernel resolves every SubjectRef to geometry itself: a
 * route declares no translator, no element-key regex and no selection-string bridge.
 */

/** Model feet, z up (the scene's host-internal frame). */
export type Vec3 = readonly [number, number, number];
export type Vec2 = readonly [number, number];
/** A plane frame: `z` is `x × y`. */
export interface Frame {
  readonly origin: Vec3;
  readonly x: Vec3;
  readonly y: Vec3;
}

export type PictureScope =
  | { readonly kind: "subjects"; readonly refs: readonly SubjectRefCode[] }
  | { readonly kind: "box"; readonly min: Vec3; readonly max: Vec3 }
  /** A polygon in the frame's plane, extruded along the frame's `z` between `depth[0]` and `depth[1]`. */
  | {
      readonly kind: "prism";
      readonly frame: Frame;
      readonly polygon: readonly Vec2[];
      readonly depth: Vec2;
    };

/** Closed set of illustration forms: ring, outline, bar, volume, plus a label. */
export const MARK_KINDS = ["ring", "outline", "bar", "volume", "label"] as const;
export type MarkKind = (typeof MARK_KINDS)[number];

/** Where a mark sits: on a subject's geometry (the kernel resolves it), or at model coordinates. */
export type MarkAt =
  | SubjectRefCode
  | { readonly point: Vec3 }
  | { readonly from: Vec3; readonly to: Vec3 };

export interface Mark {
  readonly kind: MarkKind;
  readonly at: MarkAt;
  /** A design token (`viz-1`) or six-digit hex; the kernel's inks resolve it. */
  readonly ink?: string;
  readonly says?: string;
}

/** Plan coordinates are model XY in feet. Registration locates three corners of the PNG. */
export type XY = readonly [number, number];
export type PlanRaster = {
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

/** How context around the scope draws: off, as lines, or as glass surfaces. One key; no layer aliases it. */
export const PICTURE_CONTEXT = ["off", "lines", "glass"] as const;
/**
 * The pose the kernel owns for every picture: the camera, the section, the context reach and how it
 * draws, the layers on, the encoding and the picture mode. `layers: "default"` is the picture's own
 * default set (its layer options not marked off); `encoding: ""` is its own default encoding.
 */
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
