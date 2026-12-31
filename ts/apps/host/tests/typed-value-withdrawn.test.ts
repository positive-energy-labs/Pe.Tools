import { bindWork } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { DOC_KEY } from "./action-host.ts";
import { bootFans, FAN, FAN_SCOPE, fanWorld } from "./fans-put-back-world.ts";

const airflow = { at: "cell", product: "fans", cell: "equipmentFlows", subject: FAN } as const;

test("D-63: Pea's unaccepted 150 over typed 120 cannot be sent, and withdrawing it leaves only the typed 120 to write", async () => {
  const world = fanWorld();
  const host = await bootFans(world);
  const work = async () => ({
    work: { key: bindWork("fans", DOC_KEY), revision: (await host.work()).revision },
  });
  const cell = async () => (await host.doc()).equipmentFlows[FAN];
  const write = async () => {
    const plan = await host.plan();
    expect(plan, plan.error).toMatchObject({ state: "succeeded" });
    return host.act("sheet.apply", { ...(await work()), previewRef: plan.id });
  };
  try {
    await host.stage("Scope", [{ path: ["writeIntent", "edit"], value: { value: FAN_SCOPE } }]);
    for (const [by, value] of [
      ["person", 120],
      ["pea", 150],
    ] as const)
      await host.edit(by, [{ target: airflow, value }], `${by} types ${value}`);
    expect(await cell()).toMatchObject({
      edit: { by: "human", value: 120 },
      suggestion: { by: "pea", value: 150 },
    });

    const first = await write();
    expect(first, first.error).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
    expect(world.held["equipment-flow"]).toBe(120);
    expect((await cell())?.edit ?? null).toBeNull();
    expect(await cell()).toMatchObject({
      suggestion: { by: "pea", value: 150 },
    });

    const withdrawn = [{ path: ["equipmentFlows", FAN, "edit"], value: null }];
    await host.peaStages("Withdraw", withdrawn, "fans");
    expect((await cell())?.suggestion).toBeUndefined();
    const second = await write();
    expect(second, second.error).toMatchObject({ state: "succeeded" });
    expect(second.suggestionsWaiting).toBeUndefined();
    expect(world.held["equipment-flow"]).toBe(120);
  } finally {
    await host.close();
  }
}, 60_000);
