import { expect, test } from "vite-plus/test";
import {
  FAMILY_MODEL_SCHEMA,
  FAMILY_PATCH_SCHEMA,
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  documentKeySchema,
  routeAddress,
} from "@pe/host-contracts/agent";
import {
  familyFoundryHref,
  parseBatchScheduleFiles,
  parseScheduleApplyOutcome,
  podMemberKind,
} from "./actions.tsx";

test("podMemberKind classifies schedule, schedule-batch, family, and other specs", () => {
  expect(podMemberKind(SCHEDULE_PROFILE_SCHEMA)).toBe("schedule");
  expect(podMemberKind(SCHEDULE_BATCH_SCHEMA)).toBe("schedule-batch");
  expect(podMemberKind(FAMILY_MODEL_SCHEMA)).toBe("family");
  expect(podMemberKind(FAMILY_PATCH_SCHEMA)).toBe("family");
  expect(podMemberKind(null, JSON.stringify({ ScheduleFiles: ["schedules/a.json"] }))).toBe(
    "schedule-batch",
  );
  expect(podMemberKind("/schemas/other.json", "{}")).toBe("other");
});

test("parseBatchScheduleFiles normalizes separators and settings prefix", () => {
  const draft = JSON.stringify({
    $schema: SCHEDULE_BATCH_SCHEMA,
    ScheduleFiles: ["schedules/a.json", "schedules\\b.json", "settings/schedules/c.json"],
  });
  expect(parseBatchScheduleFiles(draft)).toEqual([
    "settings/schedules/a.json",
    "settings/schedules/b.json",
    "settings/schedules/c.json",
  ]);
  expect(parseBatchScheduleFiles("not json")).toEqual([]);
});

test("parseScheduleApplyOutcome preserves per-member partial failure receipts", () => {
  const parsed = parseScheduleApplyOutcome({
    executionContext: {
      key: "project:file:c:/models/test.rvt",
      fence: { incarnationId: "test-revit", openId: "o1", keyEpoch: 0 },
    },
    batch: true,
    member: { pod: "p1", path: "settings/batch/all.json" },
    succeeded: 2,
    failed: 1,
    members: [
      {
        pod: "p1",
        path: "settings/schedules/a.json",
        success: true,
        scheduleName: "A",
        appliedFieldCount: 4,
      },
      { pod: "p1", path: "settings/schedules/b.json", success: false, error: "Category not found" },
      {
        pod: "p1",
        path: "settings/schedules/c.json",
        success: true,
        scheduleName: "C",
        appliedFieldCount: 2,
      },
    ],
  });
  expect(parsed).not.toBeNull();
  expect(parsed?.batch).toBe(true);
  expect(parsed?.succeeded).toBe(2);
  expect(parsed?.failed).toBe(1);
  expect(parsed?.members[1]).toMatchObject({
    path: "settings/schedules/b.json",
    success: false,
    error: "Category not found",
  });
});

test("familyFoundryHref preserves bound document target and omits it when Host-only", () => {
  const docKey = documentKeySchema.parse("project:file:c:/models/probehvac.rvt");
  expect(familyFoundryHref(docKey)).toBe(routeAddress("families").link({}, { target: docKey }));
  expect(familyFoundryHref(null)).toBe("/families");
});
