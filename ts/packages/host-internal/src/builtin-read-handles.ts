import { podMemberSchema, settingsSnapshotSchema } from "@pe/host-contracts/agent";
import { localRead } from "./reads/local.ts";
import {
  familiesObservationSchema,
  workKeySchema,
  actionReceiptListDecoder,
} from "@pe/host-contracts/agent";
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
const resource = <O>(output: z.ZodType<O>) => ({
  ...leaf("resource", readingRequestSchema, output),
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
);
export const familyReceipts = leaf(
  "resource",
  z.object({ kind: z.literal("receipts"), work: workKeySchema }),
  actionReceiptListDecoder(),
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
