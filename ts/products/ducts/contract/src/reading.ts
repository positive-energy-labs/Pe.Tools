import { contract } from "@pe/host-contracts/agent/handle";
import { nativeReadValue } from "@pe/host-contracts/agent/native-output-read";
import { documentKeySchema } from "@pe/host-contracts/agent/target";
import { z } from "zod";
import { DUCT_PARAMETER_KEYS } from "./duct-inputs.ts";

export const DUCTS_IDS_PER_READ = 4096;

export const ductsSnapshotSelectorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("roster") }),
  z.strictObject({
    kind: z.literal("ids"),
    ids: z.array(z.number().int()).min(1).max(DUCTS_IDS_PER_READ),
  }),
  z.strictObject({
    kind: z.literal("systems"),
    systemIds: z.array(z.number().int()).min(1).max(32),
  }),
  z.strictObject({
    kind: z.literal("from"),
    unitId: z.number().int(),
    portIndex: z.number().int().optional(),
    maxHops: z.number().int().positive().optional(),
    candidateBoxIn: z.number().positive().optional(),
  }),
]);
export type DuctsSnapshotSelector = z.infer<typeof ductsSnapshotSelectorSchema>;

const snapshotInput = z.strictObject({
  kind: z.literal("ducts-snapshot"),
  target: documentKeySchema,
  slots: z
    .partialRecord(z.enum(DUCT_PARAMETER_KEYS), z.string().nullable())
    .nullish()
    .transform((value) => (value && Object.keys(value).length ? value : undefined))
    .optional(),
  labelParameter: z
    .string()
    .nullish()
    .transform((value) => value ?? undefined)
    .optional(),
  selector: ductsSnapshotSelectorSchema,
});
export const snapshotReading = contract("ducts.snapshot", {
  input: snapshotInput,
  data: z.union([nativeReadValue("ducts.snapshot.roster"), nativeReadValue("ducts.snapshot.walk")]),
  uses: ["ducts.snapshot.roster", "ducts.snapshot.walk", "revit.context.document-changes"],
});
export const ductsSnapshotReadingSchema = snapshotReading.input;
export type DuctsSnapshotReading = z.infer<typeof ductsSnapshotReadingSchema>;
const tablesInput = z.strictObject({
  kind: z.literal("ducts-tables"),
  session: z.string().min(1),
  ids: z.array(z.string()).max(256),
});
export const tablesReading = contract("ducts.table-grids", {
  input: tablesInput,
  data: nativeReadValue("ducts.tables"),
  subject: "None",
  uses: ["ducts.tables"],
});
export const ductsTablesReadingSchema = tablesReading.input;
export type DuctsTablesReading = z.infer<typeof ductsTablesReadingSchema>;
export type DuctsReadingRequest = DuctsSnapshotReading | DuctsTablesReading;
export const DUCTS_REFRESH_HEADER = "x-pe-ducts-refresh";
