import { z } from "zod";
// Machine and SDK recents have interface-only contracts; the producer retains their decode authority.
export const openData = z.object({
  machine: z.unknown(),
  recents: z.unknown(),
});
