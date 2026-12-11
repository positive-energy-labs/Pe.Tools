import { expect, test } from "vite-plus/test";
import { reachOf } from "./desk";

test("reachOf has only spine rail and whole desk reaches (ADR 0068)", () => {
  expect(reachOf({ tool: false, down: false })).toBe("whole");
  expect(reachOf({ tool: false, down: true })).toBe("whole");
  expect(reachOf({ tool: true, down: true })).toBe("whole");
  expect(reachOf({ tool: true, down: false })).toBe("rail");
});
