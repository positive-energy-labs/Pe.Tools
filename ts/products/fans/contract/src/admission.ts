import type { FansWorkSchema } from "./product.ts";
import { DUCT_SYSTEMS_ROUTE } from "@pe/ducts-contract/system-work";
import { z } from "zod";
import { siblingWork, workHandleSchema, workKey, type WorkHandle } from "@pe/host-contracts/agent";

const ductsRoute = DUCT_SYSTEMS_ROUTE,
  fansRoute = "fans";

/** Product-owned preview prerequisites; the adapter supplies the shared Work read door. */
export function admissionPreflight(schema: () => FansWorkSchema) {
  return {
    routes: [ductsRoute, fansRoute],
    async run(
      input: Record<string, unknown>,
      asked: WorkHandle,
      read: (key: WorkHandle["key"]) => Promise<{ doc: unknown; handle: WorkHandle }>,
    ): Promise<void> {
      const siblings = z
        .strictObject({
          [ductsRoute]: workHandleSchema.optional(),
          [fansRoute]: workHandleSchema.optional(),
        })
        .optional()
        .parse(input.readWorks);
      const handle = asked.key.route === ductsRoute ? asked : siblings?.[ductsRoute];
      const fansHandle = asked.key.route === fansRoute ? asked : siblings?.[fansRoute];
      const ductsKey = handle?.key ?? siblingWork(asked.key, ductsRoute);
      const [ducts, fans] = await Promise.all([
        read(ductsKey),
        read(fansHandle?.key ?? siblingWork(ductsKey, fansRoute)),
      ]);
      const same = (a: WorkHandle, b: WorkHandle) =>
        workKey(a.key) === workKey(b.key) && a.revision === b.revision;
      if (handle && !same(ducts.handle, handle))
        throw Error("Ducts Work changed; read its current revision before preview");
      if (fansHandle && !same(fans.handle, fansHandle))
        throw Error("Fans Work changed; read its current revision before preview");
      if (asked.key.route === fansRoute && !schema().parse(fans.doc).writeIntent.edit?.value?.walk)
        throw Error(
          'Read route:reads.value with read "fans.roster" for the same document. ' +
            'Use the intended row\'s unitId and portIndex to stage writeIntent.edit in route:fans Work as {"value":{"walk":{"unitId":<id>,"portIndex":<n>}}}. ' +
            "Retry sheet.plan with the accepted Work handle and revision. No preview was submitted.",
        );
    },
  };
}
