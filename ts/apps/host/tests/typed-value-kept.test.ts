import { bindWork } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { DOC_KEY } from "./action-host.ts";
import { bootFans, FAN, FAN_SCOPE, fanWorld } from "./fans-put-back-world.ts";

const airflow = { at: "cell", product: "fans", cell: "equipmentFlows", subject: FAN } as const;

test("a person's Write sends no value of Pea's nobody accepted, and keeps the airflow the person typed", async () => {
  const world = fanWorld();
  const host = await bootFans(world);
  const work = async () => ({
    work: { key: bindWork("fans", DOC_KEY), revision: (await host.work()).revision },
  });
  const before = world.held["equipment-flow"];
  try {
    await host.stage("Scope", [{ path: ["writeIntent", "edit"], value: { value: FAN_SCOPE } }]);
    for (const [by, value] of [
      ["person", 120],
      ["pea", 150],
    ] as const)
      await host.edit(by, [{ target: airflow, value }], `${by} types ${value}`);
    const cell = async () => (await host.doc()).equipmentFlows[FAN];
    expect(await cell()).toMatchObject({
      edit: { by: "human", value: 120 },
      suggestion: { by: "pea", value: 150 },
    });

    const plan = await host.plan();
    expect(plan, plan.error).toMatchObject({ state: "succeeded" });
    const refused = await host.act("sheet.apply", { ...(await work()), previewRef: plan.id });
    expect(refused).toMatchObject({
      state: "refused",
      error: expect.stringContaining("work.suggestions-waiting"),
    });
    expect(world.held["equipment-flow"]).toBe(before);
    expect(await cell()).toMatchObject({
      edit: { by: "human", value: 120 },
      suggestion: { by: "pea", value: 150 },
    });

    expect(
      await host.edit("person", [{ target: airflow, review: "reject" }], "reject 150"),
    ).toMatchObject({ ok: true });
    const afterPlan = await host.plan();
    expect(afterPlan, afterPlan.error).toMatchObject({ state: "succeeded" });
    const wrote = await host.act("sheet.apply", { ...(await work()), previewRef: afterPlan.id });
    expect(wrote, wrote.error).toMatchObject({ state: "succeeded" });
    expect(world.held["equipment-flow"]).toBe(120);
    expect((await cell())?.edit ?? null).toBeNull();
    expect((await cell())?.suggestion).toBeUndefined();
  } finally {
    await host.close();
  }
}, 60_000);
