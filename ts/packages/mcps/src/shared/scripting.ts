import { readFile } from "node:fs/promises";
import z from "zod";
import {
  ADMISSION_RESEND_HEADER,
  canonicalRouteInput,
  capabilityActOutcomeSchema,
  capabilityActRequestSchema,
  documentKeySchema,
  type CapabilityActOutcome,
  type CapabilityActRequest,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import type { HostOpResponse, HostSessionScope } from "@pe/host-contracts/operation-types";
import { readPeError } from "@pe/host-contracts/pe-api";
import { ActionResultError, actionResult } from "@pe/product-catalog/client/actions";
import { firstNonBlank } from "@pe/product-catalog/client/cli-values";
import { HostRpcCaller } from "@pe/product-catalog/node/host-rpc-caller";
import {
  contextFetch as fetch,
  readDoOutbox,
  writeDoOutbox,
  type CliDoOutboxRecord,
} from "@pe/runtime/context";

export const scriptExecuteInputSchema = z.object({
  scriptContent: z.string().optional(),
  sourcePath: z.string().optional(),
  workspaceKey: z.string().optional(),
  sourceName: z.string().optional(),
  permissionMode: z.enum(["ReadOnly", "WriteTransaction", "NoTransaction"]).optional(),
  timeoutSeconds: z.number().int().min(1).max(3600).optional(),
});
export const scriptBootstrapInputSchema = z.object({ workspaceKey: z.string().optional() });
const opCancelInputSchema = z.object({ requestId: z.string() });

export type ScriptRuntimeContext = HostSessionScope & {
  hostBaseUrl: string;
  workspaceKey: string;
  actionId?: string;
  timeoutSeconds?: number;
  timeoutMs?: number;
};
export type ScriptExecuteInput = z.input<typeof scriptExecuteInputSchema>;
export type ScriptBootstrapInput = z.input<typeof scriptBootstrapInputSchema>;
export type OpCancelInput = z.input<typeof opCancelInputSchema>;

const KEEP_OUTBOX_REFUSALS = new Set([
  "capability.pending",
  "capability.post-unconfirmed",
  "journal.discarded",
  "journal.storage",
  "host.inproc-unavailable",
]);
const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled", "incomplete"]);
const ACTION_ID_HEADER = "x-pe-action-id";
const isUuid = (id: string) => z.uuid().safeParse(id).success;

/** Mint a Place opening identity from `/pe/places` for capabilities that open a tool or Page. */
export const readPlaceOpening = async (hostBaseUrl: string, requestId?: string) => {
  const { hostStart, ticket } = await createPeClient(hostBaseUrl, fetch).call("places.get", {});
  return {
    requestId: (requestId && z.uuid().safeParse(requestId).data) ?? crypto.randomUUID(),
    hostStart,
    ticket,
  };
};

/** Unwrap a Host Do outcome into its result value or throw the typed refusal / detached error. */
export function unwrapDoOutcome(key: string, outcome: CapabilityActOutcome): unknown {
  if (outcome.kind === "refused") {
    if (outcome.code === "capability.pending" && outcome.actionId)
      throw new ActionResultError({
        state: "detached",
        id: outcome.actionId,
        key: key.replace(/^op:/, ""),
        acceptance: "admitted",
      });
    throw Object.assign(Error(outcome.reason), { refusal: outcome });
  }
  if (outcome.kind !== "executed") throw Error(`Unexpected Do outcome '${outcome.kind}'.`);
  return outcome.result.kind === "immediate"
    ? outcome.result.data
    : actionResult(outcome.result.receipt);
}

/** Compare an explicit CLI target against a pending outbox target (bare doc keys ignore fence). */
export const samePendingTarget = (
  want: ExecutionTarget | undefined,
  stored: ExecutionTarget | undefined,
): boolean => {
  if (!want) return true;
  if (!stored) return false;
  if (want.kind === "document" && stored.kind === "document")
    return want.key === stored.key && (!want.session || want.session === stored.session);
  return canonicalRouteInput(want) === canonicalRouteInput(stored);
};

export type HostDoWireBody = {
  id?: string;
  key: string;
  target?: ExecutionTarget;
  input?: Record<string, unknown>;
  mode?: "safe" | "full";
  surface?: CapabilityActRequest["surface"];
  opening?: z.input<typeof capabilityActRequestSchema>["opening"];
};

function prepareDoWire(body: HostDoWireBody) {
  const { id, ...rest } = body;
  const input = rest.input
    ? (JSON.parse(JSON.stringify(rest.input)) as Record<string, unknown>)
    : undefined;
  return {
    id,
    request: capabilityActRequestSchema.parse({
      ...rest,
      ...(input !== undefined && { input }),
      ...(id && isUuid(id) && { id }),
    }),
  };
}

async function postDo(
  hostBaseUrl: string,
  request: CapabilityActRequest,
  timeoutMs: number,
  headers?: Record<string, string>,
) {
  const res = await createPeClient(hostBaseUrl, fetch).response(
    "capabilities.act",
    { body: request },
    {
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
      ...(headers && Object.keys(headers).length ? { headers } : {}),
    },
  );
  if (!res.ok) {
    const f = await readPeError(res);
    const d = f.details as { refusal?: unknown } | undefined;
    return {
      ok: false as const,
      status: res.status,
      error: Object.assign(Error(f.message), d?.refusal ? { refusal: d.refusal } : {}),
    };
  }
  return { ok: true as const, outcome: capabilityActOutcomeSchema.parse(await res.json()) };
}

/** Send one Host Do request directly (UUID in `body.id`, legacy non-UUID in `x-pe-action-id`). */
export async function callHostDoRaw(
  hostBaseUrl: string,
  body: HostDoWireBody,
  timeoutMs = 30_000,
): Promise<CapabilityActOutcome> {
  const { id, request } = prepareDoWire(body);
  const res = await postDo(
    hostBaseUrl,
    request,
    timeoutMs,
    id && !isUuid(id) ? { [ACTION_ID_HEADER]: id } : undefined,
  );
  if (!res.ok) throw res.error;
  return res.outcome;
}

/**
 * Shared out-of-process CLI Do runner with caller-bound durable `do-outbox` custody.
 * Persists full typed Do intent + `firstSentAt` before first send, sends `ADMISSION_RESEND_HEADER`
 * on retries across restarts, and clears the outbox only on definitive settlement or clean
 * first-send pre-dispatch refusal.
 */
export async function cliDo(o: {
  hostBaseUrl: string;
  actionId?: string;
  timeoutMs?: number;
  resolve: (pending: CliDoOutboxRecord["request"] | undefined) => Promise<HostDoWireBody>;
}): Promise<CapabilityActOutcome> {
  const pending = o.actionId ? readDoOutbox(o.hostBaseUrl, o.actionId) : undefined;
  const resolved = await o.resolve(pending?.request);
  const actionId = o.actionId ?? resolved.id ?? crypto.randomUUID();
  const { request: parsedNoId } = prepareDoWire({ ...resolved, id: undefined });
  const firstSentAt = pending?.firstSentAt ?? new Date().toISOString();
  let wasResend = Boolean(pending);
  if (!pending)
    writeDoOutbox(o.hostBaseUrl, actionId, { actionId, firstSentAt, request: parsedNoId });
  const wireBody = isUuid(actionId)
    ? capabilityActRequestSchema.parse({ ...parsedNoId, id: actionId })
    : parsedNoId;
  const deadline = Date.now() + (o.timeoutMs ?? 30_000);
  for (; ; wasResend = true) {
    let res: Awaited<ReturnType<typeof postDo>>;
    try {
      res = await postDo(o.hostBaseUrl, wireBody, deadline - Date.now(), {
        ...(!isUuid(actionId) && { [ACTION_ID_HEADER]: actionId }),
        ...(wasResend && { [ADMISSION_RESEND_HEADER]: firstSentAt }),
      });
    } catch {
      if (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      throw new ActionResultError({
        state: "detached",
        id: actionId,
        key: parsedNoId.key.replace(/^op:/, ""),
        acceptance: "unknown",
      });
    }
    if (!res.ok) {
      if (!wasResend && res.status >= 400 && res.status < 500)
        writeDoOutbox(o.hostBaseUrl, actionId);
      throw res.error;
    }
    const { outcome: out } = res;
    const settled =
      out.kind === "opened" ||
      out.kind === "posted" ||
      (out.kind === "executed" &&
        (out.result.kind === "immediate" || TERMINAL_STATES.has(out.result.receipt.state)));
    if (settled || (!wasResend && out.kind === "refused" && !KEEP_OUTBOX_REFUSALS.has(out.code)))
      writeDoOutbox(o.hostBaseUrl, actionId);
    return out;
  }
}

/** Send one Host Do request directly and unwrap its execution result. */
export const callHostDo = async (
  hostBaseUrl: string,
  body: HostDoWireBody,
  timeoutMs = 30_000,
): Promise<unknown> => unwrapDoOutcome(body.key, await callHostDoRaw(hostBaseUrl, body, timeoutMs));

/** Convert a flat session/document scope into a typed Host Do target. */
export const doTarget = (scope: HostSessionScope): ExecutionTarget | undefined =>
  scope.documentKey
    ? {
        kind: "document",
        key: documentKeySchema.parse(scope.documentKey),
        ...(scope.bridgeSessionId && { session: scope.bridgeSessionId }),
        ...(scope.documentFence && { fence: scope.documentFence }),
      }
    : scope.bridgeSessionId
      ? { kind: "session", session: scope.bridgeSessionId }
      : scope.session && ("id" in scope.session || "pid" in scope.session)
        ? { kind: "sdk-session", selection: scope.session }
        : undefined;

export class ScriptingTools {
  constructor(private readonly context: ScriptRuntimeContext) {}

  private act<K extends Exclude<keyof ScriptingResponses, "pod.list">>(
    key: K,
    input: Record<string, unknown> = {},
  ): Promise<ScriptingResponses[K]> {
    const target = doTarget(this.context);
    const timeoutMs = this.context.timeoutMs ?? scriptClientTimeoutMs(this.context.timeoutSeconds);
    if (key === "op.cancel")
      return callHostDo(
        this.context.hostBaseUrl,
        { key: `op:${key}`, input, ...(target && { target }) },
        timeoutMs,
      ) as Promise<ScriptingResponses[K]>;
    return cliDo({
      hostBaseUrl: this.context.hostBaseUrl,
      actionId: this.context.actionId,
      timeoutMs,
      resolve: async (pending) => {
        const wantKey = `op:${key}`;
        if (pending) {
          if (
            pending.key !== wantKey ||
            !samePendingTarget(target, pending.target) ||
            canonicalRouteInput(pending.input ?? {}) !== canonicalRouteInput(input)
          )
            throw Error(
              `Action '${this.context.actionId}' has an unacknowledged immutable request`,
            );
          return pending;
        }
        return { key: wantKey, input, ...(target && { target }) };
      },
    }).then((out) => unwrapDoOutcome(`op:${key}`, out)) as Promise<ScriptingResponses[K]>;
  }

  execute(input: ScriptExecuteInput) {
    if (input.scriptContent != null && input.sourcePath != null)
      throw new Error("Provide either scriptContent (inline C#) or sourcePath, not both.");
    const body: Record<string, unknown> = {
      workspaceKey: input.workspaceKey ?? this.context.workspaceKey,
    };
    for (const [k, v] of Object.entries(input)) if (v != null && k !== "workspaceKey") body[k] = v;
    return this.act("scripting.execute", body);
  }
  cancel(input: OpCancelInput) {
    return this.act("op.cancel", { requestId: input.requestId });
  }
  bootstrap(input: ScriptBootstrapInput) {
    return this.act("scripting.workspace.bootstrap", {
      workspaceKey: input.workspaceKey ?? this.context.workspaceKey,
    });
  }
  listPods() {
    return new HostRpcCaller({
      ...this.context,
      timeoutMs: this.context.timeoutMs ?? scriptClientTimeoutMs(this.context.timeoutSeconds),
    }).call("pod.list");
  }
  static fromContext(context: ScriptRuntimeContext): ScriptingTools {
    return new ScriptingTools({
      ...context,
      timeoutMs: context.timeoutMs ?? scriptClientTimeoutMs(context.timeoutSeconds),
    });
  }
}

type ScriptingResponses = {
  "scripting.execute": HostOpResponse<"scripting.execute">;
  "scripting.workspace.bootstrap": HostOpResponse<"scripting.workspace.bootstrap">;
  "op.cancel": HostOpResponse<"op.cancel">;
  "pod.list": HostOpResponse<"pod.list">;
};

export const executeScriptViaHost = (input: ScriptExecuteInput, context: ScriptRuntimeContext) =>
  ScriptingTools.fromContext(context).execute(input);
export const bootstrapScriptWorkspace = (
  input: ScriptBootstrapInput,
  context: ScriptRuntimeContext,
) => ScriptingTools.fromContext(context).bootstrap(input);
export const scriptClientTimeoutMs = (timeoutSeconds: number | undefined): number =>
  ((timeoutSeconds ?? 600) + 90) * 1000;

/** Shared CLI content sourcing: exactly one of --script-content, --file, or --stdin. */
export async function resolveCliScriptContent(values: {
  scriptContent?: unknown;
  file?: unknown;
  stdin?: unknown;
}): Promise<string | undefined> {
  const explicit = firstNonBlank(values.scriptContent);
  const file = firstNonBlank(values.file);
  const stdin = values.stdin === true;
  if ([explicit, file, stdin].filter(Boolean).length > 1)
    throw new Error("Provide only one of --script-content, --file, or --stdin.");
  return explicit ?? (file ? readFile(file, "utf-8") : stdin ? readCliStdin() : undefined);
}

export function parseCliPermissionMode(
  value: unknown,
): "ReadOnly" | "WriteTransaction" | "NoTransaction" | undefined {
  const text = firstNonBlank(value);
  if (!text) return undefined;
  if (text === "ReadOnly" || text === "WriteTransaction" || text === "NoTransaction") return text;
  throw new Error(
    "Unknown permission mode. Expected ReadOnly, WriteTransaction, or NoTransaction.",
  );
}

export async function readCliStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
