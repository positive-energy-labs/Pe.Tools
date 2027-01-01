import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { prove } from "../../src/outcome.ts";

test(
  "records revit match and phase timings",
  prove(
    async (scope) => {
      scope.revit("reused");
      await delay(40);
      return 1;
    },
    async (one) => {
      await delay(40);
      expect(one + 1).toBe(2);
    },
  ),
);
