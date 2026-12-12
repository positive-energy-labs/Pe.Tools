import { blobRefSchema, type BlobRef } from "@pe/host-contracts/agent";
import { rest, rested } from "@pe/host-contracts/node/kinds";
import { Refused } from "@pe/host-core";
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

export async function get(
  ref: BlobRef,
  config: Pick<DesktopHostConfigValue, "stateTree"> = resolveDesktopHostConfig(),
): Promise<Buffer> {
  blobRefSchema.parse(ref);
  const found = rested(config.stateTree(), ref.digest);
  if (found.kind !== "ok")
    throw new Refused({
      problem: `blob.${found.kind}`,
      status: 409,
      message: `Stored bytes are ${found.kind} for ${ref.fileName} (${ref.digest})`,
    });
  const bytes = found.bytes;
  if (bytes.length !== ref.size)
    throw new Refused({
      problem: "blob.corrupt",
      status: 409,
      message: `Stored bytes failed integrity for ${ref.fileName} (${ref.digest})`,
    });
  return bytes;
}
