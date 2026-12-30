import { expect, test } from "vite-plus/test";
import { prove } from "../../src/outcome.ts";

const wrong = prove(
  async () => {},
  async () => void expect(1).toBe(2),
);
test(
  "runs",
  prove(
    async () => {},
    async () => void expect(1).toBe(1),
  ),
);
test.skip("skipped", wrong);
test.fails("known fault", wrong);
test("not a proof", () => {
  expect(1).toBe(1);
});
