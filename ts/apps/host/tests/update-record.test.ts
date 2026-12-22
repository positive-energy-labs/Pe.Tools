import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updatePlanRefusal } from "@pe/host-contracts/agent";
import { read, StateRejected } from "@pe/host-contracts/node/kinds";
import { expect, test } from "vite-plus/test";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { createUpdateRunner } from "../src/update-route.ts";
import { readReceipt } from "../src/update-sdk.ts";
import { interpretUpdate } from "../src/update-status.ts";
import {
  rejectedUpdateLookup,
  updateAdmissionKind,
  type Receipt,
  type ReceiptLeg,
} from "../src/update-record.ts";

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
  writeFileSync(file.path, JSON.stringify({ requestId, planId: requestId }));
  expect(rejectedUpdateLookup(file)).toBeNull();
});

test("a broken primary progress file stays intact and cannot fall through to a different root or op receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-update-"));
  const ids = { requestId: randomUUID(), planId: randomUUID() };
  const path = join(root, "updates", ids.requestId + ".progress.json");
  mkdirSync(join(root, "updates"));
  writeFileSync(path, "{");
  const run = createUpdateRunner();
  const redirect = `;  ${root} ;${join(root, "secondary")}`;
  await expect(readReceipt(run, ids, redirect)).rejects.toBeInstanceOf(SyntaxError);
  expect(readFileSync(path, "utf8")).toBe("{");
  await expect(readReceipt(run, ids, " ; ")).rejects.toThrow(/primary SDK session folder/);
});

test("only the SDK's loaded-product blocker asks the user to close Revit", () => {
  expect(updatePlanRefusal({ blockers: [] })).toBeNull();
  const refused = (code: string) => updatePlanRefusal({ blockers: [{ code, detail: "" }] });
  expect(refused("update.revit-blocks")).toMatch(/Close Revit to update/);
  expect(refused("update.plan-stale")).toMatch(/blocked/);
});

test("a legacy warning is recoverable only after verified installation and successor health", () => {
  const step = {
    observedAtUtc: new Date().toISOString(),
    argument: null,
    detail: null,
    exitCode: null,
  };
  const installed = (exitCode: number | null): ReceiptLeg => ({
    ...step,
    name: "install",
    status: "ok",
    exitCode,
  });
  const healthy = { ...step, name: "successor", status: "ok" } as const;
  const verify = (
    legs: ReceiptLeg[],
    evidence: Partial<Receipt["outcome"]> = {},
    done: ReceiptLeg["status"] = "warning",
  ) =>
    interpretUpdate({
      receiptError: null,
      launchFailure: null,
      receipt: {
        state: "ok",
        legs: [...legs, { ...step, name: "done", status: done }],
        outcome: { installation: "ok", successor: "ok", restoration: "none", ...evidence },
      },
    }).status;
  for (const exit of [0, 3010]) {
    expect(verify([installed(exit), healthy], {}, "ok")).toBe("ok");
    expect(verify([installed(exit), healthy], { restoration: "incomplete" })).toBe("warning");
    for (const status of ["failed", "unproven"] as const)
      expect(verify([installed(exit), { ...healthy, status }], { successor: status })).toBe(
        "failed",
      );
    expect(verify([installed(exit)])).toBe("failed");
    expect(verify([installed(exit), healthy], {}, "failed")).toBe("failed");
    expect(verify([installed(exit), healthy], { successor: "unknown" }, "ok")).toBe("failed");
    expect(verify([installed(exit), healthy], { installation: "failed" }, "ok")).toBe("failed");
  }
  expect(verify([healthy])).toBe("failed");
  for (const exit of [null, 1603]) expect(verify([installed(exit), healthy])).toBe("failed");
});
