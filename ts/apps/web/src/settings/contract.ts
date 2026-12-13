import { z } from "zod";
import { discoveryMachineSchema, settingTiersSchema } from "@pe/host-contracts/agent";
import { stateCellSchema } from "@pe/host-contracts/agent/slots";
import { contract } from "@pe/host-contracts/agent/handle";

const settingsValue = z.object({
  machine: discoveryMachineSchema,
  /** Each owner's `Settings/<owner>.json` in every home tier, as the host read it: the /settings sheet's cells. */
  settings: z.record(z.string(), settingTiersSchema),
  /** Host-computed 7-axis StateCells for `/settings` (Seam 4): Pea and Web share one answer. */
  cells: z.array(stateCellSchema).default([]),
});

/** The one declaration of each read this route serves: the pane and the host body both take it from here. */
export const machine = contract("settings.machine", {
  input: z.object({}),
  data: settingsValue,
  uses: [],
  subject: "None",
});
