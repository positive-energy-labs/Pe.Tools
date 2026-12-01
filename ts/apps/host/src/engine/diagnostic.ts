import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { Effect } from "effect";
import { minimumInferenceKeyLength } from "@pe/host-contracts/shared-keys";
import type { LaneIdentity } from "@pe/agent-contracts/pea-session";

const redacted = "[redacted]";
const token =
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/;
const credentials = [
  /\bBearer[ \t]+[^\s,"'<>]+/gi,
  new RegExp(token.source, "g"),
  /\b(?:[\w-]*(?:key|token|secret|password)|credential)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
  /\b(?:credential|api[ -]?key|access token)\s+[\w.+/=-]{8,}/gi,
];
const urlDetails = /\bhttps?:\/\/[^\s"'<>]+/gi;
const hideUrlDetails = (url: string) =>
  url.replace(/^(https?:\/\/)[^/]*@/i, "$1[redacted]@").replace(/[?#].*$/, "?[redacted]");
const quotedCredentials =
  /("[\w-]*(?:key|token|secret|password|credential)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
type LogValue = string | number | boolean | null | undefined;

declare const fingerprint: unique symbol;
type KeyFingerprint = string & { readonly [fingerprint]: true };
export const safeKeyFingerprint = (value: string | undefined): KeyFingerprint | "unknown" =>
  value && /^[0-9a-f]{16}$/i.test(value) ? (value.toLowerCase() as KeyFingerprint) : "unknown";

export const unknownEvidence = { source: "unknown" } as const;
export type SavedSetupEvidence =
  | typeof unknownEvidence
  | {
      source: "saved-settings";
      observedAt: number;
      credential:
        | typeof unknownEvidence
        | {
            source: "host-configured";
            kind: "OPENAI_API_KEY" | "ANTHROPIC_API_KEY";
            fingerprint: KeyFingerprint;
          }
        | { source: "host-configured"; kind: "gateway-placeholder" | "no-api-key" };
      destination:
        | typeof unknownEvidence
        | { source: "host-configured"; kind: "direct" | "gateway"; baseUrl: string };
    };

export type SendOutcome = "accepted" | "refused" | "unknown";
type SendAudit =
  | {
      phase: "attempt";
      attemptId: string;
      dispatchAt: number;
      sessionId: string;
      messageId: string;
      requested: { setupId: LaneIdentity["id"]; model: string; payer: LaneIdentity["pays"] };
      savedSetup: SavedSetupEvidence;
    }
  | { phase: "outcome"; attemptId: string; outcome: SendOutcome; observedAt: number }
  | { phase: "local"; sessionId: string; messageId: string; outcome: SendOutcome };

export const gatewayReference = (gateway: string) =>
  createHash("sha256").update(gateway).digest("hex").slice(0, 16);

export const versionEvidence = (version: string | null | undefined) =>
  version?.match(/^(?:[\w-]+ )?(\d+\.\d+\.\d+)\b/)?.[1];

export function makeEngineDiagnostics(secrets: () => Iterable<string> = () => []) {
  const knownSecrets = () =>
    [...secrets()].filter((value) => value.length >= minimumInferenceKeyLength);
  const redact = (text: string) => {
    text = stripVTControlCharacters(text);
    const values = knownSecrets().sort((a, b) => b.length - a.length);
    for (const value of values) {
      text = text.replaceAll(encodeURIComponent(Buffer.from(value).toString()), redacted);
      text = text.replaceAll(value, redacted);
      text = text.replaceAll(JSON.stringify(value).slice(1, -1), redacted);
    }
    for (const pattern of credentials) text = text.replace(pattern, redacted);
    return text;
  };
  // Audit values keep their exact spelling. Drop an untrusted value that fails validation instead
  // of rewriting it. Generated ids, evidence tags and keyed fingerprints need no text scrubbing.
  const safeLabel = (value: string) =>
    /^[\w\[][\w.:/@%+\[\]-]{0,255}$/.test(value) &&
    !token.test(value) &&
    !knownSecrets().some(
      (secret) =>
        value.includes(secret) ||
        value.includes(encodeURIComponent(Buffer.from(secret).toString())),
    )
      ? value
      : "unknown";
  const send = (record: SendAudit) => {
    if (record.phase === "outcome")
      return Effect.logInfo(`Pea ${JSON.stringify({ event: "send", ...record })}`);
    const ids = { sessionId: safeLabel(record.sessionId), messageId: safeLabel(record.messageId) };
    if (record.phase === "local")
      return Effect.logInfo(`Pea ${JSON.stringify({ event: "send", ...record, ...ids })}`);
    const saved = record.savedSetup;
    const endpoint =
      saved.source === "saved-settings" && saved.destination.source === "host-configured"
        ? URL.parse(saved.destination.baseUrl)
        : undefined;
    const route = endpoint && safeLabel(`${endpoint.host}${endpoint.pathname}`);
    const destination =
      endpoint &&
      route &&
      route !== "unknown" &&
      /^https?:$/.test(endpoint.protocol) &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash &&
      saved.source === "saved-settings" &&
      saved.destination.source === "host-configured"
        ? {
            source: "host-configured",
            kind: saved.destination.kind,
            host: endpoint.host,
            route: `${endpoint.protocol}//${route}`,
            ...(saved.destination.kind === "gateway" ? { payer: "gateway-decides" } : {}),
          }
        : unknownEvidence;
    return Effect.logInfo(
      `Pea ${JSON.stringify({
        event: "send",
        ...record,
        ...ids,
        requested: {
          ...record.requested,
          setupId: safeLabel(record.requested.setupId),
          model: safeLabel(record.requested.model),
        },
        savedSetup: saved.source === "saved-settings" ? { ...saved, destination } : unknownEvidence,
      })}`,
    );
  };
  return {
    redact,
    send,
    log: (text: string) => Effect.logDebug("Engine diagnostic", redact(text).slice(0, 300)),
    event: (event: string, fields: Record<string, LogValue>) => {
      const safe = Object.fromEntries(
        Object.entries(fields).map(([key, value]) => [
          key,
          typeof value === "string"
            ? redact(value)
                .replace(quotedCredentials, '$1"[redacted]"')
                .replace(urlDetails, hideUrlDetails)
                .slice(0, 300)
            : value,
        ]),
      );
      return Effect.logInfo(`Pea ${JSON.stringify({ event, ...safe })}`);
    },
  };
}

export const engineDiagnostics = makeEngineDiagnostics();
