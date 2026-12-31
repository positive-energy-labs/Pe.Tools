import { capabilitySourceStatusSchema } from "../capability.ts";
import { pageNeedsSchema } from "../contribution.ts";
import { executionTargetSchema } from "../target.ts";
import { contract } from "../handle.ts";
import { z } from "zod";

const pageRosterData = z.object({
  source: capabilitySourceStatusSchema,
  pages: z.array(z.object({ slug: z.string().min(1), title: z.string(), needs: pageNeedsSchema })),
});

export const roster = contract("page.roster", {
  input: z.object({ target: executionTargetSchema }),
  data: pageRosterData,
  uses: [],
  subject: "None",
});
