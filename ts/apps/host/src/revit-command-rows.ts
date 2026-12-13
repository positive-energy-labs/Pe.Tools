import {
  capabilityPrincipals,
  defaultCapabilityIcon,
  doCapabilityKindOf,
  type Capability,
} from "@pe/host-contracts/agent";

import type { HostOps } from "@pe/host-contracts/generated";
import { createHash } from "node:crypto";

const revitCommandKey = (commandId: string) => `revit:${commandId}` as const;

const MAX_PNG_BYTES = 8_192;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

export function projectRevitCommandRows(
  data: HostOps["revit.read.commands.list"]["response"],
  session: string,
) {
  const rows = new Map<string, Capability>();
  const icons = new Map<string, Buffer>();
  for (const row of data.rows) {
    const key = revitCommandKey(row.id);
    if (rows.has(key) || doCapabilityKindOf(key) !== "revit") continue;
    const png = decodeIcon(row.iconPngBase64);
    let icon = defaultCapabilityIcon("revit");
    if (png) {
      const hash = createHash("sha256")
        .update(JSON.stringify([session, row.id]))
        .update(png)
        .digest("hex");
      icons.set(hash, png);
      icon = { image: `/pe/revit-command-icons/${hash}.png` };
    }
    rows.set(key, {
      key,
      kind: "revit",
      title: row.title,
      description: row.path || "Post this command in Revit.",
      finds: [row.path, row.shortcut].filter((value): value is string => !!value),
      availability: row.canPost
        ? { state: "available" }
        : {
            state: "unavailable",
            reason: "This command is unavailable in the active Revit window.",
          },
      icon,
      needs: "document",
      effect: "command",
      mutates: true,
      principal: capabilityPrincipals(true),
      input: { type: "object", additionalProperties: false },
      source: "revit.read.commands.list",
      rank: 0,
    });
  }
  return {
    rows: [...rows.values()],
    bridgeSessionId: session,
    icons,
    status: {
      state: "ready" as const,
      ...(data.page.isTruncated
        ? {
            reason: `Showing ${rows.size} of ${data.page.totalCount} ribbon commands.`,
          }
        : {}),
    },
  };
}

function decodeIcon(base64: string | null | undefined): Buffer | null {
  if (!base64 || base64.length > Math.ceil(MAX_PNG_BYTES / 3) * 4) return null;
  const png = Buffer.from(base64, "base64");
  if (png.length < 33 || png.length > MAX_PNG_BYTES || !png.subarray(0, 16).equals(PNG_HEADER))
    return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width > 0 && width <= 32 && height > 0 && height <= 32 ? png : null;
}
