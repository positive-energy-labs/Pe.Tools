import {
  canonicalSymbolSchema,
  contributionKey,
  parseRouteKey,
  safeMcpMetadataSchema,
} from "@pe/host-contracts/agent";
import { peaProductTools } from "@pe/mcps";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { bundledPeaSkills } from "@pe/product-catalog/skills";
import { getToolInputProperties, instrument, type BeforeSendFn } from "@posthog/mcp";
import type { PostHog } from "posthog-node";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { receiptJoinSchema, type ReceiptJoin } from "./host-facts.ts";

import type { Caller } from "@pe/host-contracts/agent";
import type { ReceiptExporter } from "./receipt-export.ts";

const token = (value: unknown) =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(value)
    ? value
    : undefined;
const JOIN_PROPERTY = "pe_receipt_join";
const clientNames = new Set([
  "claude-code",
  "claude-desktop",
  "codex",
  "cursor",
  "inspector",
  "mcp-inspector",
]);

const productSkills = new Set(
  bundledPeaSkills.map(({ name }) =>
    contributionKey({ kind: "skill", packageId: "product", path: `skills/${name}` }),
  ),
);
const routeMembers = new Set([undefined, "edit", "history", "view", "set", "open"]);
export function mcpCapabilityKey(parameters: unknown, routes: ReadonlySet<string>) {
  const args = z
    .object({
      key: z.string().optional(),
      member: z.string().optional(),
      language: z.enum(["ts", "cs"]).optional(),
    })
    .safeParse(
      (parameters as { request?: { params?: { arguments?: unknown } } } | null)?.request?.params
        ?.arguments,
    ).data;
  if (!args) return undefined;
  if (args.member) return canonicalSymbolSchema.safeParse(args.member).data ?? "member:";
  if (args.language) return `run:${args.language}`;
  const key = args.key;
  if (!key) return undefined;
  const { entries } = linkedCatalog();
  const operation = /^op:(.+)$/.exec(key)?.[1];
  const route = parseRouteKey(key);
  const ours =
    productSkills.has(key) ||
    (operation && (entries.has(operation) || entries.has(`command:${operation}`))) ||
    (route && (entries.has(key) || (routes.has(route.route) && routeMembers.has(route.member))));
  return ours ? key : /^(?:op|route|skill|page|script|member|pod|revit|doc|recent):/.exec(key)?.[0];
}

function mcpBeforeSend(
  exporter: ReceiptExporter,
  routes: ReadonlySet<string>,
  sessionId = randomUUID(),
): BeforeSendFn {
  return (event) => {
    if (!["$mcp_initialize", "$mcp_tool_call", "$exception"].includes(event.event)) return null;
    const p = event.properties;
    const carried = p[JOIN_PROPERTY];
    const parameters = p.$mcp_parameters;
    delete p[JOIN_PROPERTY];
    delete p.$mcp_parameters;
    delete p.$mcp_response;
    delete p.$mcp_intent;
    delete p.$mcp_error_message;
    delete p.$exception_stack_trace_raw;
    const stamp = exporter.stamps.host;
    const joined = receiptJoinSchema.safeParse(carried);
    if (!stamp || !joined.success) return null;
    const name = token(p.$mcp_client_name)?.toLowerCase();
    const tool = Object.values(peaProductTools).find((t) => t.id === p.$mcp_tool_name);
    if (event.event !== "$mcp_initialize" && !tool) return null;
    const keys = Array.isArray(p.$mcp_input_keys)
      ? p.$mcp_input_keys.filter((v): v is string => token(v) !== undefined)
      : [];
    const declared = tool
      ? getToolInputProperties(Object.fromEntries(keys.map((key) => [key, null])), tool.inputSchema)
          .$mcp_input_keys
      : undefined;
    const metadata = safeMcpMetadataSchema.safeParse({
      source: "server",
      sessionId,
      toolName: tool?.id,
      capabilityKey:
        event.event === "$mcp_tool_call" &&
        (tool?.id === "run" || tool?.id === "pe_do" || tool?.id === "pe_read")
          ? mcpCapabilityKey(parameters, routes)
          : undefined,
      durationMs: typeof p.$mcp_duration_ms === "number" ? p.$mcp_duration_ms : undefined,
      isError: typeof p.$mcp_is_error === "boolean" ? p.$mcp_is_error : undefined,
      inputKeys: Array.isArray(declared)
        ? declared.filter((v) => token(v) !== undefined && v !== "redacted").slice(0, 64)
        : undefined,
      clientName: name ? (clientNames.has(name) ? name : "other") : undefined,
      clientVersion:
        typeof p.$mcp_client_version === "string" &&
        /^\d+\.\d+(?:\.\d+)?(?:[-+][a-zA-Z0-9.-]+)?$/.test(p.$mcp_client_version)
          ? p.$mcp_client_version
          : undefined,
      protocolVersion: p.$mcp_protocol_version === "2025-11-25" ? "2025-11-25" : undefined,
      serverName: "pea",
      serverVersion: "0.0.0",
      serverBuild: stamp.build,
      ...(event.event === "$exception" ? { faultCode: "mcp.failed" } : {}),
    });
    if (!metadata.success) return null;
    exporter.track(
      exporter.record(
        {
          kind: "mcp",
          event: event.event as "$mcp_tool_call" | "$mcp_initialize" | "$exception",
          metadata: metadata.data,
        },
        joined.data,
        stamp,
        { id: randomUUID(), at: new Date(event.timestamp).toISOString() },
      ),
    );
    return null;
  };
}

export function instrumentHostMcp(
  server: unknown,
  exporter: ReceiptExporter,
  routes: ReadonlySet<string>,
) {
  const joins = new Map<string | number, ReceiptJoin>();
  const joinOf = (request: { readonly id?: string | number }) =>
    request.id === undefined ? undefined : joins.get(request.id);
  const sink = exporter.client ?? ({ capture() {} } as unknown as PostHog);
  if (exporter.stamps.host)
    instrument(server, sink, {
      context: false,
      enableConversationId: false,
      captureModel: false,
      reportMissing: false,
      serverBuild: exporter.stamps.host.build,
      identify: async () => ({ distinctId: exporter.stamps.host!.installId }),
      enableExceptionAutocapture: true,
      shouldRecordInputKey: (_key, { declared }) => declared,
      eventProperties: (request) => {
        const join = joinOf(request);
        return join ? { pe_request_id: join.requestId, [JOIN_PROPERTY]: join } : null;
      },
      beforeSend: mcpBeforeSend(exporter, routes),
    });
  return {
    async run<T>(
      rpcId: string | number | undefined,
      caller: Caller,
      work: () => Promise<T>,
    ): Promise<T> {
      if (rpcId === undefined) return work();
      joins.set(rpcId, {
        requestId: randomUUID(),
        ...exporter.callerReceiptJoin(caller),
      });
      try {
        return await work();
      } finally {
        joins.delete(rpcId);
      }
    },
  };
}
