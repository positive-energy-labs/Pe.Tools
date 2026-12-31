import { bindWork } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { DOC_KEY } from "./action-host.ts";
import { bootFans, FAN_SCOPE, fanWorld } from "./fans-put-back-world.ts";

const allowance = (value: number) => [{ path: ["allowanceSupplyInWg", "edit"], value: { value } }];
const allowanceTarget = {
  at: "cell",
  product: "duct-systems",
  cell: "allowanceSupplyInWg",
} as const;

async function writeFans(
  typed: number | null,
  proposed: number | null,
  after?: "reject" | "accept",
) {
  const world = fanWorld();
  const sent: number[] = [];
  const host = await bootFans({
    ...world,
    exchange: (session, request) => {
      const { key, body } = JSON.parse(request.body || "{}");
      if (key === "ducts.apply")
        for (const { externalStaticInWg } of body.equipment ?? []) sent.push(externalStaticInWg);
      return world.exchange(session, request);
    },
  });
  const applyFans = async () => {
    const plan = await host.plan();
    const work = { key: bindWork("fans", DOC_KEY), revision: (await host.work()).revision };
    const wrote = await host.act("sheet.apply", {
      work,
      ...(plan.state === "succeeded" && { previewRef: plan.id }),
    });
    return { plan, wrote };
  };
  try {
    await host.stage("Scope", [{ path: ["writeIntent", "edit"], value: { value: FAN_SCOPE } }]);
    if (typed !== null) await host.stage("Allow", allowance(typed), "duct-systems");
    if (proposed !== null) {
      const staged = await host.peaStages("Allow less", allowance(proposed), "duct-systems");
      expect(staged.status, staged.text).toBe(200);
    }
    const first = await applyFans();
    const firstCell = (await host.doc("duct-systems")).allowanceSupplyInWg;
    const firstSent = [...sent];
    let second: Awaited<ReturnType<typeof applyFans>> | null = null;
    if (after) {
      expect(
        await host.edit(
          "person",
          [{ target: allowanceTarget, review: after }],
          after,
          "duct-systems",
        ),
      ).toMatchObject({ ok: true });
      second = await applyFans();
    }
    return {
      firstSent,
      sent,
      plan: {
        state: first.plan.state,
        error: first.plan.error,
        suggestionsWaiting: first.plan.suggestionsWaiting,
      },
      write: {
        state: first.wrote.state,
        error: first.wrote.error,
        suggestionsWaiting: first.wrote.suggestionsWaiting,
      },
      second: second && {
        state: second.wrote.state,
        error: second.wrote.error,
        suggestionsWaiting: second.wrote.suggestionsWaiting,
      },
      ducts: firstCell,
    };
  } finally {
    await host.close();
  }
}

test("a typed supply allowance goes straight into the Required ESP a Fans Write sends", async () => {
  const [none, typed] = [await writeFans(null, null), await writeFans(0.3, null)];
  expect([none.sent.length, typed.sent.length], JSON.stringify([none, typed])).toEqual([1, 1]);
  expect(typed.sent[0]! - none.sent[0]!).toBeCloseTo(0.3, 6);
});

test("Pea's unreviewed supply allowance over a typed one does not block Fans Write, sends the typed ESP, and leaves Pea's suggestion waiting", async () => {
  const typed = await writeFans(0.3, null);
  const rejected = await writeFans(0.3, 0.1, "reject");
  const shown = JSON.stringify({ typed, rejected }, null, 2);
  expect(rejected.ducts, shown).toMatchObject({
    edit: { value: 0.3, by: "human" },
    suggestion: { value: 0.1, by: "pea" },
  });
  expect(rejected.plan, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(rejected.write, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(rejected.firstSent, shown).toEqual(typed.sent);
  expect(rejected.second, shown).toMatchObject({ state: "succeeded" });
  expect(rejected.second?.suggestionsWaiting).toBeUndefined();
});
