import { bindWork, siblingWork } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { fansRouteState } from "./fans.ts";
import { DUCT_SYSTEMS_ROUTE } from "@pe/ducts-contract/system-work";
import { expect, test } from "vite-plus/test";
import { workHandle } from "@pe/host-contracts/agent";
import { product } from "./product.ts";
const [admissionPreflight] = product.preflights;

test("an unscoped Fans preview tells Pea how to stage the port and retry", async () => {
  const asked = workHandle(bindWork(fansRouteState.route, documentKeySchema.parse("test")), 1);
  await expect(
    admissionPreflight.run({}, asked, async (key) => ({ handle: workHandle(key, 1), doc: {} })),
  ).rejects.toThrow(
    'Read route:reads.value with read "fans.roster" for the same document. ' +
      'Use the intended row\'s unitId and portIndex to stage writeIntent.edit in route:fans Work as {"value":{"walk":{"unitId":<id>,"portIndex":<n>}}}. ' +
      "Retry sheet.plan with the accepted Work handle and revision. No preview was submitted.",
  );
});

test("saving Duct Systems rulings does not require a Fans write scope", async () => {
  const asked = workHandle(bindWork(DUCT_SYSTEMS_ROUTE, documentKeySchema.parse("test")), 1);
  await expect(
    admissionPreflight.run({}, asked, async (key) => ({
      handle: workHandle(key, 1),
      doc: {},
    })),
  ).resolves.toBeUndefined();
});

test("P-096: preflight refuses a stale route-keyed sibling revision", async () => {
  const asked = workHandle(bindWork(fansRouteState.route, documentKeySchema.parse("test")), 1);
  const sibling = workHandle(siblingWork(asked.key, DUCT_SYSTEMS_ROUTE), 1);
  await expect(
    admissionPreflight.run({ readWorks: { [sibling.key.route]: sibling } }, asked, async (key) => ({
      handle: workHandle(key, key.route === asked.key.route ? 1 : 2),
      doc: {
        writeIntent: { edit: { by: "human", value: { walk: { unitId: 100, portIndex: 0 } } } },
      },
    })),
  ).rejects.toThrow("Ducts Work changed; read its current revision before preview");
});

test("P-096: preflight refuses a renamed sibling key", async () => {
  const asked = workHandle(bindWork(fansRouteState.route, documentKeySchema.parse("test")), 1);
  await expect(
    admissionPreflight.run({ readWorks: { ducts: asked } }, asked, async () => {
      throw Error("must not read");
    }),
  ).rejects.toThrow(/Unrecognized key/);
});
