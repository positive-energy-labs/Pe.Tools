import { pageCaptureRequestSchema, pageCaptureResultSchema } from "@pe/host-contracts/pe-api";
import { contextFetch as fetch } from "@pe/runtime/context";
import { deliverCapturePng } from "./capture-png.ts";
import type { ReadImageResult } from "./read-image.ts";
import { createTool } from "./tool.ts";

export function createCapturePageTool() {
  return createTool({
    id: "capture_page",
    description:
      "Render an existing Scratch Page (page:@pages/<slug>) or Pod Page (page:@<pod>/pages/<page>) in headless Edge and save a 2x PNG capture. Pass documentKey when the Page reads a live Revit document. Returns the image inline for visual inspection plus capturePath (embed inline in chat as ![Title](<capturePath>)) and openPath (link as [Open Title](<openPath>) so clicking opens the live Page in Pe's Desk pane).",
    inputSchema: pageCaptureRequestSchema,
    execute: async (input, { host }): Promise<ReadImageResult> => {
      const response = await fetch(new URL("/pe/pages/capture", host.baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        return {
          text: `capture_page failed (${response.status}): ${body || response.statusText}`,
          isError: true,
        };
      }
      const parsed = pageCaptureResultSchema.parse(await response.json());
      const capturePath = parsed.capturePath;
      const openPath = parsed.openPath;
      const publicUrl = `${host.publicBaseUrl}/captures/${parsed.sha256}.png`;
      const text = [
        `Page capture for ${parsed.key} (${parsed.width}x${parsed.height}px, ${parsed.byteSize} bytes):`,
        `capturePath: ${capturePath}`,
        `openPath: ${openPath}`,
        `openUrl: ${parsed.openUrl}`,
        `captureUrl: ${publicUrl}`,
        `Embed in chat with: ![Title](${capturePath}) and [Open in Desk](${openPath})`,
      ].join("\n");
      return deliverCapturePng(
        host.baseUrl,
        { url: `/captures/${parsed.sha256}.png`, byteSize: parsed.byteSize },
        text,
        "Captured Page PNG exceeds the 5MB MCP image preview limit; capturePath is still saved on disk and can be embedded.",
      );
    },
  });
}
