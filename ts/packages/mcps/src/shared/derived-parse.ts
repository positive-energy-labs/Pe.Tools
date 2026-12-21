import { z } from "zod";
import { derivedFor } from "./derived-store.ts";

import { runtimeRoot } from "@pe/runtime/runtime-owner";
import { LLAMA_TIER } from "./llama-parse.ts";

export const parsedPagesSchema = z.strictObject({
  totalPages: z.number().nullable(),
  pages: z.array(z.strictObject({ pageNum: z.number(), text: z.string() })),
});
export type ParsedPages = z.infer<typeof parsedPagesSchema>;

export const parseStore = (project: string | null): ReturnType<typeof derivedFor> =>
  derivedFor(runtimeRoot(), project);

export const llamaParser = (pages: string) => `llamaparse/${LLAMA_TIER}/markdown/1/${pages}`;

export function readDerivedJson<T>(
  store: ReturnType<typeof derivedFor>,
  key: string,
  schema: z.ZodType<T>,
): T | null {
  const found = store.read(key);
  if (!found) return null;
  try {
    return schema.parse(JSON.parse(Buffer.from(found.bytes).toString("utf8")));
  } catch {
    return null;
  }
}
