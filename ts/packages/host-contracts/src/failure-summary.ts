import { ERROR_CODES, type PeErrorCode } from "./sdk-contract.ts";

interface FailureSummary {
  code: string | null;
  summary: string;
  door: { label: string; section: "revit" | "update" } | null;
  detail: string | null;
}

const REVIT_DOOR: NonNullable<FailureSummary["door"]> = {
  label: "Revit in Settings",
  section: "revit",
};
const UPDATE_DOOR: NonNullable<FailureSummary["door"]> = {
  label: "Update in Settings",
  section: "update",
};

const LINES: Readonly<Record<string, { line: string; door?: FailureSummary["door"] }>> = {
  [ERROR_CODES.BOOT_BLOCKED]: { line: "Revit did not start", door: REVIT_DOOR },
  [ERROR_CODES.REVIT_NOT_READY]: {
    line: "Revit is running, but its Tools add-in is not ready",
    door: REVIT_DOOR,
  },
  [ERROR_CODES.CLOUD_AUTH_REQUIRED]: {
    line: "The cloud model requires Autodesk sign-in",
  },
  [ERROR_CODES.TIMEOUT]: { line: "Revit took too long and the request was stopped" },
  [ERROR_CODES.USER_OWNED_SESSION]: {
    line: "This Revit session was started outside Pe.Tools and cannot be controlled",
    door: REVIT_DOOR,
  },
  [ERROR_CODES.UPDATE_UNTRUSTED]: {
    line: "The update package failed signature verification",
    door: UPDATE_DOOR,
  },
  [ERROR_CODES.UPDATE_STALE_GENERATION]: {
    line: "The update feed is older than the trusted release floor",
    door: UPDATE_DOOR,
  },
  "session.no-revit": { line: "No Revit is installed for this year", door: REVIT_DOOR },
  "session.year-mismatch": {
    line: "This model belongs to a different Revit year",
    door: REVIT_DOOR,
  },
  "doc.revit-year-mismatch": {
    line: "This model belongs to a different Revit year",
    door: REVIT_DOOR,
  },
  "session.launch-failed": { line: "Revit did not start", door: REVIT_DOOR },
  "session.bridge-startup-failed": {
    line: "Revit is running, but its Tools add-in could not start",
  },
  "doc.cloud-unavailable": { line: "The cloud model is not reachable from this Revit" },
  "op.outcome-unknown": {
    line: "Revit did not say whether this finished: check before running it again",
  },
  "op.timed-out": { line: "Revit took too long and the request was stopped" },
  "update.download-failed": { line: "The update did not download", door: UPDATE_DOOR },
  "update.feed-unreachable": { line: "The update feed is not reachable", door: UPDATE_DOOR },
  "update.revit-blocks": { line: "Close Revit to update Pe.Tools", door: UPDATE_DOOR },
};

const MAX = 120;
function firstSentence(message: string) {
  const sentence = (/^(.+?[.;!?])(?:\s|$)/s.exec(message.trim())?.[1] ?? message.trim()).replace(
    /[.;]$/,
    "",
  );
  const line = sentence.charAt(0).toUpperCase() + sentence.slice(1);
  return line.length > MAX ? `${line.slice(0, MAX - 1).trimEnd()}…` : line;
}

export function summarizeFailure(text: string): FailureSummary {
  const coded = /^([A-Z][A-Z0-9_]+|[a-z][a-z-]*\.[a-z][a-z-]*):\s*([\s\S]*)$/.exec(text.trim());
  const code = coded?.[1] ?? null;
  const message = coded ? coded[2]! : text.trim();
  const known = code ? LINES[code as PeErrorCode] : undefined;
  const summary = known ? known.line : firstSentence(message);
  const whole = message.replace(/[.;]\s*$/, "").trim();
  return {
    code,
    summary,
    door: known?.door ?? null,
    detail: code || summary !== whole ? text.trim() : null,
  };
}
