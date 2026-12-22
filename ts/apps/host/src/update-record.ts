import { isOfferedUpdate, updateSourceSchema } from "@pe/host-contracts/agent";
import { readState, stateKind } from "@pe/host-contracts/node/kinds";
import type { UpdateProgress } from "@pe/host-contracts/pe-revit-contract";
import type { MachineLeg } from "./machine.ts";

import {
  machineUpdatePlanSchema,
  sdkSchema,
  type MachineUpdatePlan,
} from "@pe/host-contracts/decoders";

import { z } from "zod";

const receiptSchema = sdkSchema("UpdateReceipt").extend({
  state: z.enum(["running", "ok", "failed", "refused", "abandoned"]),
  requestId: z.uuid().lowercase(),
  planId: z.uuid().lowercase(),
  receiptPath: z.string().min(1),
});
export type Receipt = z.infer<typeof receiptSchema>;
export type ReceiptLeg = Receipt["legs"][number];
const planSchema = machineUpdatePlanSchema.strict().extend({
  installedRoot: z.string().min(1),
  planId: z.uuid().lowercase(),
});

export function validateUpdatePlan(value: unknown): MachineUpdatePlan {
  const plan = planSchema.parse(value);
  if (plan.available && !isOfferedUpdate(plan))
    throw Error("An available update must name its version.");
  return plan;
}
export function validateReceipt(value: unknown, requestId: string, planId: string): Receipt {
  const receipt = receiptSchema.parse(value);
  if (receipt.requestId !== requestId || receipt.planId !== planId || requestId === planId)
    throw Error("Update receipt does not match the admitted request and plan.");
  return receipt;
}

export const unreadLeg = (): MachineLeg => ({
  observedAtUtc: null,
  attemptedAtUtc: null,
  error: null,
});
const admissionSchema = z.object({
  requestId: z.uuid().lowercase(),
  planId: z.uuid().lowercase(),
  admittedAtUtc: z.iso.datetime(),
  deadlineAtUtc: z.iso.datetime(),
  port: z.number().int().min(1).max(65535).nullable(),
  revits: z.array(z.object({ pid: z.number(), label: z.string() })).optional(),
  reopenNames: z.array(z.object({ source: z.string(), title: z.string() })).optional(),
  receiptObservedAtUtc: z.string().nullable(),
  bannerShownAtUtc: z.iso.datetime().nullable(),
  receipt: receiptSchema.nullable(),
  receiptError: z.string().nullable(),
  candidate: z.string().nullable(),
  fromVersion: z.string().nullable(),
  source: updateSourceSchema,
  sdkOnly: z.literal(true).optional(),
  launchFailure: z.string().nullable(),
  discardedAtUtc: z.string().nullable(),
});
export type Admission = z.infer<typeof admissionSchema> & { readonly progress?: UpdateProgress };
const validAdmission = ({ requestId, planId, receipt }: Admission) =>
  requestId !== planId &&
  (!receipt || (receipt.requestId === requestId && receipt.planId === planId));
const historyEntry = z.object({
  record: admissionSchema.refine(validAdmission),
  abandoned: z.boolean(),
});
export type HistoryEntry = { record: Admission; abandoned: boolean };
const updateHistory = {
  pausedVersion: z.string().nullable().optional(),
  previous: z.array(historyEntry).optional(),
};
const discardedSchema = z.strictObject({ discardedAtUtc: z.string(), ...updateHistory });
const storedAdmissionSchema = admissionSchema.extend(updateHistory).refine(validAdmission);
export type StoredUpdate = z.infer<typeof storedAdmissionSchema> | z.infer<typeof discardedSchema>;
export const updateAdmissionKind = stateKind<StoredUpdate, [name?: string]>({
  onInvalid: "fence",
  schema: z.union([storedAdmissionSchema, discardedSchema]),
  place: (_name: string = "host-update.json") => "Update status",
  segments: (name: string = "host-update.json") => [name],
});

const lookupSchema = admissionSchema
  .pick({ requestId: true, planId: true })
  .refine(({ requestId, planId }) => requestId !== planId);
export function rejectedUpdateLookup(file: ReturnType<typeof updateAdmissionKind.in>) {
  const read = readState(
    file.path,
    (bytes) => lookupSchema.parse(JSON.parse(bytes.toString("utf8"))),
    "keep",
  );
  return read.kind === "ok" ? read.value : null;
}
