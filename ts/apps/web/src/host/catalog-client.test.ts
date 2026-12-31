import { tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { expect, test } from "vite-plus/test";
import { opResponseSchema } from "./catalog-client";

test("a host-local row with a published type is read through that schema, the one GET /ops serves", async () => {
  const row = tsOnlyOperationCatalog.find((r) => r.key === "host.topology")!;
  expect(row.responseSchemaJson).toBeTruthy();
  const web = await opResponseSchema("host.topology");
  expect(web.safeParse({ observedAtUtc: 123, sessions: [] }).success).toBe(false);
  const issues = web.safeParse({ observedAtUtc: "now", sessions: [{ sessionId: 42 }] }).error
    ?.issues;
  expect(issues?.some((i) => i.path.join(".") === "sessions.0.sessionId")).toBe(true);
});
