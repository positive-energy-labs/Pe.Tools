import { describe, expect, it } from "vite-plus/test";
import { GRID_SURFACE, type GridSurfaceContract } from "../src/grid/index.tsx";

describe("@pe/ui/grid contract stub", () => {
  it("exports the grid surface contract", () => {
    const surface: GridSurfaceContract = GRID_SURFACE;
    expect(surface.family).toBe("grid");
  });
});
