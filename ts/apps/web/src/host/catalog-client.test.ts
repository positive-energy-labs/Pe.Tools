import { tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { expect, test } from "vite-plus/test";
import { opResponseSchema } from "./catalog-client";

const RUN = "0f3c8a52-6c41-4d8e-9f0b-7a2e1c5d9b10";
const TRIAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba1";

test("a host-local row with a published type is read through that schema, the one GET /ops serves", async () => {
  const row = tsOnlyOperationCatalog.find((r) => r.key === "rehearsal.run")!;
  expect(row.responseSchemaJson).toBeTruthy();
  const web = await opResponseSchema("rehearsal.run");
  // The host-local guard accepted any object; the published RehearsalOutcome refuses a non-numeric
  // created id, a non-UUID run and a leaked staging receipt (lift review CE-L4b).
  expect(
    web.safeParse({
      run: "not-even-a-uuid",
      createdElementIds: [TRIAL_DUCT],
      region: { token: "leaked", chunks: [] },
    }).success,
  ).toBe(false);
  const issues = web.safeParse({ run: RUN, createdElementIds: [TRIAL_DUCT], region: null }).error
    ?.issues;
  expect(issues?.some((i) => i.path.join(".") === "createdElementIds.0")).toBe(true);
});
