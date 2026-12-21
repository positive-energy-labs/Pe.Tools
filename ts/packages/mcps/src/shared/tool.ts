import type { z } from "zod";
import type { Caller } from "@pe/host-contracts/agent";
import { bindHostOrigin, carriesCallerContext } from "@pe/runtime/context";
import { resolveHostBaseUrl } from "@pe/product-catalog/node/host-config";

export interface PeaToolHost {
  readonly baseUrl: string;
  readonly publicBaseUrl: string;
  readonly caller: Caller | undefined;
  readonly signal: AbortSignal | undefined;
  readonly carriesContext: boolean;
}

export interface McpToolContext {
  readonly agent: { readonly toolCallId: string };
  readonly mcp: { readonly extra: { readonly requestId: unknown } };
  readonly host: PeaToolHost;
}

export type McpTool<S extends z.ZodType = z.ZodType> = {
  id: string;
  description: string;
  inputSchema: S;
  execute: (input: z.infer<S>, context: McpToolContext) => Promise<unknown>;
  toModelOutput?: (output: unknown) => unknown;
};

export const createTool = <S extends z.ZodType>(tool: McpTool<S>): McpTool<S> => tool;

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
      carriesContext: options.caller.kind !== "anonymous",
    },
    release: origin.release,
  };
};
