import { z } from "zod";
import { discoveryMachineSchema } from "./discovery-machine.ts";
import { stateCellSchema } from "./slots/sheet.ts";
import { settingTiersSchema } from "./tiered-setting.ts";
export const settingsArgs = z.object({});
export const settingsValue = z.object({
  machine: discoveryMachineSchema,
  /** Each owner's `Settings/<owner>.json` in every home tier, as the host read it: the /settings sheet's cells. */
  settings: z.record(z.string(), settingTiersSchema),
  /** Host-computed 7-axis StateCells for `/settings` (Seam 4): Pea and Web share one answer. */
  cells: z.array(stateCellSchema).default([]),
});
