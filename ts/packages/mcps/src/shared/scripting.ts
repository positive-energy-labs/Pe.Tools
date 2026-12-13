import { readFile } from "node:fs/promises";
import z from "zod";
import {
  ADMISSION_RESEND_HEADER,
  capabilityActOutcomeSchema,
  capabilityActRequestSchema,
} from "@pe/host-contracts/agent";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import type { HostOpResponse, HostSessionScope } from "@pe/host-contracts/operation-types";
import { readPeError } from "@pe/host-contracts/pe-api";
import { ActionResultError, actionResult } from "@pe/product-catalog/client/actions";
import { HostRpcCaller } from "@pe/product-catalog/node/host-rpc-caller";
import { contextFetch as fetch } from "@pe/runtime/context";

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

/** Send one Host Do (`capabilities.act`) request with original-ID resend on transport loss. */
export async function callHostDo(
  hostBaseUrl: string,
  body: Omit<z.input<typeof capabilityActRequestSchema>, "input"> & {
    input?: Record<string, unknown>;
  },
  timeoutMs = 30_000,
): Promise<unknown> {
  const parsed = capabilityActRequestSchema.parse({
    ...body,
    ...(body.input !== undefined && { input: JSON.parse(JSON.stringify(body.input)) }),
  });
  const deadline = Date.now() + timeoutMs;
  const sentAt = new Date().toISOString();
  const key = parsed.key.slice(3);
  for (let resent = false; ; resent = true) {
    let response: Response;
    try {
      response = await createPeClient(hostBaseUrl, fetch).response(
        "capabilities.act",
        { body: parsed },
        {
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
          ...(resent && { headers: { [ADMISSION_RESEND_HEADER]: sentAt } }),
        },
      );
    } catch (error) {
      if (Date.now() < deadline && parsed.id) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      if (parsed.id)
        throw new ActionResultError({
          state: "detached",
          id: parsed.id,
          key,
          acceptance: "unknown",
        });
      throw error;
    }
    if (!response.ok) {
      const failure = await readPeError(response);
      const refusal = (failure.details as { refusal?: unknown } | undefined)?.refusal;
      throw Object.assign(Error(failure.message), refusal ? { refusal } : {});
    }
    const outcome = capabilityActOutcomeSchema.parse(await response.json());
    if (outcome.kind === "refused") {
      if (outcome.code === "capability.pending" && outcome.actionId)
        throw new ActionResultError({
          state: "detached",
          id: outcome.actionId,
          key,
          acceptance: "admitted",
        });
      throw Object.assign(Error(outcome.reason), { refusal: outcome });
    }
    if (outcome.kind !== "executed") throw Error(`Unexpected Do outcome '${outcome.kind}'.`);
    return outcome.result.kind === "immediate"
      ? outcome.result.data
      : actionResult(outcome.result.receipt);
  }
}

/** Convert a flat session/document scope into a typed Host Do target. */
export const doTarget = (scope: HostSessionScope) =>
  scope.documentKey
    ? {
        kind: "document" as const,
        key: scope.documentKey,
        ...(scope.bridgeSessionId && { session: scope.bridgeSessionId }),
        ...(scope.documentFence && { fence: scope.documentFence }),
      }
    : scope.bridgeSessionId
      ? { kind: "session" as const, session: scope.bridgeSessionId }
      : scope.session && ("id" in scope.session || "pid" in scope.session)
        ? { kind: "sdk-session" as const, selection: scope.session }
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

    // Omit nullish optional keys: the admission input is compared byte for byte against the
    // original intent, and an explicit `undefined` is not the same request as an absent key.
    return this.act("scripting.execute", {
      ...(input.scriptContent != null ? { scriptContent: input.scriptContent } : {}),
      ...(input.sourcePath != null ? { sourcePath: input.sourcePath } : {}),
      workspaceKey: input.workspaceKey ?? this.context.workspaceKey,
      ...(input.sourceName != null ? { sourceName: input.sourceName } : {}),
      ...(input.permissionMode != null ? { permissionMode: input.permissionMode } : {}),
      ...(input.timeoutSeconds != null ? { timeoutSeconds: input.timeoutSeconds } : {}),
    });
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
      hostBaseUrl: this.context.hostBaseUrl,
      bridgeSessionId: this.context.bridgeSessionId,
      documentKey: this.context.documentKey,
      documentFence: this.context.documentFence,
      session: this.context.session,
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

export function executeScriptViaHost(input: ScriptExecuteInput, context: ScriptRuntimeContext) {
  return ScriptingTools.fromContext(context).execute(input);
}

export function bootstrapScriptWorkspace(
  input: ScriptBootstrapInput,
  context: ScriptRuntimeContext,
) {
  return ScriptingTools.fromContext(context).bootstrap(input);
}

/** Client-side RPC timeout wide enough for the host's admission wait + execution timeout. */
export function scriptClientTimeoutMs(timeoutSeconds: number | undefined): number {
  return ((timeoutSeconds ?? 600) + 90) * 1000;
}

/**
 * Shared CLI content sourcing: exactly one of --script-content, --file, or --stdin.
 * Ambiguous combinations are an error, not a silent precedence.
 */
export async function resolveCliScriptContent(values: {
  scriptContent?: unknown;
  file?: unknown;
  stdin?: unknown;
}): Promise<string | undefined> {
  const explicit = asNonBlankString(values.scriptContent);
  const file = asNonBlankString(values.file);
  const stdin = values.stdin === true;
  const sourceCount = [explicit, file, stdin ? "stdin" : undefined].filter(Boolean).length;
  if (sourceCount > 1) throw new Error("Provide only one of --script-content, --file, or --stdin.");

  if (explicit) return explicit;
  if (file) return readFile(file, "utf-8");
  if (stdin) return readCliStdin();
  return undefined;
}

export function parseCliPermissionMode(
  value: unknown,
): "ReadOnly" | "WriteTransaction" | "NoTransaction" | undefined {
  const text = asNonBlankString(value);
  if (!text) return undefined;
  switch (text) {
    case "ReadOnly":
      return "ReadOnly";
    case "WriteTransaction":
      return "WriteTransaction";
    case "NoTransaction":
      return "NoTransaction";
    default:
      throw new Error(
        "Unknown permission mode. Expected ReadOnly, WriteTransaction, or NoTransaction.",
      );
  }
}

function asNonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readCliStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let content = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      content += chunk;
    });
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolve(content));
  });
}
