import { z } from "zod";

export const shareAccessSchema = z.enum(["full-access", "read-only"]);

export const shareClientSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  access: shareAccessSchema,
  subject: z.enum(["mcp-client", "pairing"]),
  issuedAt: z.string(),
  expiresAt: z.string(),
  lastConnectedAt: z.string().nullable(),
  peerLink: z.boolean(),
});

export const shareStatusSchema = z.strictObject({
  t3: z.boolean(),
  enabled: z.boolean(),
  active: z.boolean(),
  tailscaleUrl: z.string().nullable(),
  mcpUrl: z.string().nullable(),
  restartRequired: z.boolean(),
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
