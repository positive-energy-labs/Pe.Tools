import { expect, test } from "vite-plus/test";
import { bootFans, fanWorld, FAN } from "./fans-put-back-world.ts";
import { settle } from "./effect-test.ts";
import { lossyTransport } from "./late-reply.ts";

for (const restart of [false, true])
  test(`late proof keeps a newer human fan edit, restart=${restart}`, async () => {
    const loss = lossyTransport("ducts.apply");
    const world = fanWorld();
    const revit = { ...world, exchange: loss.wrap(world.exchange) };
    let host = await bootFans(revit);
    try {
      await host.stageFlow(120);
      const plan = await host.plan();
      const apply = await host.act("sheet.apply", {
        ...(await host.workInput()),
        previewRef: plan.id,
      });
      expect(apply.state, apply.error).toBe("unknown");
      const path = ["equipmentFlows", FAN, "edit"];
      await host.stage("Newer flow", [{ path, value: { value: 140 } }]);
      if (restart) {
        await host.close();
        host = await bootFans(revit, undefined, host.root);
      }
      loss.prove();
      await settle(host.journal.reconcile());
      const receipt = await settle(host.journal.wait(apply.id));
      expect(receipt).toMatchObject({
        state: "succeeded",
        retirements: [{ paths: [], changed: [path] }],
        targets: [{ path, state: "committed" }],
      });
      expect((await host.doc()).equipmentFlows[FAN].edit.value).toBe(140);
      expect(world.held["equipment-flow"]).toBe(120);
      expect(await host.written()).toEqual(
        expect.arrayContaining([expect.objectContaining({ receipt: apply.id })]),
      );
    } finally {
      await host.close();
    }
  });
