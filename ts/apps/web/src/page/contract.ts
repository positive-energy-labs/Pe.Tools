import { pageRosterData, executionTargetSchema } from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";
import { z } from "zod";

/** The Page roster the subject picker draws: the pane and the host body both take it from here. */
export const roster = contract("page.roster", {
  input: z.object({ target: executionTargetSchema }),
  data: pageRosterData,
  uses: [],
  subject: "None",
});
