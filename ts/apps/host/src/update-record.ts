import { isOfferedUpdate, updateSourceSchema } from "@pe/host-contracts/agent";
import { readState, stateKind } from "@pe/host-contracts/node/kinds";
import type { MachineLeg } from "./machine.ts";

import {
  machineUpdatePlanSchema,
  sdkSchema,
  type MachineUpdatePlan,
} from "@pe/host-contracts/decoders";

import { z } from "zod";

const processIdentity = z.object({ pid: z.number().int(), processStartUtc: z.string().nullable() });
const step = z.object({
  installer: processIdentity.optional(),
  observedAtUtc: z.string(),
  detail: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  argument: z.null(),
});
// The pinned SDK projects the journal's stop and reopen arguments into separate fields.
const leg = z.union([
  step.extend({ name: z.literal("admission"), status: z.literal("refused") }),
  step.extend({ name: z.literal("download"), status: z.enum(["ok", "failed"]) }),
  step.extend({
    name: z.literal("stop"),
    argument: z.string().regex(/^\d+$/),
    status: z.enum(["ok", "failed"]),
  }),
  step.extend({ name: z.literal("failure"), status: z.literal("failed") }),
  step.extend({ name: z.literal("handoff"), status: z.literal("ok") }),
  step.extend({
    name: z.literal("install"),
    status: z.enum(["none", "started", "ok", "failed", "refused", "unobserved"]),
  }),
  step.extend({ name: z.literal("relaunch"), status: z.enum(["waiting", "ok", "failed"]) }),
  step.extend({
    name: z.literal("reopen"),
    argument: z.string().min(1),
    status: z.enum(["ok", "failed"]),
  }),
  step.extend({ name: z.literal("successor"), status: z.enum(["ok", "failed", "unproven"]) }),
  step.extend({ name: z.literal("restore"), status: z.enum(["ok", "incomplete"]) }),
  step.extend({ name: z.literal("timings"), status: z.literal("failed") }),
  step.extend({ name: z.literal("done"), status: z.enum(["ok", "warning"]) }),
]);
const receiptSchema = sdkSchema("UpdateReceipt").extend({
  state: z.enum(["running", "ok", "failed", "refused", "abandoned"]),
  requestId: z.string().min(1),
  planId: z.string().min(1),
  receiptPath: z.string().min(1),
  reopen: z.array(z.string()),
  restartYears: z.array(z.number().int()),
  legs: z.array(leg),
  // beta.210: the stub's identity lets the SDK read a lost stub as abandoned; older receipts lack it.
  stub: processIdentity.nullable(),
});
export type Receipt = z.infer<typeof receiptSchema>;
export type ReceiptLeg = Receipt["legs"][number];
const planSchema = machineUpdatePlanSchema.extend({
  installedRoot: z.string().min(1),
  planId: z.uuid(),
});

export function validateUpdatePlan(value: unknown): MachineUpdatePlan {
  const plan = planSchema.parse(value);
  if (plan.available && !isOfferedUpdate(plan))
    throw Error("An available update must name its version.");
  return plan;
}
export function validateReceipt(value: unknown, requestId: string, planId: string): Receipt {
  const receipt = receiptSchema.parse(value);
  if (receipt.requestId !== requestId || receipt.planId !== planId)
    throw Error("Update receipt does not match the admitted request and plan.");
  return receipt;
}

export const unreadLeg = (): MachineLeg => ({
  observedAtUtc: null,
  attemptedAtUtc: null,
  error: null,
});
const admissionSchema = z.object({
  requestId: z.uuid(),
  planId: z.string().min(1),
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
export type Admission = z.infer<typeof admissionSchema>;
const validAdmission = (stored: Admission) => {
  if (stored.receipt) validateReceipt(stored.receipt, stored.requestId, stored.planId);
  return true;
};
const historyEntry = z.object({
  record: admissionSchema.refine(validAdmission),
  abandoned: z.boolean(),
});
export type HistoryEntry = z.infer<typeof historyEntry>;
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
const lookupSchema = z.object({ requestId: z.uuid(), planId: z.uuid() });
export function rejectedUpdateLookup(file: ReturnType<typeof updateAdmissionKind.in>) {
  const read = readState(
    file.path,
    (bytes) => lookupSchema.parse(JSON.parse(bytes.toString("utf8"))),
    "keep",
  );
  return read.kind === "ok" ? read.value : null;
}
