import { bindWork } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { DOC_KEY, jsonReply } from "./action-host.ts";
import { bootFans, FAN, FAN_SCOPE, fanWorld } from "./fans-put-back-world.ts";

const airflow = { at: "cell", product: "fans", cell: "equipmentFlows", subject: FAN } as const;

test("D-63: Pea's unaccepted 150 over typed 120 cannot be sent, and withdrawing it lets the typed 120 write", async () => {
  const world = fanWorld();
  let losing = false;
  const host = await bootFans({
    ...world,
    exchange: (session, request) => {
      const { key } = JSON.parse(request.body || "{}");
      if (request.method === "GET") return jsonReply("not an answer", 502);
      const answer = world.exchange(session, request);
      return losing && key === "ducts.apply" ? jsonReply("not an answer", 502) : answer;
    },
  });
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

    losing = true;
    const refused = await write();
    expect(refused).toMatchObject({
      state: "refused",
      error: expect.stringContaining("work.suggestions-waiting"),
    });
    losing = false;
    expect(world.held["equipment-flow"]).toBe(80);
    expect(await cell()).toMatchObject({
      edit: { by: "human", value: 120 },
      suggestion: { by: "pea", value: 150 },
    });

    const withdrawn = [{ path: ["equipmentFlows", FAN, "edit"], value: null }];
    await host.peaStages("Withdraw", withdrawn, "fans");
    expect(await cell()).toMatchObject({ edit: { by: "human", value: 120 } });
    expect((await cell())?.suggestion).toBeUndefined();
    expect(await write()).toMatchObject({ state: "succeeded" });
    expect(world.held["equipment-flow"]).toBe(120);
  } finally {
    await host.close();
  }
}, 60_000);
