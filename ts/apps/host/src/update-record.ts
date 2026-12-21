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

// The SDK still projects the journal for outgoing 0.7.43–47 installations.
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
  // Preserve 0.7.43–47 admissions and their history when the successor settles the request.
  revits: z.array(z.object({ pid: z.number(), label: z.string() })).optional(),
  reopenNames: z.array(z.object({ source: z.string(), title: z.string() })).optional(),
  receiptObservedAtUtc: z.string().nullable(),
  bannerShownAtUtc: z.iso.datetime().nullable(),
  receipt: receiptSchema.nullable(),
  receiptError: z.string().nullable(),
  /** The version this request installs, read from the plan it was admitted against. */
  candidate: z.string().nullable(),
  /** The installed version the plan was checked against. */
  fromVersion: z.string().nullable(),
  source: updateSourceSchema,
  /** Recovery can verify SDK phases without knowing who admitted the update or when. */
  sdkOnly: z.literal(true).optional(),
  /** A confirmed failure before the SDK could create an operation receipt. */
  launchFailure: z.string().nullable(),
  /** When an earlier record at this path was discarded; every later record carries it forward. */
  discardedAtUtc: z.string().nullable(),
});
// Only released updaters have a persisted receipt here. Progress belongs to the SDK file.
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
/** A discard watermark prevents replay of a plan this host did not check. */
const discardedSchema = z.strictObject({ discardedAtUtc: z.string(), ...updateHistory });
const storedAdmissionSchema = admissionSchema.extend(updateHistory).refine(validAdmission);
export type StoredUpdate = z.infer<typeof storedAdmissionSchema> | z.infer<typeof discardedSchema>;
export const updateAdmissionKind = stateKind<StoredUpdate, [name?: string]>({
  onInvalid: "fence",
  schema: z.union([storedAdmissionSchema, discardedSchema]),
  place: (_name: string = "host-update.json") => "Update status",
  segments: (name: string = "host-update.json") => [name],
});

// Rejected host bytes can only address an SDK lookup. No status, history or
// admission metadata from them participates in the result.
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
