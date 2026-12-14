import { pageNeedsSchema } from "../contribution.ts";
import { executionTargetSchema } from "../target.ts";
import { contract } from "../handle.ts";
import { z } from "zod";

/** The `page` route's subject roster: every Page the capability catalog serves, by slug, with its need. */
const pageRosterData = z.object({
  pages: z.array(z.object({ slug: z.string().min(1), title: z.string(), needs: pageNeedsSchema })),
});

/** The Page roster the subject picker draws: the pane and the host body both take it from here. */
export const roster = contract("page.roster", {
  input: z.object({ target: executionTargetSchema }),
  data: pageRosterData,
  uses: [],
  subject: "None",
});
