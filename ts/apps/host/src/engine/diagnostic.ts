import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { Effect } from "effect";
import { laneKeyName } from "../t3-provider-homes.ts";
import type { LaneRoute } from "./lanes.ts";

const redacted = "[redacted]";
const credentials = [
  /\bBearer[ \t]+[^\s,"'<>]+/gi,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]{8,}/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g,
  /\b(?:[\w-]*(?:key|token|secret|password)|credential)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
  /\b(?:credential|api[ -]?key|access token)\s+[\w.+/=-]{8,}/gi,
];
const urlDetails = /\bhttps?:\/\/[^\s"'<>]+/gi;
const hideUrlDetails = (url: string) =>
  url.replace(/^(https?:\/\/)[^/]*@/i, "$1[redacted]@").replace(/[?#].*$/, "?[redacted]");
const quotedCredentials =
  /("[\w-]*(?:key|token|secret|password|credential)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
type LogValue = string | number | boolean | null | undefined;

export const safeKeyFingerprint = (value: string | undefined) =>
  value && /^[0-9a-f]{16}$/i.test(value) ? value.toLowerCase() : "unknown";

export function configuredPayer(
  entry: LaneRoute | undefined,
  observation: {
    fingerprint?: string;
    endpointWritten?: boolean;
    gatewayCredentialWritten?: boolean;
    endpointOverride?: boolean;
  } = {},
) {
  const engine = entry?.lane.engine;
  const pays = entry?.lane.pays ?? "unknown";
  const gateway = entry?.route.gateway;
  const keyFingerprint = safeKeyFingerprint(observation.fingerprint);
  const engineDefault =
    entry &&
    !gateway &&
    !observation.endpointOverride &&
    (engine === "claude" || pays === "subscription");
  const endpointHost = gateway
    ? (URL.parse(gateway)?.host ?? "unknown")
    : engine === "claude"
      ? "api.anthropic.com"
      : pays === "subscription"
        ? "chatgpt.com"
        : entry
          ? "api.openai.com"
          : "unknown";
  const credentialSource =
    pays === "subscription"
      ? "native-sign-in"
      : pays === "gateway-key" && observation.gatewayCredentialWritten
        ? engine === "claude"
          ? "gateway-placeholder"
          : "none"
        : engine && keyFingerprint !== "unknown"
          ? laneKeyName[engine]
          : "unknown";
  return {
    requestedPayer: pays,
    requestedPayerEvidence: entry ? "setup-label" : "unknown",
    payer: gateway ? "gateway-decides" : pays,
    payerEvidence: entry ? (gateway ? "gateway-route" : "setup-label") : "unknown",
    credentialSource,
    credentialEvidence:
      credentialSource === "unknown"
        ? "unknown"
        : pays === "subscription"
          ? "engine-default"
          : "host-configured",
    endpointHost: engineDefault || observation.endpointWritten ? endpointHost : "unknown",
    endpointEvidence: engineDefault
      ? "engine-default"
      : observation.endpointWritten
        ? "host-configured"
        : "unknown",
    keyFingerprint,
    keyFingerprintEvidence: keyFingerprint === "unknown" ? "unknown" : "host-configured",
  };
}

export const gatewayReference = (gateway: string) =>
  createHash("sha256").update(gateway).digest("hex").slice(0, 16);

export const versionEvidence = (version: string | null | undefined) =>
  version?.match(/^(?:[\w-]+ )?(\d+\.\d+\.\d+)\b/)?.[1];

export function makeEngineDiagnostics(secrets: () => Iterable<string> = () => []) {
  const redact = (text: string) => {
    text = stripVTControlCharacters(text);
    const values = [...secrets()].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const value of values) {
      text = text.replaceAll(encodeURIComponent(Buffer.from(value).toString()), redacted);
      text = text.replaceAll(value, redacted);
      text = text.replaceAll(JSON.stringify(value).slice(1, -1), redacted);
    }
    for (const pattern of credentials) text = text.replace(pattern, redacted);
    return text;
  };
  return {
    redact,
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
