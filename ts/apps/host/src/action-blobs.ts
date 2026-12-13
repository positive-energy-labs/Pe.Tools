import type { BlobRef } from "@pe/host-contracts/agent";
import { rest } from "@pe/host-contracts/node/kinds";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";

// PictureCaptures owns PNG observations. This store owns arbitrary command input/output bytes.
export async function put(
  bytes: Uint8Array,
  fileName: string,
  config: Pick<DesktopHostConfigValue, "stateTree"> = resolveDesktopHostConfig(),
): Promise<BlobRef> {
  const { sha256: digest } = rest(config.stateTree(), bytes);
  return { digest, size: bytes.byteLength, fileName };
}
