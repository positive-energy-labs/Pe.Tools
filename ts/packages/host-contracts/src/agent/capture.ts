import { documentKeySchema } from "./document-key.ts";
import { sdkSessionReferenceSchema } from "./sdk-session.ts";
import { z } from "zod";
import type { OpResponseOf } from "../operation-types.ts";
import { nativeResponseDefinitionSchema } from "../native-schemas.ts";

export const VIEW_IMAGE_KEY = "revit.context.view-image";
export const FOCUSED_VIEW_IMAGE_KEY = "revit.context.view-image.focus";
export type ViewImageKey = typeof VIEW_IMAGE_KEY | typeof FOCUSED_VIEW_IMAGE_KEY;

const shaSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const captureUrl = (sha: string) => `/captures/${sha}.png`;

export const revitWindowCapturePath = "/captures/revit-window";

export const revitWindowFrameSchema = z.object({
  evidenceKind: z.literal("untouched"),
  observationId: z.string().min(1),
  capturedAt: z.iso.datetime({ offset: true }),
  hwnd: z.int().positive(),
  pid: z.int().positive(),
  dpi: z.int().positive(),
  width: z.int().positive(),
  height: z.int().positive(),
});

export const revitWindowObservationSchema = revitWindowFrameSchema.extend({
  sdkSession: sdkSessionReferenceSchema,
});

export const revitWindowCaptureRequestSchema = z.strictObject({
  session: z.string().trim().min(1).describe("Exact SDK session ID."),
  previous: revitWindowObservationSchema
    .optional()
    .describe("The earlier window observation. Omit to capture the session's main window."),
});
export type RevitWindowCaptureRequest = z.infer<typeof revitWindowCaptureRequestSchema>;

export const captureReceiptSchema = z.object({
  id: z.string().min(1),
  sha: shaSchema,
  at: z.iso.datetime(),
  origin: z.string().regex(/^(?:agent|human|(?:web|page):.+)$/),
  document: z.object({ key: documentKeySchema.optional(), title: z.string().optional() }),
  view: z.object({ id: z.number().optional(), name: z.string().optional() }),
  focus: z
    .object({
      elementIds: z.array(z.number()).nullish(),
      selection: z.boolean().optional(),
      scopeBox: z.string().nullish(),
    })
    .nullable(),
  registration: z.looseObject({ imageSha256: shaSchema }).nullable(),
  marks: z
    .array(
      nativeResponseDefinitionSchema<
        NonNullable<OpResponseOf<typeof VIEW_IMAGE_KEY>["marks"]>[number]
      >(VIEW_IMAGE_KEY, "RevitViewImageMark"),
    )
    .default([]),
  window: revitWindowObservationSchema.optional(),
  byteSize: z.number().int().nonnegative(),
  url: z.string(),
});
export type CaptureReceipt = z.infer<typeof captureReceiptSchema>;

export const captureListSchema = z.object({ captures: z.array(captureReceiptSchema) });
