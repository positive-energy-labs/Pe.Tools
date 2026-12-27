import { z } from "zod";

export const authorSchema = z.enum(["human", "pea", "device"]);
export type Author = z.infer<typeof authorSchema>;
export const authorLabel = {
  human: "You",
  pea: "Pea",
  device: "Paired device",
} satisfies Record<Author, string>;
