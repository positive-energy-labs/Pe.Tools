import { describe, expect, it } from "vite-plus/test";
import { TACTILE_SURFACE, type TactileSurfaceContract } from "../src/tactile/index.tsx";

describe("@pe/ui/tactile contract stub", () => {
  it("exports the tactile surface contract", () => {
    const surface: TactileSurfaceContract = TACTILE_SURFACE;
    expect(surface.family).toBe("tactile");
  });
});
