import { storedFiles } from "@pe/host-contracts/node/kinds";
import { blobRefSchema } from "@pe/host-contracts/agent";
import { z } from "zod";

import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";

type BlobRef = z.infer<typeof blobRefSchema>;

// PictureCaptures owns PNG observations. This store owns arbitrary command input/output bytes.
export async function put(
  bytes: Uint8Array,
  fileName: string,
  config: Pick<DesktopHostConfigValue, "stateTree"> = resolveDesktopHostConfig(),
): Promise<BlobRef> {
  const { sha256: digest } = storedFiles.rest(config.stateTree(), bytes);
  return { digest, size: bytes.byteLength, fileName };
}
