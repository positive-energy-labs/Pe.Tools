import { podMemberSchema, settingsSnapshotSchema } from "@pe/host-contracts/agent";
import { localRead } from "./reads/local.ts";
import {
  familiesObservationSchema,
  workKey,
  workKeySchema,
  actionReceiptListDecoder,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { feedDep, type FeedDep } from "@pe/host-contracts/agent/feed";
import { z } from "zod";
import { leaf, read } from "./reads/evaluator.ts";
import {
  readingRequestSchema,
  capabilityCatalogSchema,
  discoveryMachineSchema,
  openData,
  opsData,
  inventoryData,
  type CapabilityCatalog,
} from "@pe/host-contracts/agent";
import { resourceContent } from "./resource-content.ts";
/** A Work and, when it is bound to a document, that document's observation. */
const workDeps = (work: WorkKey): FeedDep[] => [
  feedDep.work(workKey(work)),
  ...(work.binding === "document" ? [feedDep.document(work.target)] : []),
];
/**
 * What each host resource moves with. A resource no narrower fact names takes the broad one that
 * already moves with it (`shell` for every action receipt and shell-log change, `machine` for the
 * census): over-reading is safe, a missed fact is not.
 */
export function resourceDeps(request: z.output<typeof readingRequestSchema>): readonly FeedDep[] {
  switch (request.kind) {
    case "machine":
    case "sdk":
    case "host-status":
    case "capabilities":
      return [feedDep.machine];
    case "ops-catalog":
      return [feedDep.machine, ...(request.document ? [feedDep.document(request.document)] : [])];
    case "inventory":
      return [feedDep.inventory];
    case "shell":
    case "world":
    case "thread-work":
    case "thread-pointers":
    case "publication":
      return [feedDep.shell];
    case "work":
      return [feedDep.work(workKey(request))];
    case "work-acks":
      return [feedDep.work(workKey(request.work))];
    case "families-reading":
    case "family-readings":
      return workDeps(request.work);
    case "families-matrix":
    case "field-options":
      return [feedDep.document(request.target)];
    case "schedule-reading":
      return [request.target ? feedDep.document(request.target) : feedDep.machine];
    case "receipts": {
      const document =
        request.target ??
        (request.work?.binding === "document" ? request.work.target : undefined) ??
        (request.scope?.key.binding === "document" ? request.scope.key.target : undefined);
      return [document ? feedDep.receipts(document) : feedDep.shell];
    }
  }
}
const resource = <O>(output: z.ZodType<O>) => ({
  ...leaf("resource", readingRequestSchema, output, resourceDeps),
  content: (value: O, args: z.output<typeof readingRequestSchema>) => resourceContent(args, value),
});
export const resources = {
  machine: resource(discoveryMachineSchema),
  capabilities: resource<CapabilityCatalog>(capabilityCatalogSchema),
  inventory: resource(inventoryData),
  recents: resource(openData.shape.recents),
  catalog: resource(opsData.shape.catalog),
  statuses: resource(opsData.shape.receipts),
  receipt: resource(opsData.shape.receipt),
};

export const familyObservation = leaf(
  "resource",
  z.object({ kind: z.literal("families-reading"), work: workKeySchema }),
  familiesObservationSchema.nullable(),
  resourceDeps,
);
export const familyReceipts = leaf(
  "resource",
  z.object({ kind: z.literal("receipts"), work: workKeySchema }),
  actionReceiptListDecoder(),
  resourceDeps,
);
export const podProfile = read("input.pod-profile", {
  input: podMemberSchema,
  output: z.object({ profile: settingsSnapshotSchema.nullable(), error: z.string().nullable() }),
  async run(ctx, member) {
    try {
      const content = await ctx.read(localRead("pod.member.read"), member);
      const composed = await ctx.read(localRead("pod.member.compose"), {
        ...member,
        content: content.content,
      });
      const errors = composed.diagnostics.filter((d) => d.severity === "error");
      if (errors.length || composed.composed == null)
        throw Error(errors.map((d) => d.message).join("\n") || "The member did not compose.");
      return {
        profile: {
          member,
          sha256: content.sha256,
          rawContent: content.content,
          composedContent: composed.composed,
          dependencies: [...composed.dependencies],
          validation: { isValid: true, issues: [] },
        },
        error: null,
      };
    } catch (error) {
      return { profile: null, error: error instanceof Error ? error.message : String(error) };
    }
  },
});
