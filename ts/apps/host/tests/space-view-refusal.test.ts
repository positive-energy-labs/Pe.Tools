import { expect, test } from "vite-plus/test";
import { spaceViewSchema, emptySpaceCut } from "@pe/host-contracts/agent/space-view";

const common = {
  scene: "a".repeat(64),
  camera: [0, 0, 10],
  target: [0, 0, 0],
  hidden: [],
  isolated: null,
  selected: null,
};
const v1 = {
  version: 1,
  ...common,
  polyline: [
    [0, 0],
    [1, 0],
  ],
  closed: false,
  offset: 0,
  keepInside: true,
};

test("Space saved-view decode accepts v2 and refuses v1 without converting it", () => {
  expect(spaceViewSchema.safeParse(v1).success).toBe(false);
  expect(
    spaceViewSchema.safeParse({
      version: 2,
      ...common,
      cuts: { top: emptySpaceCut, north: emptySpaceCut, east: emptySpaceCut },
    }).success,
  ).toBe(true);
});
