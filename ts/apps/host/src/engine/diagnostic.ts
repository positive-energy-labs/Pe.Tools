import { stripVTControlCharacters } from "node:util";
import { Effect } from "effect";
import { minimumInferenceKeyLength } from "@pe/host-contracts/shared-keys";
import type { LaneIdentity } from "@pe/agent-contracts/pea-session";
import {
  passesCredentialScreen,
  projectGatewayOrigin,
  type GatewayHost,
} from "@pe/agent-contracts/gateway";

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
const quotedCredentials =
  /("[\w-]*(?:key|token|secret|password|credential)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
type LogValue = string | number | boolean | null | undefined;

declare const fingerprint: unique symbol;
type KeyFingerprint = string & { readonly [fingerprint]: true };
declare const auditedModel: unique symbol;
export type AuditedModel = (string & { readonly [auditedModel]: true }) | "other";
type DiagnosticFields = Record<string, LogValue> & { model?: AuditedModel; host?: GatewayHost };
type DiagnosticEvent =
  | "settings-act"
  | "setup-state"
  | "provider-diagnostic"
  | "turn-failed"
  | "setup-lifecycle"
  | "gateway-reading"
  | "setup-operation"
  | "sidecar";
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
        | { source: "host-configured"; kind: "direct" }
        | {
            source: "host-configured";
            kind: "gateway";
            host: GatewayHost;
            payer: "gateway-decides";
          };
    };

export type SendOutcome = "accepted" | "refused" | "unknown";
type SendAudit =
  | {
      phase: "attempt";
      attemptId: string;
      dispatchAt: number;
      sessionId: string;
      messageId: string;
      requested: {
        setupId: LaneIdentity["id"];
        model: AuditedModel;
        engine: LaneIdentity["engine"];
        routeKind: LaneIdentity["via"]["kind"];
        payer: LaneIdentity["pays"];
      };
      savedSetup: SavedSetupEvidence;
    }
  | { phase: "outcome"; attemptId: string; outcome: SendOutcome; observedAt: number }
  | { phase: "local"; sessionId: string; messageId: string; outcome: SendOutcome };

type SendSink = (line: string) => void;
let sendSink: SendSink | undefined;
let unrecordedSends = 0;
export const setSendAuditSink = (sink: SendSink | undefined) => {
  sendSink = sink;
};
export const unrecordedSendCount = () => unrecordedSends;
export const countUnrecordedSend = () => {
  unrecordedSends++;
};

export const catalogModelForAudit = (
  requested: string,
  models: readonly { model: string }[],
  secrets?: Iterable<string>,
): AuditedModel =>
  models.some(({ model }) => model === requested) && passesCredentialScreen(requested, secrets)
    ? (requested as AuditedModel)
    : "other";

const safeId = (value: string) =>
  /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value) ? value : "unknown";

export const versionEvidence = (version: string | null | undefined) =>
  version?.match(/^(?:[\w-]+ )?(\d+\.\d+\.\d+)\b/)?.[1];

export function makeEngineDiagnostics(secrets: () => Iterable<string> = () => [], sink?: SendSink) {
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
  const publicText = (text: string) =>
    redact(text).replace(urlDetails, (url) => projectGatewayOrigin(url, knownSecrets()));
  const send = Effect.fn("EngineDiagnostics.send")(function* (record: SendAudit) {
    const ids =
      record.phase === "outcome"
        ? {}
        : {
            sessionId: safeId(record.sessionId),
            messageId: safeId(record.messageId),
          };
    const line = `Pea ${JSON.stringify({ event: "send", ...record, ...ids })}`;
    const write = sink ?? sendSink;
    if (!write) return yield* Effect.logInfo(line).pipe(Effect.as(true));
    return yield* Effect.try(() => write(line)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });
  const event = (event: DiagnosticEvent | "send", fields: DiagnosticFields) => {
    const safe = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [
        key,
        typeof value === "string"
          ? publicText(value).replace(quotedCredentials, '$1"[redacted]"').slice(0, 300)
          : value,
      ]),
    );
    return Effect.logInfo(`Pea ${JSON.stringify({ event, ...safe })}`);
  };
  return {
    redact,
    publicText,
    send,
    log: (text: string) => Effect.logDebug("Engine diagnostic", publicText(text).slice(0, 300)),
    event: (name: DiagnosticEvent, fields: DiagnosticFields) => event(name, fields),
    unavailable: (
      kind: "send" | "set-default",
      model: AuditedModel,
      refs: { sessionId?: string | undefined; setupId?: string | undefined },
    ) =>
      event(kind === "send" ? "send" : "settings-act", {
        ...refs,
        ...(kind === "set-default" ? { act: kind } : {}),
        model,
        outcome: "refused",
        cause: "engine-unavailable",
      }),
  };
}

export const engineDiagnostics = makeEngineDiagnostics();
