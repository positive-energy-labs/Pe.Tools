import { expect, test } from "vite-plus/test";
import { activityTime } from "./timeline";

test("activity time treats ISO and epoch stamps alike and labels invalid stamps", () => {
  const iso = "2026-11-12T15:00:00Z";
  expect(activityTime(iso)).toBe(activityTime(Date.parse(iso)));
  expect(activityTime("not a time")).toBe("Time unavailable");
  expect(activityTime(NaN)).toBe("Time unavailable");
});
