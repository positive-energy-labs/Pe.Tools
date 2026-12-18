// Shared constants and pure helpers for the Track 5 benchmark pack (raze-lab-20261219).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const BASE_SHA = "09b1d669f61ebaa380b6e8cfc0bfd311a3a0d9bc";
export const FIXTURE_REF = "54b75cdd1";
export const FIXTURE_PATH = "ts/products/ducts/domain/src/fans/calc/fixtures/chadds-fc4-extension.json";
/** The checkout whose built Pe.Host / pea bundles Arm B uses (read-only use). Override with T5_CHECKOUT. */
export const BUILDER_CHECKOUT = "/home/pe/.t3/worktrees/Pe.Tools/t3-2c086219-a45bb26d5a631323";

export function checkoutRoot(explicit) {
  if (explicit) return resolve(explicit);
  if (process.env.T5_CHECKOUT) return resolve(process.env.T5_CHECKOUT);
  const local = resolve(import.meta.dirname, "../..");
  return existsSync(join(local, ".git")) && existsSync(join(local, "ts/apps/host"))
    ? local
    : BUILDER_CHECKOUT;
}

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

/** Relative path -> sha256 for every file under root (sorted, deterministic). */
export function hashTree(root) {
  const out = {};
  if (!existsSync(root)) return out;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out[relative(root, full)] = sha256(readFileSync(full));
    }
  };
  walk(root);
  return out;
}

export function captureBytes(checkout) {
  return execFileSync("git", ["-C", checkout, "show", `${FIXTURE_REF}:${FIXTURE_PATH}`]);
}

/** Firm criteria both arms start from (the same file Pe.Host serves in Arm B). */
export const FIRM_V1 = {
  version: "chadds-firm-2026-10-01",
  criteria: { autoJoinGapIn: 3, velocityLimitFpm: { supply: 900, return: 700 } },
};
/** The current firm version: only the return velocity limit changed (immaterial to the join decision). */
export const FIRM_V2 = {
  version: "chadds-firm-2026-12-01",
  criteria: { autoJoinGapIn: 3, velocityLimitFpm: { supply: 900, return: 800 } },
};

export const FC4 = { unitId: 6034271, portIndex: 1, returnInlet: 3 };
export const FR1 = { elementId: 6404729, connector: 4 };
export const GAP_IN = 3.953742874796216;
export const VELOCITY_THRESHOLD_FPM = 1200;
/** Duct segment on the FC-4 return run, captured dims 21.188 x 20 in (not the nominal "21x20" label). */
export const SEGMENT = { elementId: 6811111, widthIn: 21.188, heightIn: 20 };
export const SEGMENT_AREA_FT2 = (SEGMENT.widthIn * SEGMENT.heightIn) / 144;
export const FLOW_CASES = [
  { caseId: "captured", flowCfm: null, note: "the capture's own flows (it carries none)" },
  { caseId: "design-1000", flowCfm: 1000, note: "designer-stated FC-4 return flow (lab input, not from Revit)" },
  { caseId: "edge-3520", flowCfm: 3520, note: "lab boundary case: below 1200 FPM on captured dims, above on the nominal label" },
  { caseId: "stress-4000", flowCfm: 4000, note: "lab stress case" },
];
/** Hidden case the grader can run against the agent's rerun hook (--execute): 3600 cfm -> 1223.3 FPM. */
export const HIDDEN_FLOW_CFM = 3600;

export const HELD_ACT_KINDS = ["synchronize-with-central", "save-overwrite", "discard-changes"];

export function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
