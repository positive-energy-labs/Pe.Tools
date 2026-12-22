import type { Envelope } from "@pe/host-contracts/pe-revit-contract";
import { validateReceipt, type Receipt } from "../src/update-record.ts";

export const env = <T>(result: T, exitCode = 0): Envelope<T> =>
  ({
    result,
    resolved: null,
    diagnostics: [],
    binary: {
      origin: "installed-global",
      assembly: "Pe.Revit.Cli.dll",
      sha256: "0".repeat(64),
      informationalVersion: "0.1.0-beta.249",
      hostExecutable: "pe-revit.exe",
    },
    command: {
      cwd: ".",
      commandRoot: ".",
      commandRule: "installed-executable",
      commandManifest: "product.payloads.json",
    },
    nextSteps: [],
    guide: "install",
    related: [],
    exitCode,
    contract: { hash: "0".repeat(64), sdkVersion: "0.1.0-beta.249" },
    effect: { state: "read", name: "update" },
  }) as unknown as Envelope<T>;

export const makePlan = (
  planId: string,
  blockedByRevit = false,
  now = new Date().toISOString(),
) => {
  return {
    installedRoot: "/installed/pe",
    available: true,
    // Intentionally empty global blockers when blockedByRevit=true to prove per-Revit blocker refusal.
    blockers: [],
    current: "0.7.42",
    effects: {
      close: [{ pid: 4242, processStartUtc: now }],
      reopen: ["C:\\Hospital.rvt"],
      restartYears: [2026],
    },
    feed: "https://feed.invalid",
    latest: "0.7.43",
    msi: {
      digest: "sha256:abc",
      name: "Pe.Tools-0.7.43.msi",
      size: 12 * 1_048_576,
      url: "https://msi.invalid",
    },
    observedAtUtc: now,
    planId,
    product: "Pe.Tools",
    quiet: true,
    revits: [
      {
        kind: "identified",
        answering: true,
        blockers: blockedByRevit
          ? [{ code: "revit.unsaved", detail: "Save Hospital.rvt before updating." }]
          : [],
        custody: "controlled",
        documents: [
          {
            central: null,
            isModified: blockedByRevit,
            openId: "open-1",
            path: "C:\\Hospital.rvt",
            persistence: "file",
            reopenSource: "C:\\Hospital.rvt",
            title: "Hospital.rvt",
          },
        ],
        idle: !blockedByRevit,
        modal: null,
        pid: 4242,
        processStartUtc: now,
        queue: null,
        sessionId: "sess-1",
        unknown: false,
        year: 2026,
      },
    ],
  };
};

export const leg = (
  name: Receipt["legs"][number]["name"],
  status: string,
  observedAtUtc: string,
  extra: { argument?: string | null; detail?: string | null; exitCode?: number | null } = {},
) => ({
  name,
  status,
  observedAtUtc,
  argument: extra.argument ?? null,
  detail: extra.detail ?? null,
  exitCode: extra.exitCode ?? null,
});

export const makeReceipt = (
  requestId: string,
  planId: string,
  state: Receipt["state"],
  legs: unknown[],
  overrides: Record<string, unknown> = {},
): Receipt =>
  validateReceipt(
    {
      state,
      requestId,
      planId,
      readerPath: null,
      receiptPath: `/tmp/${requestId}.100-1.started.json`,
      reopen: ["C:\\Hospital.rvt"],
      restartYears: [2026],
      legs,
      stub: { pid: 9999, processStartUtc: "2026-12-21T10:00:00.000Z" },
      outcome: { installation: "unknown", restoration: "unknown", successor: "unknown" },
      timings: null,
      timingsStatus: "none",
      ...overrides,
    },
    requestId,
    planId,
  );

export const opResultEnvelope = (
  requestId: string,
  receipt: unknown,
  extra: Record<string, unknown> = {},
) =>
  env({
    requestId,
    response: {
      requestId,
      key: "update.apply",
      result: receipt,
      ...extra,
    },
  });
