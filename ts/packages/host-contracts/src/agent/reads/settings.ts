import { z } from "zod";
import { discoveryMachineSchema } from "../discovery-machine.ts";
import { documentKeySchema } from "../document-key.ts";
import { settingTiersSchema } from "../tiered-setting.ts";
import { sheetSlotDataSchema, stateCellSchema, type SheetSlotData } from "../slots/sheet.ts";
import { contract, type ReadContract } from "../handle.ts";

const input = z.object({ document: documentKeySchema.optional() });
const settingsValue: z.ZodType<{
  machine: z.output<typeof discoveryMachineSchema>;
  settings: Record<string, z.output<typeof settingTiersSchema>>;
  cells: z.output<typeof stateCellSchema>[];
  declared: SheetSlotData["bindings"];
  projectHome: string | null;
}> = z.object({
  machine: discoveryMachineSchema,
  settings: z.record(z.string(), settingTiersSchema),
  cells: z.array(stateCellSchema).default([]),
  declared: sheetSlotDataSchema.shape.bindings.default({}),
  projectHome: z.string().nullable().default(null),
});

export const machine: ReadContract<"settings.machine", typeof input, typeof settingsValue> =
  contract("settings.machine", {
    input,
    data: settingsValue,
    uses: [],
    subject: "None",
  });
