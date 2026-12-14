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
import { HostRpcCaller } from "./host-rpc-caller.ts";
import {
  claimDoOutbox,
  clearDoOutbox,
  contextFetch as fetch,
  readDoOutbox,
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

const READ_ONLY_CONTROLS = new Set(["op:action.read", "op:op.cancel"]);
const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled", "incomplete"]);
const ACTION_ID_HEADER = "x-pe-action-id";
const NOT_DISPATCHED_HEADER = "x-pe-not-dispatched";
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

/** Compare explicit CLI/MCP arguments against a pending outbox request (throws on mismatch). */
export function assertPendingDoMatch(
  actionId: string | undefined,
  pending: CliDoOutboxRecord["request"],
  want: {
    key: string;
    mode?: "safe" | "full";
    target?: ExecutionTarget;
    input?: unknown;
    hasInput?: boolean;
  },
): CliDoOutboxRecord["request"] {
  const sameTarget =
    !want.target ||
    (pending.target !== undefined &&
      (want.target.kind === "document" && pending.target.kind === "document"
        ? want.target.key === pending.target.key &&
          (!want.target.session || want.target.session === pending.target.session)
        : canonicalRouteInput(want.target) === canonicalRouteInput(pending.target)));
  const sameInput =
    !want.hasInput ||
    canonicalRouteInput(want.input ?? {}) === canonicalRouteInput(pending.input ?? {});
  if (
    pending.key !== want.key ||
    (want.mode !== undefined && pending.mode !== want.mode) ||
    !sameTarget ||
    !sameInput
  )
    throw Error(`Action '${actionId}' has an unacknowledged immutable request`);
  return pending;
}

type HostDoWireBody = Omit<z.input<typeof capabilityActRequestSchema>, "id" | "input" | "key"> & {
  id?: string;
  key: string;
  input?: Record<string, unknown>;
};
const prepareDoWire = ({ id, ...rest }: HostDoWireBody) => ({
  id,
  request: capabilityActRequestSchema.parse({
    ...rest,
    ...(rest.input && { input: JSON.parse(JSON.stringify(rest.input)) }),
    ...(id && isUuid(id) && { id }),
  }),
});

const sendDoFetch = (
  hostBaseUrl: string,
  body: CapabilityActRequest,
  timeoutMs: number,
  headers?: Record<string, string>,
) =>
  createPeClient(hostBaseUrl, fetch).response(
    "capabilities.act",
    { body },
    {
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
      // Cold Revit opens take minutes. Give the journal the caller's wait budget,
      // reserving time for the receipt to arrive before the HTTP client aborts.
      headers: {
        ...headers,
        ...((body.key === "op:instances.open" || body.key === "op:instances.start") && {
          Prefer: `wait=${Math.max(1, Math.floor(timeoutMs / 1000) - 3)}`,
        }),
      },
    },
  );

async function parseDoResponse(res: Response) {
  const hdr = res.headers.get(NOT_DISPATCHED_HEADER) === "1";
  if (res.ok)
    return {
      ok: true as const,
      notDispatched: hdr,
      outcome: capabilityActOutcomeSchema.parse(await res.json()),
    };
  const f = await readPeError(res);
  const d = f.details as { refusal?: unknown; notDispatched?: unknown } | undefined;
  return {
    ok: false as const,
    notDispatched: hdr || d?.notDispatched === true,
    error: Object.assign(Error(f.message), d?.refusal ? { refusal: d.refusal } : {}),
  };
}

/** Send one Host Do request directly (UUID in `body.id`, legacy non-UUID in `x-pe-action-id`). */
export async function callHostDoRaw(
  hostBaseUrl: string,
  body: HostDoWireBody,
  timeoutMs = 30_000,
): Promise<CapabilityActOutcome> {
  const { id, request } = prepareDoWire(body);
  const hdrs = id && !isUuid(id) ? { [ACTION_ID_HEADER]: id } : undefined;
  const parsed = await parseDoResponse(await sendDoFetch(hostBaseUrl, request, timeoutMs, hdrs));
  if (!parsed.ok) throw parsed.error;
  return parsed.outcome;
}

/** Shared out-of-process CLI/MCP Do runner with atomic caller-bound `do-outbox` custody. */
export async function cliDo(o: {
  hostBaseUrl: string;
  actionId?: string;
  timeoutMs?: number;
  resolve: (pending: CliDoOutboxRecord["request"] | undefined) => Promise<HostDoWireBody>;
}): Promise<CapabilityActOutcome> {
  const pending = o.actionId ? readDoOutbox(o.hostBaseUrl, o.actionId) : undefined;
  let resolved = await o.resolve(pending?.request);
  let req = prepareDoWire({ ...resolved, id: undefined }).request;
  if (!pending && READ_ONLY_CONTROLS.has(req.key))
    return callHostDoRaw(o.hostBaseUrl, { ...resolved, id: o.actionId }, o.timeoutMs);
  const actionId = o.actionId ?? resolved.id ?? crypto.randomUUID();
  let firstSentAt = pending?.firstSentAt ?? new Date().toISOString();
  let wasResend = Boolean(pending);
  if (!pending) {
    const claim = claimDoOutbox(o.hostBaseUrl, actionId, { actionId, firstSentAt, request: req });
    if (!claim.claimed) {
      resolved = await o.resolve(claim.record.request);
      if (
        canonicalRouteInput(prepareDoWire({ ...resolved, id: undefined }).request) !==
        canonicalRouteInput(claim.record.request)
      )
        throw Error(`Action '${actionId}' has an unacknowledged immutable request`);
      ({ request: req, firstSentAt } = claim.record);
      wasResend = true;
    }
  }
  const wireBody = isUuid(actionId)
    ? capabilityActRequestSchema.parse({ ...req, id: actionId })
    : req;
  const deadline = Date.now() + (o.timeoutMs ?? 30_000);
  for (; ; wasResend = true) {
    let rawRes: Response;
    try {
      rawRes = await sendDoFetch(o.hostBaseUrl, wireBody, deadline - Date.now(), {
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
        key: req.key.replace(/^op:/, ""),
        acceptance: "unknown",
      });
    }
    const parsed = await parseDoResponse(rawRes);
    if (!parsed.ok) {
      if (!wasResend && parsed.notDispatched) clearDoOutbox(o.hostBaseUrl, actionId, firstSentAt);
      throw parsed.error;
    }
    const out = parsed.outcome;
    const settled =
      out.kind === "opened" ||
      out.kind === "posted" ||
      (out.kind === "executed" &&
        (out.result.kind === "immediate" || TERMINAL_STATES.has(out.result.receipt.state)));
    if (settled || (!wasResend && out.kind === "refused" && parsed.notDispatched))
      clearDoOutbox(o.hostBaseUrl, actionId, firstSentAt);
    return out;
  }
}

/** Send one Host Do request directly and unwrap its execution result. */
export const callHostDo = async (hostBaseUrl: string, body: HostDoWireBody, timeoutMs = 30_000) =>
  unwrapDoOutcome(body.key, await callHostDoRaw(hostBaseUrl, body, timeoutMs));

/** Convert a flat session/document scope into a typed Host Do target. */
export const doTarget = (s: HostSessionScope): ExecutionTarget | undefined =>
  s.documentKey
    ? {
        kind: "document",
        key: documentKeySchema.parse(s.documentKey),
        ...(s.bridgeSessionId && { session: s.bridgeSessionId }),
        ...(s.documentFence && { fence: s.documentFence }),
      }
    : s.bridgeSessionId
      ? { kind: "session", session: s.bridgeSessionId }
      : s.session && ("id" in s.session || "pid" in s.session)
        ? { kind: "sdk-session", selection: s.session }
        : undefined;

export class ScriptingTools {
  constructor(private readonly context: ScriptRuntimeContext) {}
  private timeoutMs() {
    return this.context.timeoutMs ?? scriptClientTimeoutMs(this.context.timeoutSeconds);
  }
  private act<K extends Exclude<keyof ScriptingResponses, "pod.list">>(
    key: K,
    input: Record<string, unknown> = {},
  ): Promise<ScriptingResponses[K]> {
    const target = doTarget(this.context);
    const wantKey = `op:${key}`;
    return cliDo({
      hostBaseUrl: this.context.hostBaseUrl,
      actionId: this.context.actionId,
      timeoutMs: this.timeoutMs(),
      resolve: async (pending) =>
        pending
          ? assertPendingDoMatch(this.context.actionId, pending, {
              key: wantKey,
              target,
              input,
              hasInput: true,
            })
          : { key: wantKey, input, ...(target && { target }) },
    }).then((out) => unwrapDoOutcome(wantKey, out)) as Promise<ScriptingResponses[K]>;
  }
  execute(input: ScriptExecuteInput) {
    if (input.scriptContent != null && input.sourcePath != null)
      throw Error("Provide either scriptContent (inline C#) or sourcePath, not both.");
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
    return new HostRpcCaller({ ...this.context, timeoutMs: this.timeoutMs() }).call("pod.list");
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
    throw Error("Provide only one of --script-content, --file, or --stdin.");
  return explicit ?? (file ? readFile(file, "utf-8") : stdin ? readCliStdin() : undefined);
}

export function parseCliPermissionMode(
  value: unknown,
): "ReadOnly" | "WriteTransaction" | "NoTransaction" | undefined {
  const t = firstNonBlank(value);
  if (!t) return undefined;
  if (t === "ReadOnly" || t === "WriteTransaction" || t === "NoTransaction") return t;
  throw Error("Unknown permission mode. Expected ReadOnly, WriteTransaction, or NoTransaction.");
}

export async function readCliStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
