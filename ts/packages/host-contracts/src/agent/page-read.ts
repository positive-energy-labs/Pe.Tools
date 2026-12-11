import { z } from "zod";
import { effectDecoder } from "@pe/host-contracts/decoders";
import { bridgeSessionsListSchema } from "@pe/host-contracts/operation-types";
import { pageNeedsSchema } from "./contribution.ts";

/** The connected Revits and their open documents, as the inventory resource serves them. */
export const inventoryData = effectDecoder(bridgeSessionsListSchema);
/** The `page` route's subject roster: every Page the capability catalog serves, by slug, with its need. */
export const pageRosterData = z.object({
  pages: z.array(z.object({ slug: z.string().min(1), title: z.string(), needs: pageNeedsSchema })),
});
