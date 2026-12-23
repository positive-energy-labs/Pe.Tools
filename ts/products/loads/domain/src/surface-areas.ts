import type { House, HouseSurface } from "@pe/loads-contract/house";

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

export function windExposedArea(surface: HouseSurface, buffers: House["bufferSpaces"]) {
  if (surface.kind === "exterior-wall") return surface.areaSquareFeet;
  if (surface.kind !== "partition-wall" && surface.kind !== "below-grade-wall") return 0;
  const beyond =
    surface.kind === "partition-wall" ? surface.bufferSpaceId : surface.aboveGradeBufferSpaceId;
  const buffer = buffers.find(({ id }) => id === beyond);
  const exposed =
    beyond === null || (buffer?.kind === "garage" && buffer.doorOpen === "hours-a-day");
  return exposed ? areaForOpenings(surface) : 0;
}
