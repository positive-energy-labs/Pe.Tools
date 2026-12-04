import { createHash } from "node:crypto";
import { contextFetch } from "@pe/runtime/context";
import { defaultReadImageMaxBytes, type ReadImageResult } from "./read-image.ts";

/** Fetch only a content-addressed PNG from the bound host, and check its bytes before delivery. */
export async function deliverCapturePng(
  hostBaseUrl: string,
  capture: { url: string; byteSize: number },
  text: string,
  overLimit: string,
): Promise<ReadImageResult> {
  try {
    const sha = /^\/captures\/([0-9a-f]{64})\.png$/.exec(capture.url)?.[1];
    if (!sha) throw new Error("The host returned an invalid capture URL");
    if (capture.byteSize > defaultReadImageMaxBytes) throw new Error(overLimit);
    const response = await contextFetch(`${hostBaseUrl.replace(/\/$/, "")}${capture.url}`, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "image/png")
      throw new Error(`Capture PNG was not available (${response.status})`);
    if (!response.body) throw new Error("Capture PNG had no body");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteSize = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        byteSize += chunk.value.byteLength;
        if (byteSize > defaultReadImageMaxBytes) throw new Error(overLimit);
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel().catch((error) => {
        console.error("capture-png: asynchronous operation failed", error);
      });
    }
    const bytes = Buffer.concat(chunks);
    if (createHash("sha256").update(bytes).digest("hex") !== sha)
      throw new Error("Capture PNG did not match its content hash");
    return { text, mediaType: "image/png", byteSize, data: bytes.toString("base64") };
  } catch (error) {
    return {
      text: `${text}\nImage not delivered: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  }
}
