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

export function configuredPayer(entry: LaneRoute | undefined) {
  if (!entry) return {};
  const {
    lane: { engine, pays },
    route: { gateway },
    keyFingerprint,
  } = entry;
  const endpointHost = gateway
    ? URL.parse(gateway)?.host
    : engine === "claude"
      ? "api.anthropic.com"
      : pays === "subscription"
        ? "chatgpt.com"
        : "api.openai.com";
  return {
    credentialEvidence: "host-configured",
    requestedPayer: pays,
    payer: gateway ? "gateway-decides" : pays,
    credentialSource:
      pays === "subscription"
        ? "native-sign-in"
        : pays === "gateway-key"
          ? engine === "claude"
            ? "gateway-placeholder"
            : "none"
          : laneKeyName[engine],
    endpointHost,
    keyFingerprint,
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
