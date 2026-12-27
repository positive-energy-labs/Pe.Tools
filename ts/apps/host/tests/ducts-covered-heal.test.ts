import { bindWork, subjectCode } from "@pe/host-contracts/agent";
import type { DuctsHeal } from "@pe/host-contracts/generated";
import { expect, test } from "vite-plus/test";
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { DOC_KEY, jsonReply } from "./action-host.ts";
import { bootFans, fanWorld } from "./fans-put-back-world.ts";
import { wrote } from "./write-record.ts";

const endOf = (id: number) => `open-end:fixture-${id}:9`;
const network = {
  ...snapshot,
  reach: { complete: true, uncoveredPeers: [] },
  segments: snapshot.segments.map((duct) =>
    duct.id === 1
      ? duct
      : {
          ...duct,
          connectors: [
            ...duct.connectors,
            {
              ...duct.connectors[0]!,
              index: 9,
              kind: "end" as const,
              point: [duct.id * 100, 0, 0],
              facing: [0, 1, 0],
              shape: "round" as const,
              diameterIn: 8,
              flowCfm: 0,
              peer: { kind: "vacant" as const },
            },
          ],
        },
  ),
  systems: snapshot.systems.map((system) => ({ ...system, isWellConnected: true })),
  issues: [3, 5].map((id) => ({
    id: endOf(id),
    kind: "open-end" as const,
    elementId: id,
    connector: 9,
    note: "end 9 is open",
    groupId: "g1",
  })),
};

const healReply = (
  { groups }: DuctsHeal.Req.Request,
  previewOnly: boolean,
): DuctsHeal.Res.Response => {
  const outcome = previewOnly ? "planned" : "healed";
  const count = groups.flatMap(({ items }) => items).length;
  return {
    previewOnly,
    groups: groups.map(({ group, items }) => ({
      group,
      outcome,
      systemsBefore: [],
      systemsAfter: [],
      items: items.map(({ key, kind }) => ({ key, kind, outcome, created: [], replaced: [] })),
    })),
    counts: { planned: previewOnly ? count : 0, healed: previewOnly ? 0 : count, refused: 0 },
  };
};

type Verdict = "ignore" | "capped";
const verdict = (value: Verdict) => [
  {
    path: ["assumptions", endOf(3), "edit"],
    value: { value: { kind: "verdict", verdict: value } },
  },
];

async function writeHeal(typed: Verdict | null, proposed: Verdict | null) {
  const world = fanWorld();
  const sent: string[][] = [];
  const host = await bootFans({
    ...world,
    exchange: (session, request) => {
      const { requestId, key, body, target } = JSON.parse(request.body || "{}");
      if (key === "ducts.snapshot.roster" || key === "ducts.snapshot.walk")
        return jsonReply({
          requestId,
          key,
          verdict: "ok",
          touched: { kind: "none" },
          ranOn: target,
          result: network,
        });
      if (key === "ducts.heal.preview")
        return jsonReply({
          requestId,
          key,
          verdict: "ok",
          touched: { kind: "none" },
          ranOn: target,
          result: healReply(body, true),
        });
      if (key === "ducts.heal") {
        sent.push(
          (body as DuctsHeal.Req.Request).groups.flatMap(({ items }) =>
            items.map(({ end }) => end),
          ),
        );
        return jsonReply({
          requestId,
          key,
          verdict: "ok",
          touched: wrote(["Heal"], { added: [1] }),
          ranOn: target,
          result: healReply(body, false),
        });
      }
      return world.exchange(session, request);
    },
  });
  try {
    await host.stage(
      "Scope",
      [
        {
          path: ["writeIntent", "edit"],
          value: { value: { groups: [subjectCode({ keyKind: "group", key: "g1" })] } },
        },
      ],
      "duct-systems",
    );
    if (typed !== null) await host.stage("Rule open end", verdict(typed), "duct-systems");
    if (proposed !== null) {
      const staged = await host.peaStages("Propose ruling", verdict(proposed), "duct-systems");
      expect(staged.status, staged.text).toBe(200);
    }
    const before = (await host.doc("duct-systems")).assumptions[endOf(3)];
    const runHeal = async () => {
      const work = {
        key: bindWork("duct-systems", DOC_KEY),
        revision: (await host.work("duct-systems")).revision,
      };
      const plan = await host.act("ducts.plan-heal", { work });
      const write = await host.act("ducts.apply-heal", {
        work,
        ...(plan.state === "succeeded" && { previewRef: plan.id }),
      });
      return { plan, write };
    };
    const first = await runHeal();
    const firstSent = [...sent];
    const afterRefusal = (await host.doc("duct-systems")).assumptions[endOf(3)];
    let afterReject: Awaited<ReturnType<typeof runHeal>> | null = null;
    if (proposed !== null) {
      expect(
        await host.edit(
          "person",
          [
            {
              target: {
                at: "cell",
                product: "duct-systems",
                cell: "assumptions",
                subject: endOf(3),
              },
              review: "reject",
            },
          ],
          "Reject ruling",
          "duct-systems",
        ),
      ).toMatchObject({ ok: true });
      afterReject = await runHeal();
    }
    return {
      firstSent,
      sent,
      plan: { state: first.plan.state, error: first.plan.error },
      write: { state: first.write.state, error: first.write.error },
      afterReject: afterReject && {
        state: afterReject.write.state,
        error: afterReject.write.error,
      },
      cell: before,
      afterRefusal,
    };
  } finally {
    await host.close();
  }
}

test("a typed ignore ruling drops that open end from what ducts.apply-heal sends", async () => {
  const [none, typed] = [await writeHeal(null, null), await writeHeal("ignore", null)];
  expect(none.sent, JSON.stringify(none, null, 2)).toEqual([["3:9", "5:9"]]);
  expect(typed.sent, JSON.stringify(typed, null, 2)).toEqual([["5:9"]]);
});

test("Pea's unreviewed verdict over a typed ignore ruling stops ducts.apply-heal, keeps both, and rejecting sends only the unignored open end", async () => {
  const typed = await writeHeal("ignore", null);
  const covered = await writeHeal("ignore", "capped");
  const shown = JSON.stringify({ typed, covered }, null, 2);
  expect(typed.sent, shown).toEqual([["5:9"]]);
  expect(covered.cell, shown).toMatchObject({
    edit: { value: { kind: "verdict", verdict: "ignore" }, by: "human" },
    suggestion: { value: { kind: "verdict", verdict: "capped" }, by: "pea" },
  });
  expect(covered.cell?.suggestion?.acceptedBy, shown).toBeUndefined();
  expect(covered.write, shown).toMatchObject({
    state: "refused",
    error: expect.stringContaining("work.suggestions-waiting"),
  });
  expect(covered.firstSent, shown).toEqual([]);
  expect(covered.afterRefusal, shown).toMatchObject({
    edit: { value: { kind: "verdict", verdict: "ignore" }, by: "human" },
    suggestion: { value: { kind: "verdict", verdict: "capped" }, by: "pea" },
  });
  expect(covered.afterReject, shown).toMatchObject({ state: "succeeded" });
  expect(covered.sent, shown).toEqual(typed.sent);
});
