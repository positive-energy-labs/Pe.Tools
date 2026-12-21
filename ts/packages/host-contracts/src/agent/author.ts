import { z } from "zod";

/** Caller identity stamped by the host, separate from a caller-cited evidence ref. */
export const authorSchema = z.enum(["human", "pea", "page", "device"]);
export type Author = z.infer<typeof authorSchema>;
export const authorLabel = {
  human: "You",
  pea: "Pea",
  page: "Page",
  device: "Paired device",
} satisfies Record<Author, string>;
