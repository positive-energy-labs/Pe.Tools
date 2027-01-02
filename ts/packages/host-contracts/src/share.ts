import { z } from "zod";

const shareAccessSchema = z.enum(["full-access", "read-only"]);

const shareClientSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  access: shareAccessSchema,
  subject: z.enum(["mcp-client", "pairing"]),
  issuedAt: z.string(),
  expiresAt: z.string(),
  lastConnectedAt: z.string().nullable(),
  peerLink: z.boolean(),
});

const shareDeviceSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  lastConnectedAt: z.string(),
});

export const shareStatusSchema = z.strictObject({
  enabled: z.boolean(),
  live: z.boolean(),
  problem: z.string().nullable(),
  mcpUrl: z.string().nullable(),
  account: z.string().nullable(),
  devices: z.array(shareDeviceSchema),
  codes: z.boolean(),
  clients: z.array(shareClientSchema),
});

export const shareToggleSchema = z.strictObject({ enabled: z.boolean() });

export const shareCodeRequestSchema = z.strictObject({
  label: z.string().trim().min(1).max(80).optional(),
  access: shareAccessSchema,
});

export const shareCodeSchema = z.strictObject({
  code: z.string(),
  expiresAt: z.string(),
  mcpUrl: z.string().nullable(),
});

export const shareRevokeRequestSchema = z.strictObject({ id: z.string().min(1).max(256) });

export const shareRevokeSchema = z.strictObject({ revoked: z.boolean() });

export const shareConnectLines = (mcpUrl: string) => [
  {
    agent: "Claude Code",
    line: `claude mcp add --transport http --scope user revit ${mcpUrl}`,
  },
  { agent: "Codex", line: `codex mcp add revit --url ${mcpUrl}` },
  { agent: "T3 or any agent", line: `Add an MCP server named revit at ${mcpUrl}` },
];
