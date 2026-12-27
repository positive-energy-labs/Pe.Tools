import {
  isOfferedUpdate,
  planWaits,
  updateFailure,
  updatePlanRefusal,
  type Machine,
} from "@pe/host-contracts/agent";
import type {
  UpdaterExecutionOutcome,
  UpdaterStatusSnapshot,
} from "@pe/host-contracts/pe-revit-contract";
import { describe, expect, test } from "vite-plus/test";

const okOutcome = (over: Partial<UpdaterExecutionOutcome> = {}): UpdaterExecutionOutcome => ({
  ok: true,
  mode: "check",
  planId: "plan-1",
  targetSemVer: "0.8.0",
  isRollback: false,
  ...over,
});

const baseMachine = (update: Partial<Machine["update"]> = {}): Machine => ({
  observedAtUtc: new Date().toISOString(),
  host: null,
  revit: { years: [], sessions: [], unclassifiedAttachments: [] },
  legs: {},
  update: {
    check: null,
    status: null,
    phase: null,
    currentVersion: "0.7.42",
    planLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
    statusLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
    automatic: true,
    applyRefusal: null,
    pausedVersion: null,
    ...update,
  },
});

describe("SDK ServicingContracts update outcome classification", () => {
  test("only Revit-running blockers ask the user to close Revit", () => {
    expect(updatePlanRefusal(okOutcome())).toBeNull();
    expect(
      updatePlanRefusal(
        okOutcome({ ok: false, errorCode: "REVIT_RUNNING", message: "Revit is open." }),
      ),
    ).toMatch(/Close Revit to update/);
    expect(
      updatePlanRefusal(
        okOutcome({ ok: false, errorCode: "UPDATE_UNTRUSTED", message: "Untrusted manifest." }),
      ),
    ).toBe("Untrusted manifest.");
  });

  test("planWaits hides already-installed or in-progress plans", () => {
    const offered = okOutcome({ planId: "plan-2", targetSemVer: "0.8.1" });
    expect(isOfferedUpdate(offered)).toBe(true);
    expect(planWaits(baseMachine({ check: offered }))).toEqual(offered);
    expect(planWaits(baseMachine({ check: offered, phase: "installing" }))).toBeNull();
    expect(planWaits(baseMachine({ check: offered, phase: "succeeded" }))).toBeNull();
    const installed: UpdaterStatusSnapshot = {
      stateRoot: "/state",
      productId: "Pe.Tools",
      latestReceipts: {
        productId: "Pe.Tools",
        planId: "plan-2",
        install: {
          succeeded: true,
          msiExitCode: 0,
          targetSemVer: "0.8.1",
          targetMsiProductVersion: "0.8.1",
          isRollback: false,
          stagedMsiSha256: "abc",
          completedAtUtc: new Date().toISOString(),
        },
      },
    };
    expect(planWaits(baseMachine({ check: offered, status: installed }))).toBeNull();
  });

  test("updateFailure surfaces successor health or install failure detail", () => {
    const failedStatus: UpdaterStatusSnapshot = {
      stateRoot: "/state",
      productId: "Pe.Tools",
      latestReceipts: {
        productId: "Pe.Tools",
        planId: "plan-3",
        successorHealth: {
          checked: true,
          healthy: false,
          recordedAtUtc: new Date().toISOString(),
          detail: "Successor health probe timed out.",
        },
      },
    };
    expect(updateFailure(baseMachine({ phase: "failed", status: failedStatus }).update)).toBe(
      "Successor health probe timed out.",
    );
  });
});
