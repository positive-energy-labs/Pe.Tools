import { z } from "zod";

export const authorSchema = z.enum(["human", "pea"]);
export type Author = z.infer<typeof authorSchema>;
