import { isOfferedUpdate, updateSourceSchema } from "@pe/host-contracts/agent";
import { kind, under, type KindSpec } from "@pe/host-contracts/node/kinds";
import { mintStatePath } from "@pe/host-contracts/store-paths";
import type { MachineLeg } from "./machine.ts";

import {
  machineUpdatePlanSchema,
  sdkSchema,
  type MachineUpdatePlan,
} from "@pe/host-contracts/decoders";

import { z } from "zod";

/** Replay authority cannot turn rejected bytes into an empty default. */
const fenceKind = <T, Args extends readonly unknown[] = []>(
  spec: KindSpec<T, Args> & { empty?: never; onInvalid?: never },
) =>
  kind(
    "state",
    spec,
    (root, segments) => ({
      path: mintStatePath(under("path" in root ? root.path : root.state, segments)),
      machine: "machine" in root ? root.machine : root,
    }),
    undefined,
    "fence",
  );

const blocker = z.object({ code: z.string(), detail: z.string() });
const processIdentity = z.object({ pid: z.number().int(), processStartUtc: z.string().nullable() });
const step = z.object({
  observedAtUtc: z.string(),
  detail: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  argument: z.null(),
});
// The pinned SDK projects the journal's stop and reopen arguments into separate fields.
export const leg = z.union([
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
const sdkReceipt = sdkSchema("UpdateReceipt").shape;
const receiptSchema = z.object({
  state: z.enum(["running", "ok", "failed", "refused", "abandoned"]),
  requestId: z.string().min(1),
  planId: z.string().min(1),
  readerPath: sdkReceipt.readerPath,
  receiptPath: z.string().min(1),
  reopen: z.array(z.string()),
  restartYears: z.array(z.number().int()),
  legs: z.array(leg),
  // beta.210: the stub's identity lets the SDK read a lost stub as abandoned; older receipts lack it.
  stub: processIdentity.nullable(),
  outcome: sdkReceipt.outcome,
  timings: sdkReceipt.timings,
  timingsStatus: sdkReceipt.timingsStatus,
});
export type Receipt = z.infer<typeof receiptSchema>;
export type ReceiptLeg = Receipt["legs"][number];
const planSchema: z.ZodType<MachineUpdatePlan> = z.object({
  installedRoot: z.string(),
  available: z.boolean(),
  blockers: z.array(blocker),
  current: z.string(),
  effects: z.object({
    close: z.array(processIdentity),
    reopen: z.array(z.string()),
    restartYears: z.array(z.number().int()),
  }),
  feed: z.string(),
  latest: z.string().nullable(),
  msi: z
    .object({ digest: z.string(), name: z.string(), size: z.number(), url: z.string() })
    .nullable(),
  observedAtUtc: z.string(),
  planId: z.string().min(1),
  product: z.string(),
  quiet: z.boolean(),
  revits: machineUpdatePlanSchema.shape.revits,
});

/** Validate without projecting: all confirmed SDK fields survive unchanged. */
function assertUpdatePlan(value: unknown): asserts value is MachineUpdatePlan {
  const plan = planSchema.parse(value);
  if (plan.available && !isOfferedUpdate(plan))
    throw Error("An available update must name its version.");
}
export function validateUpdatePlan(value: unknown): MachineUpdatePlan {
  assertUpdatePlan(value);
  return value;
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
  revits: z.array(z.object({ pid: z.number(), label: z.string() })),
  reopenNames: z.array(z.object({ source: z.string(), title: z.string() })),
  receiptObservedAtUtc: z.string().nullable(),
  bannerShownAtUtc: z.iso.datetime().nullable(),
  // Host history can predate the SDK copying a reader for the install window.
  receipt: receiptSchema.extend({ readerPath: sdkReceipt.readerPath.default(null) }).nullable(),
  receiptError: z.string().nullable(),
  /** The version this request installs, read from the plan it was admitted against. */
  candidate: z.string().nullable(),
  /** The installed version the plan was checked against. Records written before 0.7.42 lack it. */
  fromVersion: z.string().nullable().default(null),
  source: updateSourceSchema,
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
// Recover the exact saved request through the SDK before persisting the current admission.
const predecessorAdmissionSchema = admissionSchema
  .pick({
    requestId: true,
    planId: true,
    admittedAtUtc: true,
    receiptObservedAtUtc: true,
  })
  .extend({
    receipt: z.object({ requestId: z.string(), planId: z.string() }).nullable(),
    receiptError: z.string().nullable().default(null),
    candidate: z.string().nullable().default(null),
    fromVersion: z.string().nullable().default(null),
    automatic: z.boolean().nullable().default(null),
    discardedAtUtc: z.string().nullable().default(null),
  })
  .strict()
  .refine(
    ({ requestId, planId, receipt }) =>
      receipt === null || (receipt.requestId === requestId && receipt.planId === planId),
  )
  .transform(
    ({ receipt: _, automatic, ...record }): Admission => ({
      ...record,
      deadlineAtUtc: record.admittedAtUtc,
      port: null,
      revits: [],
      reopenNames: [],
      receipt: null,
      receiptObservedAtUtc: null,
      bannerShownAtUtc: null,
      launchFailure: null,
      source: automatic ? "automatic" : "command",
    }),
  );
export type StoredUpdate = z.infer<typeof storedAdmissionSchema> | z.infer<typeof discardedSchema>;
export const updateAdmissionKind = fenceKind<StoredUpdate, [name?: string]>({
  schema: z.union([storedAdmissionSchema, predecessorAdmissionSchema, discardedSchema]),
  place: (_name: string = "host-update.json") => "Update status",
  segments: (name: string = "host-update.json") => [name],
});
