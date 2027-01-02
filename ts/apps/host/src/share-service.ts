import {
  shareCodeRequestSchema,
  shareRevokeRequestSchema,
  shareToggleSchema,
  type shareStatusSchema,
} from "@pe/host-contracts/share";
import type { z } from "zod";
import type { TailnetShare } from "./tailnet-share.ts";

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

interface T3ShareStatus {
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

let bound: { readonly tailnet: TailnetShare; readonly t3: T3Sharing | undefined } | undefined;
export function bindSharing(tailnet: TailnetShare, t3: T3Sharing | undefined) {
  const mine = { tailnet, t3 };
  bound = mine;
  return () => {
    if (bound === mine) bound = undefined;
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

export async function shareStatus(): Promise<ShareStatus | ShareRefusal> {
  if (!bound) return refusal(503, "Pe.Tools is still starting. Try again in a few seconds.");
  const { tailnet, t3 } = bound;
  try {
    return {
      ...tailnet.status(),
      codes: t3 !== undefined && tailnet.status().codes,
      clients: t3 ? [...(await t3.status()).clients] : [],
    };
  } catch (error) {
    return unavailable(error);
  }
}

export async function setShareEnabled(body: unknown): Promise<ShareStatus | ShareRefusal> {
  const parsed = shareToggleSchema.safeParse(body);
  if (!parsed.success) return refusal(400, "Send { enabled: true | false }.");
  await bound?.tailnet.setEnabled(parsed.data.enabled);
  return shareStatus();
}

export async function createShareCode(body: unknown) {
  const parsed = shareCodeRequestSchema.safeParse(body);
  if (!parsed.success) return refusal(400, "Choose full-access or read-only access.");
  const sharing = bound?.t3;
  if (!sharing) return refusal(503, "Pe is running outside T3: no sign-in codes.");
  if (!bound?.tailnet.status().codes)
    return refusal(
      409,
      "Another program uses this computer's Tailscale home address, so nobody can sign in with a code.",
    );
  try {
    return {
      ...(await sharing.createCode(parsed.data)),
      mcpUrl: bound?.tailnet.status().mcpUrl ?? null,
    };
  } catch (error) {
    return unavailable(error);
  }
}

export async function revokeShareClient(body: unknown) {
  const parsed = shareRevokeRequestSchema.safeParse(body);
  if (!parsed.success) return refusal(400, "Send the id of the agent to revoke.");
  const sharing = bound?.t3;
  if (!sharing) return refusal(503, "Pe is running outside T3: nothing to revoke.");
  try {
    return { revoked: await sharing.revoke(parsed.data.id) };
  } catch (error) {
    return unavailable(error);
  }
}
