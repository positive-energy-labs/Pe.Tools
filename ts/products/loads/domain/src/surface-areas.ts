import type { House, HouseSurface } from "@pe/loads-contract/house";

const SHALLOWEST_BURIAL_FEET = 2;

type Slab = Extract<HouseSurface, { kind: "slab" }>;

export const isBuried = (surface: { readonly depthBelowGradeFeet: number }) =>
  surface.depthBelowGradeFeet >= SHALLOWEST_BURIAL_FEET;

export const losesHeatAtEdge = (surface: HouseSurface): surface is Slab =>
  surface.kind === "slab" && !isBuried(surface);

function wallSplitAtGrade(wall: Extract<HouseSurface, { kind: "below-grade-wall" }>) {
  const buried = isBuried(wall) ? Math.min(wall.depthBelowGradeFeet, wall.heightFeet) : 0;
  return {
    aboveGrade: wall.lengthFeet * (wall.heightFeet - buried),
    belowGrade: wall.lengthFeet * buried,
  };
}

const areaInAir = (surface: HouseSurface) =>
  surface.kind === "below-grade-wall"
    ? wallSplitAtGrade(surface).aboveGrade
    : surface.areaSquareFeet;

export const wholeArea = (surface: HouseSurface) =>
  surface.kind === "below-grade-wall"
    ? surface.lengthFeet * surface.heightFeet
    : surface.areaSquareFeet;

export function netAreas(surface: HouseSurface, openingsSquareFeet: number) {
  const inAir = areaInAir(surface) - openingsSquareFeet;
  const buried = surface.kind === "below-grade-wall" ? wallSplitAtGrade(surface).belowGrade : 0;
  return { inAir: Math.max(0, inAir), buried: buried + Math.min(0, inAir) };
}

export function windExposedArea(surface: HouseSurface, buffers: House["bufferSpaces"]) {
  if (surface.kind === "exterior-wall") return surface.areaSquareFeet;
  if (surface.kind !== "partition-wall" && surface.kind !== "below-grade-wall") return 0;
  const beyond =
    surface.kind === "partition-wall" ? surface.bufferSpaceId : surface.aboveGradeBufferSpaceId;
  const buffer = buffers.find(({ id }) => id === beyond);
  const exposed =
    beyond === null || (buffer?.kind === "garage" && buffer.doorOpen === "hours-a-day");
  return exposed ? areaInAir(surface) : 0;
}
