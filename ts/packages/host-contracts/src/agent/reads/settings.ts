import { z } from "zod";
import { discoveryMachineSchema } from "../discovery-machine.ts";
import { settingTiersSchema } from "../tiered-setting.ts";
import { stateCellSchema } from "../slots/sheet.ts";
import { contract, type ReadContract } from "../handle.ts";

const input = z.object({});
const settingsValue: z.ZodType<{
  machine: z.output<typeof discoveryMachineSchema>;
  settings: Record<string, z.output<typeof settingTiersSchema>>;
  cells: z.output<typeof stateCellSchema>[];
}> = z.object({
  machine: discoveryMachineSchema,
  /** Each owner's `Settings/<owner>.json` in every home tier, as the host read it: the /settings sheet's cells. */
  settings: z.record(z.string(), settingTiersSchema),
  /** Host-computed 7-axis StateCells for `/settings` (Seam 4): Pea and Web share one answer. */
  cells: z.array(stateCellSchema).default([]),
});

/** The one declaration of each read this route serves: the pane and the host body both take it from here. */
export const machine: ReadContract<"settings.machine", typeof input, typeof settingsValue> =
  contract("settings.machine", {
    input,
    data: settingsValue,
    uses: [],
    subject: "None",
  });
