import { minimumKnownCredentialLength } from "@pe/host-contracts/credential-read";
import type { pageSeenCodes } from "@pe/host-contracts/pe-api";
import { stripVTControlCharacters } from "node:util";
import { Brand, Effect, Option, Schema } from "effect";
import type { Lane, LaneIdentity, LaneNeed, SendDelivery } from "@pe/agent-contracts/pea-session";
import type { AgentSettingsAct, ProviderInstallation } from "@pe/agent-contracts/agent-settings";
import {
  boundDiagnosticText,
  currentDiagnosticSecrets,
  isCredentialName,
  redactDiagnosticText,
  redactSignInOutput,
  redacted,
} from "@pe/agent-contracts/diagnostic-redaction";
import {
  passesCredentialScreen,
  projectGatewayOrigin,
  type GatewayHost,
} from "@pe/agent-contracts/gateway";

const urlDetails = /\bhttps?:\/\/[^\s"'<>]+/gi;

type KeyFingerprint = string & Brand.Brand<"KeyFingerprint">;
const keyFingerprint = Brand.nominal<KeyFingerprint>();
type CatalogModel = string & Brand.Brand<"AuditedModel">;
const catalogModel = Brand.nominal<CatalogModel>();
export type AuditedModel = CatalogModel | "other";
export type DiagnosticReason =
  | LaneNeed
  | "active-work"
  | "activity-unknown"
  | "archived"
  | "authenticate"
  | "busy"
  | "checksum"
  | "checking"
  | "claude-startup-timeout"
  | "closed"
  | "delivery-unconfirmed"
  | "draft-revision-required"
  | "engine-unavailable"
  | "http"
  | "installer"
  | "invalid-act"
  | "invalid-field"
  | "invalid-response"
  | "launch"
  | "missing"
  | "missing-instance"
  | "missing-program"
  | "promotion-unavailable"
  | "waiting-timeout"
  | "saving-timeout"
  | "model-required"
  | "model-unavailable"
  | "off"
  | "policy"
  | "read"
  | "ready"
  | "refused"
  | "replayed"
  | "run-changed"
  | "setup-unavailable"
  | "source-changed"
  | "stale"
  | "stop"
  | "timeout"
  | "transport"
  | "turn-not-interruptible"
  | "unclassified"
  | "unknown"
  | "unexpected"
  | "update";

type DiagnosticAct =
  | AgentSettingsAct["kind"]
  | "set-default"
  | "clear-gateway"
  | "set-gateway"
  | "switch-on"
  | "switch-off"
  | "save-key"
  | "replace-key"
  | "remove-key"
  | "created"
  | "retired"
  | "draining"
  | "drained"
  | "start"
  | "exit";
type DiagnosticFields = {
  setupId?: string;
  runtimeSetupId?: string;
  sessionId?: string;
  messageId?: string;
  runId?: string;
  operationId?: string | null;
  gatewayRef?: string;
  engine?: LaneIdentity["engine"];
  payer?: LaneIdentity["pays"];
  programState?: "missing" | "checking" | "unchecked" | "installed";
  route?: LaneIdentity["via"]["kind"];
  source?: "fixture";
  host?: GatewayHost;
  model?: AuditedModel;
  from?: Lane["state"]["is"];
  to?: Lane["state"]["is"];
  fromCause?: LaneNeed;
  cause?: DiagnosticReason;
  outcome?:
    | SendOutcome
    | ProviderInstallation["phase"]
    | "interrupted"
    | "reachable"
    | "unavailable"
    | "unlisted"
    | "applied"
    | "removed"
    | "spawn-failed"
    | "exited"
    | "promotion-unavailable"
    | "registry-rejected"
    | "registry-unavailable"
    | "ready";
  durationMs?: number;
  stage?: "read-back" | "apply" | "published" | "opened" | "loaded" | "refused";
  /**
   * A Page's moment, canonical values only: its key (`pageKeyShape`), capture hash, the surface
   * that drew it, and a known refusal code. Never its title or a path.
   */
  page?: string;
  capture?: string;
  surface?: "web" | "pwa" | "tray" | "revit-strip" | "revit-pane";
  code?: (typeof pageSeenCodes)[number] | "other";
  pid?: number;
  exitCode?: number | null;
  modelCount?: number;
  status?: number;
  retryable?: boolean | null;
  // Provider-supplied text enters the shared redactor, including failure codes and class names.
  diagnostic?: string;
  failureClass?: string | null;
  failureCode?: string | null;
  version?: string | null;
  path?: string;
  value?: string;
  signal?: NodeJS.Signals | null;
};
type DiagnosticEvent =
  | "claude-startup"
  | "settings-debug"
  | "send-watch-abandoned"
  | "settings-act"
  | "engine-installation"
  | "engine-path"
  | "engine-discovery"
  | "setup-state"
  | "provider-diagnostic"
  | "turn-failed"
  | "setup-lifecycle"
  | "gateway-reading"
  | "setup-operation"
  | "sidecar"
  | "page";
export const safeKeyFingerprint = (value: string | undefined): KeyFingerprint | "unknown" =>
  value && /^[0-9a-f]{16}$/i.test(value) ? keyFingerprint(value.toLowerCase()) : "unknown";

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
      delivery?: SendDelivery["kind"] | "resume";
      billingScope: "whole-turn";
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
  | {
      phase: "local";
      sessionId: string;
      messageId: string;
      delivery: SendDelivery["kind"];
      setupId?: string;
      model: AuditedModel;
      runId?: string;
      cause?: DiagnosticReason;
      outcome: SendOutcome;
    };

type DiagnosticRecord =
  | ({ event: DiagnosticEvent | "send" } & DiagnosticFields)
  | ({ event: "send" } & SendAudit);

// These strings have already passed a brand constructor or come from a closed vocabulary.
const typedEventFields = new Set([
  "event",
  "act",
  "phase",
  "delivery",
  "billingScope",
  "engine",
  "payer",
  "programState",
  "route",
  "routeKind",
  "host",
  "model",
  "from",
  "to",
  "fromCause",
  "cause",
  "outcome",
  "stage",
  "signal",
  "source",
  "kind",
  "fingerprint",
]);

export type ProjectedDiagnostic<Kind extends "event" | "frame"> = string &
  Brand.Brand<`ProjectedDiagnostic:${Kind}`>;
const projectedEvent = Brand.nominal<ProjectedDiagnostic<"event">>();
const projectedFrame = Brand.nominal<ProjectedDiagnostic<"frame">>();
export type SendSink = (line: ProjectedDiagnostic<"event">, at: number) => void;
export type FrameSink = (line: ProjectedDiagnostic<"frame">) => void;
let sendSink: SendSink | undefined;
export const setSendAuditSink = (sink: SendSink | undefined) => {
  sendSink = sink;
};

export const catalogModelForAudit = (
  requested: string,
  models: readonly { model: string }[],
  secrets?: Iterable<string>,
): AuditedModel =>
  /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*(?::(?:[0-9]+|free|latest|thinking))?$/i.test(
    requested,
  ) &&
  !/^(?:https?|wss?|ftp|file|data|mailto|ssh):/i.test(requested) &&
  models.some(({ model }) => model === requested) &&
  passesCredentialScreen(requested, secrets)
    ? catalogModel(requested)
    : "other";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const engineId = /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const idShapes: Readonly<Partial<Record<string, RegExp>>> = Object.assign(Object.create(null), {
  setupId: /^pea-(?:k[a-f0-9]{59}|[a-f0-9]{60})$/,
  runtimeSetupId: /^pea-(?:k[a-f0-9]{59}|[a-f0-9]{60})$/,
  sessionId: engineId,
  messageId: engineId,
  attemptId: uuid,
  runId:
    /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|run:thread:(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):ordinal:[0-9]+)$/i,
  operationId: uuid,
  gatewayRef: /^[a-f0-9]{16}$/,
});

