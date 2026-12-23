import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  updateProgressRelativePath,
  type Envelope,
  type UpdateProgress,
  type UpdatePhase,
} from "@pe/host-contracts/pe-revit-contract";

export const env = <T>(result: T, exitCode = 0): Envelope<T> =>
  ({
    result,
    resolved: null,
    diagnostics: [],
    binary: {
      origin: "installed-global",
      assembly: "Pe.Revit.Cli.dll",
      sha256: "0".repeat(64),
      informationalVersion: "0.1.0-beta.251",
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
    contract: { hash: "0".repeat(64), sdkVersion: "0.1.0-beta.251" },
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
    blockers: blockedByRevit
      ? [{ code: "update.revit-blocks", detail: "Pe.Tools is loaded in Revit." }]
      : [],
    current: "0.7.42",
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
  };
};

export function writeProgress(
  root: string,
  requestId: string,
  planId: string,
  pid: number,
  state: "running" | "ok" | "failed",
) {
  const observedAtUtc = new Date().toISOString();
  const writer = { pid: process.pid, processStartUtc: observedAtUtc };
  const phases: UpdatePhase[] = ["admission", "download", "dispatch", "handoff"];
  if (state !== "running") phases.push("install");
  if (state === "ok") phases.push("successor", "done");
  const progress: UpdateProgress = {
    requestId,
    planId,
    state,
    code: state === "failed" ? "update.install-failed" : null,
    detail: null,
    effect: { name: "update.apply", state: "effect-observed" },
    exitCode: state === "running" ? null : state === "ok" ? 0 : 1603,
    installer: state === "running" ? null : writer,
    launch: null,
    origin: writer,
    stub: writer,
    planSha256: null,
    waitFor: [{ pid, processStartUtc: observedAtUtc }],
    phases: phases.map((phase) => ({ phase, observedAtUtc })),
    timings: {
      installerActions: [],
      phases:
        state === "ok"
          ? [
              {
                phase: "host-start",
                status: "measured",
                observedAtUtc,
                durationMs: 1,
                detail: null,
                fileCount: null,
              },
            ]
          : [],
      successor:
        state === "ok"
          ? {
              ...writer,
              instanceId: requestId,
              frequency: 1000,
              hostStartedTicks: "1",
              hostStartedUtc: observedAtUtc,
              pageRequested: false,
              revitSessions: [],
            }
          : null,
    },
  };
  const path = join(root, updateProgressRelativePath(requestId));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(progress));
}
