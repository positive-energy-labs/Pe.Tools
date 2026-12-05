import { createTool } from "./tool.ts";
import { readImage, type ReadImageFailure, type ReadImageSuccess } from "./read-image.ts";
import { deliverCapturePng } from "./capture-png.ts";
import { captureRevitWindow } from "./capture-revit-window.ts";
import type { OpRequestOf } from "@pe/host-contracts/operation-types";
import z from "zod";
import {
  documentKeySchema,
  revitWindowCaptureRequestSchema,
  type DocumentKey,
} from "@pe/agent-contracts";
import type { HostRpcCaller } from "./host-rpc-caller.ts";
import type { NativeReadOutput } from "@pe/agent-contracts/native-output-read";

const captureViewInputSchema = z.object({
  documentKey: documentKeySchema.describe("The open document key from pe_find."),
  session: z
    .string()
    .min(1)
    .optional()
    .describe(
      "For a model capture, copy session from the same nested pe_find document row as documentKey. The window capture uses its SDK session ID in revitWindow.session.",
    ),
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
      "Optional crop — exactly one of elementIds, selection, or scopeBox. Cut from the view's own export: nothing on the view changes, and the view’s filters and hiding still apply (known exclusions are named as not drawn). On a sheet, elementIds or selection pick the placed view that draws them. Refused on schedules and perspective views.",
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
type Image = Pick<ReadImageSuccess, "mediaType" | "byteSize" | "data">;
/** One capture_view answer: the asked image first, then (for a sheet placement) its sheet. */
export type CaptureViewResult = (ReadImageSuccess & { also?: Image[] }) | ReadImageFailure;

const describe = (data: RevitViewImageData, url: string, receipt: string) => {
  const exclusions = (data.notDrawn ?? [])
    .map((item) => `${item.elementId}: ${item.reasons.join(", ")}`)
    .join("; ");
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
  return `Native model view export, ${data.view?.label ?? "view"}: ${url} (capture ${receipt}, ${data.byteSize} bytes, ${data.width}x${data.height}px delivered${extras.length ? `; ${extras.join("; ")}` : ""})${
    data.warning ? `\nWarning: ${data.warning}` : ""
  }`;
};

/**
 * One-hop "let me see Revit": a read-only export through the host, which keeps it as a capture. The
 * tool delivers the kept PNG as MCP image content beside its URL and receipt id. Every surface
 * links the same `/captures/<sha>.png`; only that returned capture is fetched from the bound host.
 * A sheet placement answers in two parts (S2): the placed view for detail, then its sheet for placement.
 */
export function createCaptureViewTool(
  createHostRpcCaller: (documentKey: DocumentKey, session?: string) => Promise<HostRpcCaller>,
) {
  return createTool({
    id: "capture_view",
    description:
      "With revitWindow, see actual Revit UI as untouched window pixels. Give the exact SDK session ID and optionally a previous window observation. With documentKey, see a named Revit view exactly as it is set (template, VG overrides, phase, phase filter, temporary hide/isolate apply). Read-only: changes nothing on the view or model. Captures the active view (default), a view/sheet/viewport by id or name, or a schedule placed on a sheet, optionally cut to elements / the selection / a scope box. Reports known exclusions for requested elements, including phase and its filter, category or element hiding, and bounds; refuses when all are known to be excluded. A sheet placement (a viewport, a view with onSheet, or a focus on a sheet) answers with two images: the placed view for detail and its sheet for placement. An arbitrary 3D pose Revit has not framed is not this tool: use revit.detail.space-scene, which does not certify what any Revit view shows. Never creates views. The answer includes the kept PNG as an image, its URL (open it, or put it in a page as <img src>), and its receipt id. Images over 5MB require a smaller pixelSize. Use after placements/mutations so the user can check the result, or to show the user what you are looking at.",
    inputSchema: captureInputSchema,
    execute: async (input): Promise<CaptureViewResult> => {
      if (input.revitWindow) return captureRevitWindow(input.revitWindow);
      if (!input.documentKey)
        return { text: "A model view capture needs documentKey.", isError: true };
      const caller = await createHostRpcCaller(input.documentKey, input.session);
      const base = caller.hostBaseUrl.replace(/\/$/, "");
      const take = async (
        request: Pick<OpRequestOf<"revit.context.view-image">, "target" | "focus">,
      ): Promise<
        | { error: string }
        | { data: RevitViewImageData; capture: { id: string; url: string }; text: string }
      > => {
        const result = await caller.callOperation("revit.context.view-image", {
          ...request,
          marginPercent: input.marginPercent,
          pixelSize: input.pixelSize,
        });
        if (!result.ok) return { error: `capture_view failed: ${result.message}` } as const;
        const data = result.response as RevitViewImageData;
        if (data.refused)
          return {
            error: `capture_view refused: ${(data.notDrawn ?? []).map((item) => `${item.elementId}: ${item.reasons.join(", ")}`).join("; ")}.${data.warning ? ` ${data.warning}` : ""}`,
          } as const;
        // The read names its capture in headers or on its result.
        const capture = result.capture ?? data?.capture;
        if (!capture)
          return { error: "capture_view: the host answered without keeping a capture" } as const;
        return {
          data,
          capture,
          text: describe(data, `${base}${capture.url}`, capture.id),
        } as const;
      };
      const detail = await take({ target: input.target, focus: input.focus });
      if ("error" in detail) return { text: detail.error, isError: true };
      const sheet = detail.data.sheet
        ? await take({ target: { id: detail.data.sheet.elementId } })
        : null;
      const text = sheet
        ? "error" in sheet
          ? `${detail.text}\nPlacement: the sheet capture failed (${sheet.error})`
          : `${detail.text}\nPlacement on its sheet: ${sheet.text}`
        : detail.text;
      const overLimit = "Image exceeds the 5MB limit; capture again with a smaller pixelSize";
      const image = await deliverCapturePng(
        base,
        { url: detail.capture.url, byteSize: detail.data.byteSize },
        text,
        overLimit,
      );
      if ("isError" in image || !sheet || "error" in sheet) return image;
      const placement = await deliverCapturePng(
        base,
        { url: sheet.capture.url, byteSize: sheet.data.byteSize },
        sheet.text,
        overLimit,
      );
      if ("isError" in placement)
        return { ...image, text: `${detail.text}\nPlacement: ${placement.text}` };
      return {
        ...image,
        also: [
          {
            mediaType: placement.mediaType,
            byteSize: placement.byteSize,
            data: placement.data,
          },
        ],
      };
    },
    toModelOutput: (output) => {
      const first = readImage.toModelOutput?.(output) as
        | { type: "content"; value: object[] }
        | undefined;
      const also = (output as { also?: Image[] } | null)?.also ?? [];
      return first
        ? {
            ...first,
            value: [
              ...first.value,
              ...also.map((image) => ({
                type: "media",
                data: image.data,
                mediaType: image.mediaType,
              })),
            ],
          }
        : undefined;
    },
  });
}
