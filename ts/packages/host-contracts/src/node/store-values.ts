/** Pure stored-value contracts and content identity; I/O stays in store.ts. */
import { createHash } from "node:crypto";

export const sha256Hex = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
