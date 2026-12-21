import { z } from "zod";
import { documentKeySchema } from "./document-key.ts";

export const THREAD_TABS_MAX = 12;
const PLACE_FIELDS_MAX = 8192;

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
export const jsonValue: z.ZodType<JsonValue> = z.json();

export const placeFieldsSchema = z
  .record(z.string().min(1).max(128), jsonValue)
  .refine(
    (fields) => JSON.stringify(fields).length <= PLACE_FIELDS_MAX,
    `a Place's fields hold at most ${PLACE_FIELDS_MAX} characters`,
  );
export type PlaceFields = z.infer<typeof placeFieldsSchema>;

export const placeSchema = z.strictObject({
  id: z.uuid(),
  route: z.string().min(1).max(256),
  document: documentKeySchema.nullable(),
  work: z.string().min(1).max(1024).nullable(),
  fields: placeFieldsSchema,
  at: z.iso.datetime(),
});
export type Place = z.infer<typeof placeSchema>;

export const placesFileSchema = z.strictObject({
  places: z.array(placeSchema).max(THREAD_TABS_MAX),
});
export const placeOpenTicketSchema = z.strictObject({
  hostStart: z.uuid(),
  ticket: z.int().positive(),
});
export type PlaceOpenTicket = z.infer<typeof placeOpenTicketSchema>;
export const placesReadingSchema = placesFileSchema.extend(placeOpenTicketSchema.shape);
