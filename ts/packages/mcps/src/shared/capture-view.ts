import { createTool, type PeaToolHost } from "./tool.ts";
import { readImage, type ReadImageResult } from "./read-image.ts";
import { deliverCapturePng } from "./capture-png.ts";
import { captureRevitWindow } from "./capture-revit-window.ts";
import z from "zod";
import {
  documentKeySchema,
  revitWindowCaptureRequestSchema,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import type { HostRpcCaller } from "@pe/product-catalog/node/host-rpc-caller";
import { callHostDo, doTarget } from "./scripting.ts";
import type { NativeReadOutput } from "@pe/host-contracts/agent/native-output-read";

const captureViewInputSchema = z.object({
  documentKey: documentKeySchema.describe("The open document key from pe_find."),
  session: z
    .string()
    .min(1)
    .optional()
    .describe("Exact Revit session from pe_find when the key is ambiguous."),
  target: z
    .object({
      id: z
        .number()
        .int()
        .optional()
        .describe("Element id of a view, sheet, viewport (derefs to its view), or schedule."),
      uniqueId: z.string().optional().describe("Unique id, when a prior operation returned one."),
      name: z
        .string()
        .optional()
        .describe(
          "View name, sheet name, sheet number ('A101'), or schedule name. Exact match first, then unique substring.",
        ),
      onSheet: z
        .string()
        .optional()
        .describe(
          "Sheet number or name: disambiguates a name placed on multiple sheets, and picks which placement of a schedule to capture.",
        ),
    })
    .optional()
    .describe(
      "What to capture. Omit to capture the active view the user is looking at. Schedules capture only as placed on a sheet; unplaced schedules error — read those as data instead.",
    ),
  focus: z
    .object({
      elementIds: z
        .array(z.number().int())
        .optional()
        .describe("Crop to the bbox union of these elements."),
      selection: z.boolean().optional().describe("Crop to the user's current selection."),
      scopeBox: z.string().optional().describe("Crop to this scope box (name or element id)."),
    })
    .optional()
    .describe(
      "Optional crop — exactly one of elementIds, selection, or scopeBox. Sets a temporary crop box on the view, commits it, and then commits its undo; the answer's restore says whether the undo held and what the view was left with if it did not. Needs an editable document; not supported on sheets.",
    ),
  marginPercent: z
    .number()
    .min(0)
    .max(100)
    .default(8)
    .describe("Breathing room around the focus/schedule crop, as % of its larger dimension."),
  pixelSize: z
    .number()
    .int()
    .min(100)
    .max(8000)
    .default(1500)
    .describe(
      "Asked long side of the image (of the crop, when focused or cropped), in pixels. 1500 is plenty for orientation; go higher only to read fine annotation. Revit exports a cropped view's whole extent, capped at 8000 px, so a crop that is a small part of an unfocused view can come back smaller; the answer reports the delivered size and warns when it is a thumbnail.",
    ),
});

const captureInputSchema = captureViewInputSchema
  .extend({
    documentKey: captureViewInputSchema.shape.documentKey.optional(),
    revitWindow: revitWindowCaptureRequestSchema
      .optional()
      .describe("Capture the actual Revit UI of this SDK session."),
  })
  .refine(
    (input) =>
      input.revitWindow
        ? input.documentKey === undefined &&
          input.session === undefined &&
          input.target === undefined &&
          input.focus === undefined
        : input.documentKey !== undefined,
    { message: "Use revitWindow for UI pixels, or documentKey and view options for a model view." },
  );

type RevitViewImageData = NativeReadOutput<"revit.context.view-image">;

/**
 * One-hop "let me see Revit": export a view through the host, which keeps it as a capture. The
 * tool delivers the kept PNG as MCP image content beside its URL and receipt id. Every surface
 * links the same `/captures/<sha>.png`; only that returned capture is fetched from the bound host.
 */
export function createCaptureViewTool(
  createHostRpcCaller: (
    host: PeaToolHost,
    documentKey: DocumentKey,
    session?: string,
  ) => Promise<HostRpcCaller>,
) {
  return createTool({
    id: "capture_view",
    description:
      "With revitWindow, see actual Revit UI as untouched window pixels. Give the exact SDK session ID and optionally a previous window observation. With documentKey, see a native model view export: templates, VG overrides, and temporary hide/isolate apply. Captures the active view (default), a view/sheet/viewport by id or name, or a schedule placed on a sheet, optionally cropped to elements / the selection / a scope box. Element focus temporarily uses the latest requested creation phase and a phase filter showing New and Existing, then restores the view. Reports requested elements excluded by phase/filter, hiding or bounds; refuses when all are excluded. Never creates views. The answer includes the kept PNG as an image, its URL (open it, or put it in a page as <img src>), and its receipt id. Model exports over 5MB require a smaller pixelSize.",
    inputSchema: captureInputSchema,
    execute: async (input, { host }): Promise<ReadImageResult> => {
      if (input.revitWindow) return captureRevitWindow(host, input.revitWindow);
      if (!input.documentKey)
        return { text: "A model view capture needs documentKey.", isError: true };
      const caller = await createHostRpcCaller(host, input.documentKey, input.session);
      const viewRequest = {
        target: input.target,
        focus: input.focus,
        marginPercent: input.marginPercent,
        pixelSize: input.pixelSize,
      };
      // A focus commits a temporary crop (SessionWrite -> Host Do); no focus is a plain read (/call).
      let data: RevitViewImageData;
      let headerCapture: { id: string; url: string } | undefined;
      if (input.focus) {
        try {
          data = (await callHostDo(host.baseUrl, {
            key: "op:revit.context.view-image.focus",
            input: viewRequest,
            target: doTarget({ documentKey: input.documentKey, bridgeSessionId: input.session }),
          })) as RevitViewImageData;
        } catch (error) {
          return {
            text: `capture_view failed: ${error instanceof Error ? error.message : String(error)}`,
            isError: true,
          };
        }
      } else {
        const result = await caller.callOperation("revit.context.view-image", viewRequest);
        if (!result.ok) return { text: `capture_view failed: ${result.message}`, isError: true };
        data = result.response as RevitViewImageData;
        headerCapture = result.capture;
      }
      const exclusions = (data.notDrawn ?? [])
        .map((item) => `${item.elementId}: ${item.reasons.join(", ")}`)
        .join("; ");
      const restoreWarning =
        data.restore && !data.restore.held
          ? ` View restore failed: ${data.restore.left.join(", ")}.`
          : "";
      if (data.refused)
        return { text: `capture_view refused: ${exclusions}.${restoreWarning}`, isError: true };
      // The read names its capture in headers; the focused command carries it on its result.
      const capture = headerCapture ?? data?.capture;
      if (!capture)
        return { text: "capture_view: the host answered without keeping a capture", isError: true };
      const extras = [
        exclusions ? `not drawn: ${exclusions}` : null,
        `lens ${data.lens.basis} (view ${data.lens.viewId})`,
        ...data.hidden.map(
          (item) =>
            `hidden ${item.what}: ${item.count} host-document instances (${item.why}; category switch only)`,
        ),
        data.sheetNumber ? `on sheet ${data.sheetNumber}` : null,
        data.viewScale ? `1:${data.viewScale}` : null,
        data.modelRect
          ? `model rect (${data.modelRect.minX.toFixed(1)},${data.modelRect.minY.toFixed(1)})→(${data.modelRect.maxX.toFixed(1)},${data.modelRect.maxY.toFixed(1)}) ft`
          : null,
      ].filter(Boolean);
      const text = `Native model view export, ${data.view?.label ?? "view"}: ${host.publicBaseUrl}${capture.url} (capture ${capture.id}, ${data.byteSize} bytes, ${data.width}x${data.height}px delivered${extras.length ? `; ${extras.join("; ")}` : ""})${
        data.warning
          ? `
Warning: ${data.warning}`
          : ""
      }${
        data.restore
          ? data.restore.held
            ? "\nThe temporary view state was undone; the view is as it was."
            : `\nWarning: temporary view state could not be undone. The view was left with: ${data.restore.left.join(", ")}. Tell the user and restore those settings.`
          : ""
      }`;
      return deliverCapturePng(
        caller.hostBaseUrl,
        { url: capture.url, byteSize: data.byteSize },
        text,
        "Image exceeds the 5MB limit; capture again with a smaller pixelSize",
      );
    },
    toModelOutput: readImage.toModelOutput,
  });
}
