import { z } from "zod";

export const principalSchema = z.enum(["human", "pea", "page", "external-mcp", "service"]);
export type Principal = z.infer<typeof principalSchema>;
