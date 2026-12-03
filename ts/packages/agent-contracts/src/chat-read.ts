import { z } from "zod";
import { capabilityCatalogSchema } from "./capability.ts";
export const chatArgs = z.object({});
// The chat's own Value is what it cannot work without. The composer reads the Machine reading
// beside it: a Machine census that waits on a document change must not mark the chat stale.
export const chatValue = z.object({
  capabilities: capabilityCatalogSchema,
});
