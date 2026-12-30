import { expect, test } from "vite-plus/test";
import { prove } from "../../src/outcome.ts";

test(
  "adds",
  prove(
    async () => 1,
    async (one) => {
      expect(one + 1).toBe(2);
    },
  ),
);
