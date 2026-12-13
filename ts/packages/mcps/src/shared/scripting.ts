import { readFile } from "node:fs/promises";
import z from "zod";
import {
  ADMISSION_RESEND_HEADER,
  actionAdmissionSchema,
  canonicalRouteInput,
  capabilityActOutcomeSchema,
  capabilityActRequestSchema,
  documentKeySchema,
  type ActionReceipt,
  type CapabilityActOutcome,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import type { HostOpResponse, HostSessionScope } from "@pe/host-contracts/operation-types";
import { readPeError } from "@pe/host-contracts/pe-api";
import {
  ActionResultError,
  actionResult,
  readAction,
  submitAction,
  waitForAction,
} from "@pe/product-catalog/client/actions";
import { firstNonBlank } from "@pe/product-catalog/client/cli-values";
import { retainedScriptIntent } from "@pe/product-catalog/client/script-intent";
import { HostRpcCaller } from "@pe/product-catalog/node/host-rpc-caller";
import { contextFetch as fetch, readOutbox, writeOutbox } from "@pe/runtime/context";

// Defaults live in the C# request DTO (ExecuteRevitScriptRequest) — this layer passes values
// through untouched so there is exactly one source of truth for scripting semantics.
export const scriptExecuteInputSchema = z.object({
  scriptContent: z
    .string()
    .optional()
    .describe(
      'Trusted in-process C# snippet. Prefer Execute-body statements such as WriteLine("..."); optional leading using directives are allowed. A full public sealed class deriving PeScriptContainer with public override void Execute() is also allowed. Mutually exclusive with sourcePath.',
    ),
  sourcePath: z
    .string()
    .optional()
    .describe(
      "Workspace-relative .cs path of a pod entrypoint declared in pod.json, for example src/SampleScript.cs. Mutually exclusive with scriptContent.",
    ),
  workspaceKey: z
    .string()
    .optional()
    .describe("Pe scripting workspace (pod) key. Defaults to the runtime workspace."),
  sourceName: z
    .string()
    .optional()
    .describe("Synthetic source filename used for inline trace files and compile diagnostics."),
  permissionMode: z
    .enum(["ReadOnly", "WriteTransaction", "NoTransaction"])
    .optional()
    .describe(
      "Host default is ReadOnly: changes are discarded. Use WriteTransaction for document edits. Use NoTransaction only for APIs such as Document.SaveAs that reject an open transaction; it has no rollback guard.",
    ),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(3600)
    .optional()
    .describe(
      "Cooperative execution timeout (host default 600s). Scripts must check ct / ThrowIfCancelled() to be interruptible.",
    ),
});

export const scriptBootstrapInputSchema = z.object({
  workspaceKey: z
    .string()
    .optional()
    .describe("Pe scripting workspace (pod) key. Defaults to the runtime workspace."),
});

const opCancelInputSchema = z.object({
  requestId: z.string().describe("The requestId the in-flight operation was sent under."),
});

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

const UNCERTAIN = new Set([
  "capability.pending",
  "capability.post-unconfirmed",
  "journal.discarded",
  "journal.future-send",
]);
const slotOf = (base: string, id: string) => `pe-cli-do:${base}:${id}`;
const isUuid = (id: string) => z.uuid().safeParse(id).success;
const clearBox = (slot?: string, id?: string) => {
  if (slot && id && readOutbox(slot)?.id === id) writeOutbox(slot);
};
function assertIntent(
  id: string,
  stored: Pick<ActionReceipt, "key" | "target" | "input">,
  key: string,
  target: ExecutionTarget | undefined,
  partial?: Record<string, unknown>,
  full = false,
) {
  const b = stored.target.kind === "unavailable-original" ? stored.target.original : stored.target;
  const okTarget =
    !target ||
    (target.kind === "document"
      ? b.kind === "document" &&
        b.key === target.key &&
        (!target.session || b.session === target.session)
      : canonicalRouteInput(target) === canonicalRouteInput(b));
  const s = key.startsWith("script:")
    ? retainedScriptIntent(key, partial ?? {}, stored.input)
    : undefined;
  const want = s ? s.input : partial;
  const okKey =
    (!key.startsWith("script:") || Boolean(s)) &&
    (stored.key === (s ? s.key : key.replace(/^op:/, "")) || stored.key === key);
  const okInput =
    !want ||
    (full
      ? canonicalRouteInput(stored.input) === canonicalRouteInput(want)
      : key.startsWith("script:") ||
        Object.entries(want).every(
          ([k, v]) => canonicalRouteInput(stored.input[k]) === canonicalRouteInput(v),
        ));
  if (!okTarget || !okKey || !okInput)
    throw Error(`Action '${id}' already holds a different intent or target`);
}
const toOutcome = (id: string, row: ActionReceipt | { state: "detached" }): CapabilityActOutcome =>
  row.state === "detached"
    ? {
        kind: "refused",
        refused: true,
        code: "capability.pending",
        reason: `Action '${id}' is still running.`,
        actionId: id,
      }
    : { kind: "executed", result: { kind: "receipt", receipt: row } };

/** Mint a Place opening identity from `/pe/places` for capabilities that open a tool or Page. */
export const readPlaceOpening = async (hostBaseUrl: string, requestId: string) => {
  const { hostStart, ticket } = await createPeClient(hostBaseUrl, fetch).call("places.get", {});
  return { requestId, hostStart, ticket };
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

/** Caller-authorized pre-read recovery by original action ID (UUID or legacy non-UUID). */
export async function recoverCliDo(o: {
  hostBaseUrl: string;
  id: string;
  key: string;
  target?: ExecutionTarget;
  partialInput?: Record<string, unknown>;
  fullInput?: boolean;
  timeoutMs?: number;
}): Promise<CapabilityActOutcome | undefined> {
  const slot = slotOf(o.hostBaseUrl, o.id);
  const pending = readOutbox(slot);
  const row = await readAction(o.id, o.hostBaseUrl);
  if (row) {
    assertIntent(o.id, row, o.key, o.target, o.partialInput, o.fullInput);
    const settled =
      row.state === "running"
        ? await waitForAction(o.id, o.hostBaseUrl, o.timeoutMs ?? 30_000)
        : row;
    if (settled.state !== "detached") clearBox(slot, o.id);
    return toOutcome(o.id, settled);
  }
  if (!pending?.admission) return undefined;
  assertIntent(o.id, pending.admission, o.key, o.target, o.partialInput, o.fullInput);
  return callHostDoRaw(
    o.hostBaseUrl,
    { id: o.id, key: o.key, target: pending.admission.target, input: pending.admission.input },
    o.timeoutMs,
  );
}

/** Send one Host Do request with caller-bound durable outbox custody and first-send resend header. */
export async function callHostDoRaw(
  hostBaseUrl: string,
  body: {
    id?: string;
    key: string;
    target?: ExecutionTarget;
    input?: Record<string, unknown>;
    mode?: "safe" | "full";
    opening?: z.input<typeof capabilityActRequestSchema>["opening"];
  },
  timeoutMs = 30_000,
): Promise<CapabilityActOutcome> {
  const { id } = body;
  const opKey = body.key.replace(/^op:/, "");
  const input = body.input
    ? (JSON.parse(JSON.stringify(body.input)) as Record<string, unknown>)
    : {};
  const slot = id ? slotOf(hostBaseUrl, id) : undefined;
  if (id && !isUuid(id)) {
    let target: ExecutionTarget = body.target ?? { kind: "host" };
    if (target.kind === "document" && !("fence" in target && target.fence)) {
      const { key, session } = target;
      const { sessions } = await new HostRpcCaller({ hostBaseUrl }).call("bridge.sessions.list");
      const m = sessions.flatMap((s) =>
        (s.openDocuments ?? []).flatMap((d) =>
          d.key === key && (!session || s.sessionId === session) && d.fence
            ? [{ kind: "document" as const, key, session: s.sessionId, fence: d.fence }]
            : [],
        ),
      );
      if (m.length !== 1) throw Error(`Document '${key}' is not open.`);
      target = m[0]!;
    }
    return toOutcome(
      id,
      await submitAction(
        actionAdmissionSchema.parse({ id, key: opKey, target, input }),
        hostBaseUrl,
        timeoutMs,
        slot,
      ),
    );
  }
  const pending = slot ? readOutbox(slot) : undefined;
  if (pending?.admission && id)
    assertIntent(id, pending.admission, body.key, body.target, input, true);
  const sentAt = pending?.sentAt ?? new Date().toISOString();
  let resent = Boolean(pending?.admission);
  if (slot && id && !resent)
    writeOutbox(slot, {
      id,
      sentAt,
      admission: actionAdmissionSchema.parse({
        id,
        key: body.key,
        target: body.target ?? { kind: "host" },
        input,
      }),
    });
  const parsed = capabilityActRequestSchema.parse({ ...body, ...(body.input && { input }) });
  const deadline = Date.now() + timeoutMs;
  for (; ; resent = true) {
    let res: Response;
    try {
      res = await createPeClient(hostBaseUrl, fetch).response(
        "capabilities.act",
        { body: parsed },
        {
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
          ...(resent && { headers: { [ADMISSION_RESEND_HEADER]: sentAt } }),
        },
      );
    } catch (error) {
      if (Date.now() < deadline && id) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      if (id)
        throw new ActionResultError({ state: "detached", id, key: opKey, acceptance: "unknown" });
      throw error;
    }
    if (!res.ok) {
      const f = await readPeError(res);
      const d = f.details as { refusal?: unknown; notDispatched?: unknown } | undefined;
      if (d?.notDispatched === true) clearBox(slot, id);
      throw Object.assign(Error(f.message), d?.refusal ? { refusal: d.refusal } : {});
    }
    const out = capabilityActOutcomeSchema.parse(await res.json());
    if (
      out.kind === "refused"
        ? !UNCERTAIN.has(out.code)
        : out.kind !== "executed" ||
          out.result.kind === "immediate" ||
          out.result.receipt.state !== "running"
    )
      clearBox(slot, id);
    return out;
  }
}

/** Send one Host Do request with durable outbox custody and unwrap the execution result. */
export async function callHostDo(
  hostBaseUrl: string,
  body: Parameters<typeof callHostDoRaw>[1],
  timeoutMs = 30_000,
): Promise<unknown> {
  return unwrapDoOutcome(body.key, await callHostDoRaw(hostBaseUrl, body, timeoutMs));
}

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
    const id = this.context.actionId ?? (key === "op.cancel" ? undefined : crypto.randomUUID());
    const target = doTarget(this.context);
    return callHostDo(
      this.context.hostBaseUrl,
      { key: `op:${key}`, input, ...(id && { id }), ...(target && { target }) },
      this.context.timeoutMs ?? scriptClientTimeoutMs(this.context.timeoutSeconds),
    ) as Promise<ScriptingResponses[K]>;
  }

  execute(input: ScriptExecuteInput) {
    if (input.scriptContent != null && input.sourcePath != null)
      throw new Error(
        "Provide either scriptContent (inline C#) or sourcePath (a pod entrypoint under src/), not both.",
      );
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

async function readCliStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