type ValidatedId = string & Brand.Brand<"DiagnosticId">;
const diagnosticId = Brand.nominal<ValidatedId>();
const validateId = (shape: RegExp, value: unknown, secrets: readonly string[]) =>
  typeof value === "string" && shape.test(value) && !secrets.includes(value)
    ? diagnosticId(value)
    : undefined;

export const versionEvidence = (version: string | null | undefined) =>
  version?.match(/^(?:[\w-]+ )?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?=\s|$)/)?.[1];

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const logDiagnostic = (line: ProjectedDiagnostic<"event">) => Effect.logInfo(line);

export function makeEngineDiagnostics(secrets: () => Iterable<string> = () => [], sink?: SendSink) {
  const knownSecrets = () =>
    Array.from(new Set([...currentDiagnosticSecrets(), ...secrets()]))
      .filter((value) => value.length >= minimumKnownCredentialLength)
      .sort((a, b) => b.length - a.length);
  const projectText = (text: string, secrets: readonly string[]) =>
    redactDiagnosticText(stripVTControlCharacters(boundDiagnosticText(text)), secrets).replace(
      urlDetails,
      (url) => projectGatewayOrigin(url, secrets),
    );
  const publicText = (text: string) => projectText(text, knownSecrets());

  // The only constructor for written diagnostic lines. Frames have no trusted fields. Host
  // records declare their fields and still pass text and identifiers through the sink checks.
  function project(kind: "event", input: DiagnosticRecord): ProjectedDiagnostic<"event">;
  function project(kind: "frame", input: typeof Schema.Json.Type): ProjectedDiagnostic<"frame">;
  function project(kind: "event" | "frame", input: DiagnosticRecord | typeof Schema.Json.Type) {
    const secrets = knownSecrets();
    const visit = (value: unknown): unknown => {
      if (typeof value === "string") {
        const text = projectText(value, secrets);
        return kind === "event" ? boundDiagnosticText(text, 300) : text;
      }
      if (typeof value === "number" && secrets.includes(String(value))) return redacted;
      if (Array.isArray(value)) return value.map(visit);
      if (!value || typeof value !== "object") return value;
      const entries: [string, unknown][] = Object.entries(value);
      const credentialRow =
        kind === "frame" &&
        entries.some(
          ([key, entry]) =>
            (key === "name" && typeof entry === "string" && isCredentialName(entry)) ||
            (entry === true &&
              (key === "secret" || key === "sensitive" || key === "valueRedacted")),
        );
      return Object.fromEntries(
        entries.map(([key, entry]) => {
          if (kind === "event") {
            const idShape = idShapes[key];
            if (idShape) return [key, validateId(idShape, entry, secrets)];
            return [
              key,
              typedEventFields.has(key) && typeof entry !== "number" ? entry : visit(entry),
            ];
          }
          const hidden =
            entry != null &&
            typeof entry !== "boolean" &&
            (key.toLowerCase() === "launchargs" ||
              isCredentialName(key) ||
              (key === "value" && credentialRow));
          return [projectText(key, secrets), hidden ? redacted : visit(entry)];
        }),
      );
    };
    const json = JSON.stringify(visit(input));
    return kind === "event" ? projectedEvent(`Pea ${json}`) : projectedFrame(json);
  }

  const recordFrame = (write: FrameSink, raw: string) => {
    // Invalid or excessively nested JSON has no safe representation to record.
    let line: ProjectedDiagnostic<"frame">;
    try {
      const decoded = decodeFrame(raw);
      if (Option.isNone(decoded)) return;
      line = project("frame", decoded.value);
    } catch {
      return;
    }
    write(line);
  };
  const send = Effect.fn("EngineDiagnostics.send")(function* (record: SendAudit) {
    const line = project("event", { event: "send", ...record });
    const write = sink ?? sendSink;
    if (record.phase === "local" || !write) return yield* logDiagnostic(line).pipe(Effect.as(true));
    const at = record.phase === "attempt" ? record.dispatchAt : record.observedAt;
    return yield* Effect.try(() => write(line, at)).pipe(
      Effect.tap(() => logDiagnostic(line)),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });
  type ActionEvent = "settings-act" | "setup-lifecycle" | "setup-operation" | "sidecar";
  const event = (
    ...[event, fields]:
      | [ActionEvent, DiagnosticFields & { act: DiagnosticAct }]
      | [Exclude<DiagnosticEvent, ActionEvent> | "send", DiagnosticFields]
  ) => logDiagnostic(project("event", { event, ...fields }));
  return {
    signInOutput: (text: string) =>
      redactSignInOutput(stripVTControlCharacters(text), knownSecrets()),
    publicText,
    recordFrame,
    send,
    log: (text: string) =>
      Effect.logDebug(project("event", { event: "settings-debug", diagnostic: text })),
    claudeStartupNotice: (thread: string) => {
      const sessionId = validateId(engineId, thread, knownSecrets());
      const reason = "Claude did not connect to Pea within 15 seconds.";
      return {
        sessionId,
        reason,
        warning: Effect.logWarning(
          project("event", {
            event: "claude-startup",
            sessionId,
            cause: "claude-startup-timeout",
            diagnostic: reason,
          }),
        ),
      };
    },
    event,
    unavailable: (
      kind: "send" | "set-default",
      model: AuditedModel,
      refs: { sessionId?: string | undefined; setupId?: string | undefined },
    ) => {
      const fields = { ...refs, model, outcome: "refused", cause: "engine-unavailable" } as const;
      return kind === "send"
        ? event("send", fields)
        : event("settings-act", { ...fields, act: kind });
    },
  };
}

export const engineDiagnostics = makeEngineDiagnostics();
