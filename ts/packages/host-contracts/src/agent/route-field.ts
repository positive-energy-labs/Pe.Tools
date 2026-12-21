import { z } from "zod";
import { INVALID, type Codec } from "./page-keys.ts";
import type { JsonValue } from "./places.ts";

interface Access {
  share?: false;
  agent?: "read" | "set";
  document?: true;
  subject?: true;
  onSubject?: (value: unknown) => JsonValue;
}

export interface RouteField<S extends z.ZodType = z.ZodType> extends Access {
  schema: S;
  codec: Codec<z.output<S>>;
}

const WRAPPERS = new Set(["default", "optional", "nullable", "readonly", "catch", "prefault"]);
const bare = (schema: z.ZodType): z.ZodType =>
  WRAPPERS.has(schema.def.type)
    ? bare((schema.def as unknown as { innerType: z.ZodType }).innerType)
    : schema;

export const textCodec: Codec<string> = { encode: (value) => value, decode: (text) => text };
type LinkSpelling = "text" | "number" | "boolean" | "json";
const SPELLINGS = {
  text: textCodec,
  number: {
    encode: (value: number) => String(value),
    decode: (text: string) =>
      text.trim() && Number.isFinite(Number(text)) ? Number(text) : INVALID,
  },
  boolean: {
    encode: (value: boolean) => String(value),
    decode: (text: string) => (text === "true" ? true : text === "false" ? false : INVALID),
  },
};

function spellingOf(schema: z.ZodType): LinkSpelling {
  const inner = bare(schema);
  const type = inner.def.type;
  if (type === "string" || type === "enum") return "text";
  if (type === "number" || type === "boolean") return type;
  const values = type === "literal" ? (inner.def as unknown as { values: unknown[] }).values : [];
  return values.length && values.every((v) => typeof v === "string") ? "text" : "json";
}

function spellingCodec<S extends z.ZodType>(spelling: LinkSpelling, schema: S): Codec<z.output<S>> {
  return (spelling === "json" ? jsonCodec(schema) : SPELLINGS[spelling]) as Codec<z.output<S>>;
}

export const codecOf = <S extends z.ZodType>(schema: S) =>
  spellingCodec(spellingOf(schema), schema);

type ScalarSchema<S extends z.ZodType> =
  Extract<z.output<S>, readonly unknown[]> extends never ? S : never;
type Primitive = string | number | boolean | bigint | symbol | null | undefined;

export function field<S extends z.ZodType<Primitive>, const A extends Access>(
  schema: S,
  access: A,
  codec?: Codec<z.output<S>>,
): RouteField<S> & A;
export function field<S extends z.ZodType, const A extends Access>(
  schema: ScalarSchema<S>,
  access: A,
  codec?: Codec<z.output<S>>,
): RouteField<S> & A;
export function field<S extends z.ZodType, const A extends Access>(
  schema: S,
  access: A,
  codec?: Codec<z.output<S>>,
): RouteField<S> & A {
  return { schema, codec: codec ?? codecOf(schema), ...access };
}

export type Resolve = (
  input: Record<string, unknown>,
  facts: Record<string, unknown>,
) => { ok: true; patch: Record<string, JsonValue> } | { ok: false; error: string };

export type Fields = Record<string, RouteField>;

export interface RouteDeclaration<F extends Fields = Fields> {
  path: `/${string}`;
  title: string;
  fields: F;
  module?: string;
  conflict?: (page: Record<string, unknown>) => { key: string; error: string } | null;
  agent?: {
    policy: string;
    finds?: readonly string[];
    words?: z.ZodObject<Record<string, z.ZodString>>;
    resolve?: Resolve;
  };
}

export const text = (max = 200) => z.string().max(max).default("");

export const keysWhere = (fields: Fields, keep: (field: RouteField) => boolean) =>
  Object.keys(fields).filter((key) => keep(fields[key]!));
export const setKeys = (fields: Fields) => keysWhere(fields, (field) => field.agent === "set");

const jsonCodec = <S extends z.ZodType>(schema: S): Codec<z.output<S>> => ({
  encode: JSON.stringify,
  decode: (text) => {
    try {
      const result = schema.safeParse(JSON.parse(text));
      return result.success ? result.data : INVALID;
    } catch {
      return INVALID;
    }
  },
});
