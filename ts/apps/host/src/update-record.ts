import { isOfferedUpdate, updateSourceSchema, type UpdateVerdict } from "@pe/host-contracts/agent";
import {
  machineUpdatePlanSchema,
  sdkSchema,
  type MachineUpdatePlan,
} from "@pe/host-contracts/decoders";
import { readState, stateKind } from "@pe/host-contracts/node/kinds";
import { z } from "zod";
import type { MachineLeg } from "./machine.ts";

const processIdentity = z.object({ pid: z.number().int(), processStartUtc: z.string().nullable() });
const digits = (value: string) => /^\d+$/.test(value);
const nonempty = (value: string) => value.length > 0;

// Single exhaustive authority for SDK receipt leg validation, stage ordering, and verdicts.
// Stage 6 legs are observed independently during restoration and successor health checks.
export const legSpec = {
  download: { stage: 0, verdicts: { ok: "succeeded", failed: "failed" } },
  admission: { stage: 1, verdicts: { refused: "failed" } },
  stop: { stage: 2, arg: digits, verdicts: { ok: "succeeded", failed: "failed" } },
  failure: { stage: 3, verdicts: { failed: "failed" } },
  handoff: { stage: 4, verdicts: { ok: "succeeded" } },
  install: {
    stage: 5,
    verdicts: {
      none: "not-attempted",
      started: "not-confirmed",
      ok: "succeeded",
      failed: "failed",
      refused: "not-attempted",
      unobserved: "not-confirmed",
    },
  },
  relaunch: { stage: 6, verdicts: { waiting: "not-confirmed", ok: "succeeded", failed: "failed" } },
  reopen: { stage: 6, arg: nonempty, verdicts: { ok: "succeeded", failed: "failed" } },
  successor: {
    stage: 6,
    verdicts: { ok: "succeeded", failed: "failed", unproven: "not-confirmed" },
  },
  restore: { stage: 6, verdicts: { ok: "succeeded", incomplete: "failed" } },
  timings: { stage: 6, verdicts: { failed: "failed" } },
  done: { stage: 7, verdicts: { ok: "succeeded", warning: "not-confirmed" } },
} as const satisfies Record<
  string,
  { stage: number; arg?: (value: string) => boolean; verdicts: Record<string, UpdateVerdict> }
>;

type LegSpec = typeof legSpec;
export type ReceiptLeg = {
  [K in keyof LegSpec]: {
    name: K;
    status: keyof LegSpec[K]["verdicts"];
    argument: LegSpec[K] extends { arg: (value: string) => boolean } ? string : null;
    observedAtUtc: string;
    detail: string | null;
    exitCode: number | null;
  };
}[keyof LegSpec];

const leg = z
  .object({
    name: z.string(),
    status: z.string(),
    observedAtUtc: z.string(),
    detail: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    argument: z.string().nullable(),
  })
  .refine((entry): entry is ReceiptLeg => {
    if (!Object.hasOwn(legSpec, entry.name)) return false;
    const spec = legSpec[entry.name as keyof LegSpec];
    if (!Object.hasOwn(spec.verdicts, entry.status)) return false;
    return "arg" in spec
      ? typeof entry.argument === "string" && spec.arg(entry.argument)
      : entry.argument === null;
  }, "Unsupported update receipt leg.");

const receiptSchema = sdkSchema("UpdateReceipt").extend({
  state: z.enum(["running", "ok", "failed", "refused", "abandoned"]),
  requestId: z.string().min(1),
  planId: z.string().min(1),
  receiptPath: z.string().min(1),
  restartYears: z.array(z.number().int()),
  legs: z.array(leg),
  // beta.210: stub identity lets the SDK read a lost stub as abandoned; older receipts lack it.
  stub: processIdentity.nullable(),
});
export type Receipt = z.infer<typeof receiptSchema>;

const planSchema = machineUpdatePlanSchema.extend({
  installedRoot: z.string(),
  planId: z.string().min(1),
  effects: z.object({
    close: z.array(processIdentity),
    reopen: z.array(z.string()),
    restartYears: z.array(z.number().int()),
  }),
});

/** Validate without projecting: all confirmed SDK fields survive unchanged. */
export function validateUpdatePlan(value: unknown): MachineUpdatePlan {
  const plan = planSchema.parse(value);
  if (plan.available && !isOfferedUpdate(plan))
    throw Error("An available update must name its version.");
  return value as MachineUpdatePlan;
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
  receipt: receiptSchema.nullable(),
  receiptError: z.string().nullable(),
  candidate: z.string().nullable(),
  fromVersion: z.string().nullable(),
  source: updateSourceSchema,
  sdkOnly: z.literal(true).optional(),
  launchFailure: z.string().nullable(),
  discardedAtUtc: z.string().nullable(),
});
export type Admission = z.infer<typeof admissionSchema>;

const validAdmission = (stored: Admission) =>
  Boolean(!stored.receipt || validateReceipt(stored.receipt, stored.requestId, stored.planId));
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

// Rejected host bytes can only address an SDK lookup; no metadata from them enters the result.
const lookupSchema = z.object({ requestId: z.uuid(), planId: z.uuid() });
export function rejectedUpdateLookup(file: ReturnType<typeof updateAdmissionKind.in>) {
  const read = readState(
    file.path,
    (bytes) => lookupSchema.parse(JSON.parse(bytes.toString("utf8"))),
    "keep",
  );
  return read.kind === "ok" ? read.value : null;
}
