import { expect, it } from "vite-plus/test";
import { product } from "./product.ts";

it("declares Ducts settings under their owner", () => {
  expect(product.homes.settings.owner).toBe("ducts");
});
