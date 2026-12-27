import {
  shareCodeRequestSchema,
  shareRevokeRequestSchema,
  shareToggleSchema,
  type shareStatusSchema,
} from "@pe/host-contracts/share";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";

interface T3SharedClient {
  readonly id: string;
  readonly label: string;
  readonly access: "full-access" | "read-only";
  readonly subject: "mcp-client" | "pairing";
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastConnectedAt: string | null;
  readonly peerLink: boolean;
}

export interface T3ShareStatus {
  readonly tailscaleServeEnabled: boolean;
  readonly tailscaleUrl: string | null;
  readonly clients: ReadonlyArray<T3SharedClient>;
}

export interface T3Sharing {
  readonly status: () => Promise<T3ShareStatus>;
  readonly createCode: (input: {
    readonly label?: string;
    readonly access: "full-access" | "read-only";
  }) => Promise<{ readonly code: string; readonly expiresAt: string }>;
  readonly revoke: (id: string) => Promise<boolean>;
}

export type ShareStatus = z.infer<typeof shareStatusSchema>;
export type ShareRefusal = { refused: true; status: number; message: string };

const markerName = "tailscale-serve.enabled";

let t3Sharing: T3Sharing | undefined;
export function bindT3Sharing(sharing: T3Sharing | undefined) {
  t3Sharing = sharing;
  return () => {
    if (t3Sharing === sharing) t3Sharing = undefined;
  };
}

export const isShareRefusal = (value: object): value is ShareRefusal => "refused" in value;

const refusal = (status: number, message: string): ShareRefusal => ({
  refused: true,
  status,
  message,
});

const unavailable = (error: unknown) =>
  refusal(
    503,
    `T3 sharing is unavailable: ${error instanceof Error ? error.message : String(error)}`,
  );

function configuredEnabled(stateDir: string): boolean {
  const env = process.env.T3CODE_TAILSCALE_SERVE?.toLowerCase();
  if (env === "true" || env === "1") return true;
  if (env === "false" || env === "0") return false;
  return existsSync(join(stateDir, markerName));
}

const mcpUrlOf = (tailscaleUrl: string | null) =>
  tailscaleUrl ? `${tailscaleUrl.replace(/\/$/, "")}/pe/mcp` : null;

export async function shareStatus(stateDir: string): Promise<ShareStatus | ShareRefusal> {
  const enabled = configuredEnabled(stateDir);
  const sharing = t3Sharing;
  if (!sharing)
    return {
      t3: false,
      enabled,
      active: false,
      tailscaleUrl: null,
      mcpUrl: null,
      restartRequired: false,
      clients: [],
    };
  try {
    const status = await sharing.status();
    const active = status.tailscaleServeEnabled;
    const tailscaleUrl = status.tailscaleUrl;
    return {
      t3: true,
      enabled,
      active,
      tailscaleUrl,
      mcpUrl: mcpUrlOf(tailscaleUrl),
      restartRequired: enabled !== active,
      clients: [...status.clients],
    };
  } catch (error) {
    return unavailable(error);
  }
}

export async function setShareEnabled(
  stateDir: string,
  body: unknown,
): Promise<ShareStatus | ShareRefusal> {
  const parsed = shareToggleSchema.safeParse(body);
  if (!parsed.success) return refusal(400, "Send { enabled: true | false }.");
  const marker = join(stateDir, markerName);
  if (parsed.data.enabled) {
    await mkdir(stateDir, { recursive: true });
    await writeFile(marker, "");
  } else await rm(marker, { force: true });
  return shareStatus(stateDir);
}

export async function createShareCode(body: unknown) {
  const parsed = shareCodeRequestSchema.safeParse(body);
  if (!parsed.success) return refusal(400, "Choose full-access or read-only access.");
  const sharing = t3Sharing;
  if (!sharing) return refusal(503, "Pe is running outside T3: no sign-in codes.");
  try {
    const created = await sharing.createCode(parsed.data);
    const status = await sharing.status();
    return { ...created, mcpUrl: mcpUrlOf(status.tailscaleUrl) };
  } catch (error) {
    return unavailable(error);
  }
}

export async function revokeShareClient(body: unknown) {
  const parsed = shareRevokeRequestSchema.safeParse(body);
  if (!parsed.success) return refusal(400, "Send the id of the agent to revoke.");
  const sharing = t3Sharing;
  if (!sharing) return refusal(503, "Pe is running outside T3: nothing to revoke.");
  try {
    return { revoked: await sharing.revoke(parsed.data.id) };
  } catch (error) {
    return unavailable(error);
  }
}
