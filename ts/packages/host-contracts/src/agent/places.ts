import { z } from "zod";
import { documentKeySchema } from "./document-key.ts";

/** The most Places this machine keeps. */
export const THREAD_TABS_MAX = 12;
/** The most characters a Place's fields hold, as JSON. */
export const PLACE_FIELDS_MAX = 8192;

/** A stored value: JSON, so a Place reads back exactly as it was saved. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
export const jsonValue: z.ZodType<JsonValue> = z.json();

/**
 * A Place's fields: each declared field under its own name, holding its value (a number is a
 * number, an enum its bare string, a structured value its object or array). A field at its
 * default is absent. Never a link: a link's spelling lives only at the link edge
 * (`openerOf`, `placeLink`), and the document and Work are their own columns.
 */
export const placeFieldsSchema = z
  .record(z.string().min(1).max(128), jsonValue)
  .refine(
    (fields) => JSON.stringify(fields).length <= PLACE_FIELDS_MAX,
    `a Place's fields hold at most ${PLACE_FIELDS_MAX} characters`,
  );
export type PlaceFields = z.infer<typeof placeFieldsSchema>;

/** One tool on one document: the host's record, and the only store of its fields. */
export const placeSchema = z.strictObject({
  id: z.uuid(),
  /** A builtin key or a registered route's key; `canonicalPlace` checks it against live registration. */
  route: z.string().min(1).max(256),
  document: documentKeySchema.nullable(),
  work: z.string().min(1).max(1024).nullable(),
  fields: placeFieldsSchema,
  at: z.iso.datetime(),
});
export type Place = z.infer<typeof placeSchema>;

/** The machine's shared list. Which Place a window shows is that window's (`?place=`). */
export const placesFileSchema = z.strictObject({
  places: z.array(placeSchema).max(THREAD_TABS_MAX),
});
export type PlacesFile = z.infer<typeof placesFileSchema>;
export const placeOpenTicketSchema = z.strictObject({
  hostStart: z.uuid(),
  ticket: z.int().positive(),
});
export type PlaceOpenTicket = z.infer<typeof placeOpenTicketSchema>;
export const placesReadingSchema = placesFileSchema.extend(placeOpenTicketSchema.shape);
