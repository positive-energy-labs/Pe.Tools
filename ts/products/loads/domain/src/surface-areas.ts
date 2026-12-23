import type { HouseSurface } from "@pe/loads-contract/house";

const SHALLOWEST_BURIAL_FEET = 2;

export function wallSplitAtGrade(wall: Extract<HouseSurface, { kind: "below-grade-wall" }>) {
  const buried =
    wall.depthBelowGradeFeet < SHALLOWEST_BURIAL_FEET
      ? 0
      : Math.min(wall.depthBelowGradeFeet, wall.heightFeet);
  return {
    aboveGrade: wall.lengthFeet * (wall.heightFeet - buried),
    belowGrade: wall.lengthFeet * buried,
  };
}

export const areaForOpenings = (surface: HouseSurface) =>
  surface.kind === "below-grade-wall"
    ? wallSplitAtGrade(surface).aboveGrade
    : surface.areaSquareFeet;

export const windExposedArea = (surface: HouseSurface) =>
  surface.kind === "exterior-wall" ||
  (surface.kind === "below-grade-wall" && surface.aboveGradeBufferSpaceId === null)
    ? areaForOpenings(surface)
    : 0;
