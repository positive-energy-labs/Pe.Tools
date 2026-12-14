import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { read, StateRejected } from "@pe/host-contracts/node/kinds";
import { expect, test } from "vite-plus/test";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { rejectedUpdateLookup, updateAdmissionKind } from "../src/update-record.ts";

test("rejected update state supplies only an SDK lookup and never a host admission", () => {
  const root = stateFixture(mkdtempSync(join(tmpdir(), "pe-update-")));
  const file = updateAdmissionKind.in(root);
  const requestId = randomUUID();
  const planId = randomUUID();
  const bytes = JSON.stringify({
    requestId,
    planId,
    admittedAtUtc: new Date().toISOString(),
    receiptObservedAtUtc: null,
    receipt: { requestId, planId, state: "running" },
    automatic: true,
  });
  writeFileSync(file.path, bytes);
  expect(read(file)).toMatchObject({ kind: "unavailable", error: expect.any(StateRejected) });
  expect(rejectedUpdateLookup(file)).toEqual({ requestId, planId });
  expect(readFileSync(file.path, "utf8")).toBe(bytes);
  writeFileSync(file.path, JSON.stringify({ requestId, planId: "invalid" }));
  expect(rejectedUpdateLookup(file)).toBeNull();
});
