import type { z } from "zod";
import type { Caller } from "@pe/host-contracts/agent";
import { bindHostOrigin, carriesCallerContext } from "@pe/runtime/context";
import { resolveHostBaseUrl } from "@pe/product-catalog/node/host-config";

/**
 * The host one tool call speaks to, passed explicitly (P-009: no ambient context). Every Pe client
 * call of the tool uses `baseUrl`; model-facing links use `publicBaseUrl`.
 */
export interface PeaToolHost {
  /** In the host: a private `*.pe.invalid` origin bound to this call's identity. In a CLI: the host. */
  readonly baseUrl: string;
  /** What a person or model may open: the host's real address. */
  readonly publicBaseUrl: string;
  /** The verified caller of this call; undefined out of process (the host names it from the token). */
  readonly caller: Caller | undefined;
  readonly signal: AbortSignal | undefined;
  /** Whether this call carries a caller context of its own (so may name a thread of its own). */
  readonly carriesContext: boolean;
}

export interface McpToolContext {
  readonly agent: { readonly toolCallId: string };
  /** The v1-shaped extra some tools still read the MCP request id from. */
  readonly mcp: { readonly extra: { readonly requestId: unknown } };
  readonly host: PeaToolHost;
}

/** A tool exposes only prepared calls so the server always receives their output policy. */
export type McpTool<S extends z.ZodType = z.ZodType> = {
  id: string;
  description: string;
  inputSchema: S;
  /** Bind the output policy before session admission, without exposing it in the tool schema. */
  prepare: (input: z.infer<S>) => {
    readonly mcpOutput?: "activity-inline-only";
    readonly run: (context: McpToolContext) => Promise<unknown>;
  };
  /** Optional model-facing rewrite of a result (text + media parts become MCP content blocks). */
  toModelOutput?: (output: unknown) => unknown;
};

export const createTool = <S extends z.ZodType>({
  execute,
  ...tool
}: Omit<McpTool<S>, "prepare"> & {
  execute: (input: z.infer<S>, context: McpToolContext) => Promise<unknown>;
}): McpTool<S> => ({
  ...tool,
  prepare: (input) => ({ run: (context) => execute(input, context) }),
});

/** Out of process (`pea` CLI, stdio MCP): this process's own caller context rides every host call. */
export const processToolHost = (hostBaseUrl?: string, signal?: AbortSignal): PeaToolHost => {
  const baseUrl = (hostBaseUrl ?? resolveHostBaseUrl()).replace(/\/$/, "");
  return {
    baseUrl,
    publicBaseUrl: baseUrl,
    caller: undefined,
    signal,
    carriesContext: carriesCallerContext(),
  };
};

/**
 * In the host: binds `handle` (the host's in-process door under one verified identity) to a private
 * origin for exactly one tool call. Call `release` when the call settles.
 */
export const inProcessToolHost = (options: {
  readonly handle: (request: Request) => Promise<Response>;
  readonly caller: Caller;
  readonly publicBaseUrl: string;
  readonly signal?: AbortSignal;
}): { readonly host: PeaToolHost; readonly release: () => void } => {
  const origin = bindHostOrigin(options.handle);
  return {
    host: {
      baseUrl: origin.baseUrl,
      publicBaseUrl: options.publicBaseUrl.replace(/\/$/, ""),
      caller: options.caller,
      signal: options.signal,
      // A host-verified caller is always its own context; anonymous is not.
      carriesContext: options.caller.kind !== "anonymous",
    },
    release: origin.release,
  };
};
