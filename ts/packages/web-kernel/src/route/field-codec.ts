import type { z } from "zod";
import { codecOf } from "@pe/agent-contracts";
import { INVALID, type Codec } from "@pe/agent-contracts/page-keys";

export type FieldCodec = Codec<unknown>;
type Field = { schema: z.ZodType; initial: unknown; codec?: FieldCodec };

/** A field's one link codec: its declared one, else its type's (`codecOf`). */
export const fieldCodec = (field: Pick<Field, "schema" | "codec">) =>
  field.codec ?? codecOf(field.schema);

/** A value in its field's link spelling. */
export function encodeField(field: Pick<Field, "schema" | "codec">, value: unknown): string {
  return fieldCodec(field).encode(field.schema.parse(value));
}

/** A field's link text read by its codec; text it does not read is the field's default. */
export function decodeField(field: Field, text: string): unknown {
  const value = fieldCodec(field).decode(text);
  const decoded = value === INVALID ? null : field.schema.safeParse(value);
  return decoded?.success ? decoded.data : field.initial;
}

/** A stored value (a recorded page's) read by its field's schema; else the field's default. */
export function valueField(field: Field, value: unknown): unknown {
  const decoded = field.schema.safeParse(value);
  return decoded.success ? decoded.data : field.initial;
}
