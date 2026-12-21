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
  settings: z.record(z.string(), settingTiersSchema),
  cells: z.array(stateCellSchema).default([]),
});

export const machine: ReadContract<"settings.machine", typeof input, typeof settingsValue> =
  contract("settings.machine", {
    input,
    data: settingsValue,
    uses: [],
    subject: "None",
  });
