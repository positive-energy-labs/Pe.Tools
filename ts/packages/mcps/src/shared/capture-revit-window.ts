import {
  captureReceiptSchema,
  revitWindowCapturePath,
  revitWindowObservationSchema,
  type RevitWindowCaptureRequest,
} from "@pe/host-contracts/agent";
import { contextFetch } from "@pe/runtime/context";
import { z } from "zod";
import { deliverCapturePng } from "./capture-png.ts";
import type { ReadImageResult } from "./read-image.ts";
import type { PeaToolHost } from "./tool.ts";

const answerSchema = z.object({
  capture: captureReceiptSchema.extend({ window: revitWindowObservationSchema }),
});
const failureSchema = z.object({ problem: z.string(), message: z.string() });

export async function captureRevitWindow(
  host: PeaToolHost,
  input: RevitWindowCaptureRequest,
): Promise<ReadImageResult> {
  try {
    const response = await contextFetch(`${host.baseUrl}${revitWindowCapturePath}`, {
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
    const text = `Revit UI, ${window.evidenceKind} window pixels, ${window.width}x${window.height}px. Kept capture ${capture.id}: ${host.publicBaseUrl}${capture.url}\nWindow observation: ${JSON.stringify(window)}`;
    return deliverCapturePng(
      host.baseUrl,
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
