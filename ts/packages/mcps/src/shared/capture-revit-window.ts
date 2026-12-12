import {
  captureReceiptSchema,
  revitWindowCapturePath,
  revitWindowObservationSchema,
  type RevitWindowCaptureRequest,
} from "@pe/host-contracts/agent";
import { contextFetch, invocationContext } from "@pe/runtime/context";
import { z } from "zod";
import { deliverCapturePng } from "./capture-png.ts";
import { resolveHostBaseUrl } from "@pe/product-catalog/node/host-config";
import type { ReadImageResult } from "./read-image.ts";

const answerSchema = z.object({
  capture: captureReceiptSchema.extend({ window: revitWindowObservationSchema }),
});
const failureSchema = z.object({ problem: z.string(), message: z.string() });

export async function captureRevitWindow(
  input: RevitWindowCaptureRequest,
): Promise<ReadImageResult> {
  try {
    const hostBaseUrl = (invocationContext()?.hostBaseUrl ?? resolveHostBaseUrl()).replace(
      /\/$/,
      "",
    );
    const response = await contextFetch(`${hostBaseUrl}${revitWindowCapturePath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      const failure = failureSchema.safeParse(await response.json().catch(() => null)).data;
      throw Error(
        failure ? `${failure.problem}: ${failure.message}` : `host returned ${response.status}`,
      );
    }
    const { capture } = answerSchema.parse(await response.json());
    const { window } = capture;
    const text = `Revit UI, ${window.evidenceKind} window pixels, ${window.width}x${window.height}px. Kept capture ${capture.id}: ${hostBaseUrl}${capture.url}\nWindow observation: ${JSON.stringify(window)}`;
    return deliverCapturePng(
      hostBaseUrl,
      capture,
      text,
      "Untouched PNG exceeds the 5MB delivery limit",
    );
  } catch (error) {
    return {
      text: `Revit window capture failed: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  }
}
