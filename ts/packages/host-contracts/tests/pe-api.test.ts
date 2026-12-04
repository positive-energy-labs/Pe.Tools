import { expect, test } from "vite-plus/test";
import { sessionMayBeLive } from "../src/pe-api.ts";
import type { SessionObservation } from "../src/vendor/generated/pe-revit-contract.ts";

const atUtc = "2026-12-03T12:00:00Z";
const session = {
  id: "pe-app-26",
  year: 2026,
  observedAtUtc: atUtc,
  origin: "pe-revit session start",
  project: "Pe.App",
  worktree: "C:/tools",
  receipt: { payload: "installed", generationRoot: "generation", receiptPath: "receipt.json" },
  shape: {
    payload: "installed",
    posture: "foreground",
    purpose: "interactive",
    quarantine: true,
    reload: "none",
  },
  detail: "",
  execution: null,
} as const;
const process = { executable: "Revit.exe", pid: 2601, processStartUtc: atUtc };
const bridgeFailure = { code: "session.bridge-startup-failed", detail: "Bridge did not start" };

test.each([
  {
    name: "unresponsive controlled session",
    row: {
      ...session,
      case: "controlled-active",
      process,
      bridge: { bridge: "unresponsive-endpoint" },
      custody: "controlled",
      dialogs: null,
      execution: { allowed: false, ...bridgeFailure },
    },
    live: true,
  },
  {
    name: "journal failure",
    row: {
      ...session,
      case: "failed-receipt",
      failure: {
        source: "journal",
        custody: "controlled",
        event: "failed",
        journalFile: "journal",
        message: null,
        process,
      },
    },
    live: true,
  },
  {
    name: "persisted failure",
    row: {
      ...session,
      case: "failed-receipt",
      failure: {
        source: "receipt",
        failure: { atUtc, code: "session.launch-failed", detail: "Launch failed" },
      },
    },
    live: false,
  },
  { name: "stopped receipt", row: { ...session, case: "stopped-receipt", process }, live: false },
  {
    name: "gone receipt",
    row: {
      ...session,
      case: "gone-receipt",
      process,
      processKnowledge: { state: "gone", end: null, evidencePath: null, problem: null },
    },
    live: false,
  },
] satisfies { name: string; row: SessionObservation; live: boolean }[])(
  "sessionMayBeLive classifies $name",
  ({ row, live }) => expect(sessionMayBeLive(row)).toBe(live),
);
