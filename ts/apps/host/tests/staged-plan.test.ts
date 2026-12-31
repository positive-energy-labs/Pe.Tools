import { DatabaseSync } from "node:sqlite";
import { bindWork, familyCellKey } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { converted } from "../../../packages/host-core/tests/j11-fixtures.ts";
import { DOC_KEY, jsonReply } from "./action-host.ts";
import { bootFans, fanWorld } from "./fans-put-back-world.ts";
import { writeState, wrote } from "./write-record.ts";
import { CATEGORY, familiesHost, readFamilies, SUPPLY, TYPE } from "./families-model.ts";
import { settle } from "./effect-test.ts";

const placement = "placement";
const draft = { kind: placement, payload: { level: "Level 1" } };
const pinned = (planId: string) => ({ kind: placement, planId });
const world = () => {
  const base = fanWorld();
  const outcome = converted(DOC_KEY);
  const live = {
    generation: outcome.generation,
    digest: "initial",
    x: 0,
    missing: false,
    badProof: false,
  };
  const builds: unknown[] = [];
  const open = (root?: string) =>
    bootFans(
      {
        ...base,
        exchange: (session, sent) => {
          const { key, body, requestId, target } = JSON.parse(sent.body || "{}");
          if (!key?.startsWith("placement.")) return base.exchange(session, sent);
          const members = live.missing
            ? []
            : [{ uniqueId: "OST_PlaceHolderDucts-1", geometry: [live.x, 1, 1, 2, 2, 2] }];
          const proof = {
            documentKey: DOC_KEY,
            generation: live.generation,
            digest: live.digest,
            members,
          };
          const write = key !== "placement.inspect";
          const solve = body.action === "solve";
          if (key === "placement.build") builds.push(body);
          const result =
            key !== "placement.build"
              ? proof
              : solve
                ? {
                    ...outcome,
                    state: "drafted",
                    action: "solve",
                    replaceable: false,
                    draftRetained: true,
                    placedElementIds: [],
                    placedUniqueIds: [],
                    checkedGeneration: body.expectedGeneration ?? null,
                    generation: live.generation,
                  }
                : {
                    ...outcome,
                    state: "kept",
                    mode: "automatic",
                    kept: true,
                    replaceable: false,
                    jointsVerified: !live.badProof,
                  };
          const before = target.changeRevision;
          const after = writeState(before + (write ? 1 : 0));
          return jsonReply({
            requestId,
            key,
            verdict: "ok",
            ranOn: target,
            result,
            touched: write
              ? wrote(["Placement"], { added: [321, 322] }, { before: writeState(before), after })
              : { kind: "none" },
            nativeEvidence: {
              documentKey: DOC_KEY,
              revision: after.basis.revision,
              after: after.basis,
            },
          });
        },
      },
      undefined,
      root,
    );
  return { live, builds, open };
};
test("Solve, drag OST_PlaceHolderDucts, review the new geometry and commit exactly once with KeepProof", async () => {
  const { live, builds, open } = world();
  const host = await open();
  try {
    const first = await host.act("work.stagePlan", {
      kind: placement,
      payload: { ...draft.payload, intentJson: "{}" },
    });
    expect(first, first.error).toMatchObject({ state: "succeeded" });
    await host.documentChanged(3);
    live.x = 4;
    live.digest = "dragged";
    const change = await host.act("work.updatePlan", pinned(first.id));
    expect(change, change.error).toMatchObject({ state: "succeeded" });
    const plan = (await host.receipts("work.updatePlan"))[0]?.stagedPlan;
    expect(plan).toMatchObject({
      state: "staged",
      changeRevision: 3,
      keepProof: { digest: "dragged", members: [{ geometry: [4, 1, 1, 2, 2, 2] }] },
    });
    const write = await host.act("work.commitPlan", pinned(change.id));
    expect(write, write.error).toMatchObject({
      state: "succeeded",
      result: { state: "kept", jointsVerified: true, clearanceVerified: true },
    });
    expect(await host.replay(write.id, "work.commitPlan", pinned(change.id))).toEqual(write);
    expect(builds[1]).toMatchObject({
      expectedGeneration: live.generation,
      expectedDraftDigest: "dragged",
      action: "convert",
      mode: "automatic",
    });
    expect((await host.receipts("work.updatePlan"))[0]?.stagedPlan).toMatchObject({
      state: "committed",
      settlement: { id: write.id },
    });
    expect((await host.act("work.commitPlan", pinned(change.id))).state).toBe("refused");
    expect(builds).toHaveLength(2);
  } finally {
    await host.close();
  }
});
test("A pinned re-solve checks the prior generation and stages only its successor", async () => {
  const { live, builds, open } = world();
  const host = await open();
  try {
    const expectedGeneration = crypto.randomUUID();
    const res = await host.act("work.stagePlan", {
      kind: placement,
      payload: { ...draft.payload, expectedGeneration, intentJson: "{}" },
    });
    expect(res, res.error).toMatchObject({
      state: "succeeded",
      result: { generation: live.generation },
    });
    expect(builds).toMatchObject([{ action: "solve", expectedGeneration }]);
    expect(live.generation).not.toBe(expectedGeneration);
    expect((await host.receipts("work.stagePlan"))[0]?.stagedPlan?.keepProof?.generation).toBe(
      live.generation,
    );
  } finally {
    await host.close();
  }
});
test("blank intent or pin never reaches the SDK, and a canonical pin can be reviewed", async () => {
  const { live, builds, open } = world();
  const host = await open();
  try {
    for (const bad of [{ intentJson: " " }, { expectedGeneration: " " }])
      expect(
        (
          await host.act("work.stagePlan", {
            kind: placement,
            payload: { ...draft.payload, ...bad },
          })
        ).state,
      ).toBe("refused");
    const pin = await host.act("work.stagePlan", {
      kind: placement,
      payload: { ...draft.payload, expectedGeneration: " " + live.generation!.toUpperCase() + " " },
    });
    expect(pin.state, pin.error).toBe("succeeded");
    expect(builds).toEqual([]);
  } finally {
    await host.close();
  }
});
test.each(["reopened", "tampered", "joints", "geometry"])(
  "refuses a %s placement plan without a false commit",
  async (state) => {
    const { live, builds, open } = world();
    const host = await open();
    try {
      const first = await host.act("work.stagePlan", draft);
      expect(first.state, first.error).toBe("succeeded");
      if (state === "reopened") await host.reopenDocument("33", 1);
      if (state === "geometry") live.x = 8;
      if (state === "joints") live.badProof = true;
      if (state === "tampered") {
        using db = new DatabaseSync(host.dbPath);
        db.prepare(
          "UPDATE command SET receipt_json=json_set(receipt_json,'$.stagedPlan.payload.level','Level 2') WHERE id=?",
        ).run(first.id);
      }
      const write = await host.act("work.commitPlan", pinned(first.id));
      expect(write.state, write.error).not.toBe("succeeded");
      expect(builds).toHaveLength(state === "joints" ? 1 : 0);
      expect((await host.receipts("work.stagePlan"))[0]?.stagedPlan?.state).not.toBe("committed");
    } finally {
      await host.close();
    }
  },
);
test("an external document change refuses a stale commitment before dispatch", async () => {
  const { builds, open } = world();
  const host = await open();
  try {
    const first = await host.act("work.stagePlan", draft);
    expect(first, first.error).toMatchObject({ state: "succeeded" });
    await host.documentChanged(2);
    expect((await host.act("work.commitPlan", pinned(first.id))).error).toContain(
      "changed from revision",
    );
    expect(builds).toEqual([]);
  } finally {
    await host.close();
  }
});
test.each(["intact", "missing", "edited", "replaced", "discard"] as const)(
  "reopen pe.db after a disconnect and recheck %s draft",
  async (state) => {
    const { live, builds, open } = world();
    const host = await open();
    const first = await host.act("work.stagePlan", draft);
    await host.close();
    expect(first, first.error).toMatchObject({ state: "succeeded" });
    const next = await open(host.root);
    try {
      expect((await next.receipts("work.stagePlan"))[0]?.stagedPlan).toMatchObject({
        planId: first.id,
        state: "staged",
      });
      live.missing = state === "missing";
      if (state === "edited") live.digest = "changed";
      if (state === "replaced") live.generation = crypto.randomUUID();
      const write = await next.act(
        state === "discard" ? "work.discardPlan" : "work.commitPlan",
        pinned(first.id),
      );
      const status =
        state === "intact" ? "committed" : state === "discard" ? "discarded" : "invalidated";
      expect((await next.receipts("work.stagePlan"))[0]?.stagedPlan, write.error).toMatchObject({
        state: status,
      });
      expect(builds.length).toBe(state === "intact" ? 1 : 0);
    } finally {
      await next.close();
    }
  },
);
test.each(["intact", "stale", "discard", "restart"])(
  "families.apply checks the reviewed diff from Work (%s)",
  async (state) => {
    const w = await familiesHost(state === "restart" ? { transport: (base) => base } : {});
    await w.host.stage("families", [
      {
        path: ["scope", "edit"],
        value: {
          value: { categoryNames: [CATEGORY], familyNames: [], placementScope: "AllLoaded" },
        },
      },
    ]);
    await readFamilies(w);
    const cell = familyCellKey({ familyName: SUPPLY, typeName: TYPE, parameter: "Model" });
    await w.host.stage("families", [
      {
        path: ["cells", cell, "edit"],
        value: { value: { value: "SD-30", storageType: "String" } },
      },
    ]);
    const kind = "families-apply";
    const first = await w.host.act("work.stagePlan", {
      kind,
      payload: { work: await w.host.work("families") },
    });
    expect(first, first.error).toMatchObject({ state: "succeeded" });
    const read = async () => (await settle(w.host.journal.read({ id: first.id })))[0]?.stagedPlan;
    expect(JSON.stringify((await read())?.diff)).toContain(SUPPLY);
    if (state === "restart") {
      await w.host.close();
      const next = await familiesHost({ isolatedRoot: w.host.isolatedRoot });
      const saved = (await settle(next.host.journal.read({ id: first.id })))[0]?.stagedPlan;
      expect(saved).toMatchObject({ state: "staged", kind, planId: first.id });
      const retry = await next.host.act("work.commitPlan", { kind, planId: first.id });
      expect(retry.error).toContain("Host restarted");
      expect(next.applied).toEqual([]);
      return;
    }
    if (state === "stale") await w.host.emitDocumentChanged(2);
    const write = await w.host.act(state === "discard" ? "work.discardPlan" : "work.commitPlan", {
      kind,
      planId: first.id,
    });
    if (state !== "intact") {
      expect(w.held[SUPPLY]!.Model).not.toBe("SD-30");
      if (state === "stale") expect(write.error).toContain("changed from revision");
      else expect((await read())?.state).toBe("discarded");
      return;
    }
    expect(write, write.error).toMatchObject({ state: "succeeded" });
    expect(w.held[SUPPLY]!.Model).toBe("SD-30");
    expect((await read())?.state).toBe("committed");
  },
);
import { network, healReply } from "./heal-network.ts";
test.each(["intact", "stale", "incomplete", "restart"])(
  "ducts.heal verifies the reviewed repair groups through Work (%s)",
  async (state) => {
    const writes: unknown[] = [];
    const base = fanWorld();
    const connected: typeof base = {
      ...base,
      exchange: (session, sent) => {
        const { key, body, requestId, target } = JSON.parse(sent.body || "{}");
        const heal = key === "ducts.heal";
        if (!heal && !key?.startsWith("ducts.snapshot.")) return base.exchange(session, sent);
        if (heal) writes.push(body);
        return jsonReply({
          key,
          requestId,
          verdict: "ok",
          ranOn: target,
          touched: heal ? wrote(["Heal"], { added: [1] }) : { kind: "none" },
          result: heal ? healReply(state === "incomplete" ? { groups: [] } : body, false) : network,
        });
      },
    };
    let host = await bootFans(connected);
    try {
      await host.stage(
        "Scope",
        [{ path: ["writeIntent", "edit"], value: { value: { groups: ["group:g1"] } } }],
        "duct-systems",
      );
      const work = {
        key: bindWork("duct-systems", DOC_KEY),
        revision: (await host.work("duct-systems")).revision,
      };
      const kind = "ducts-heal";
      const first = await host.act("work.stagePlan", { kind, payload: { work } });
      expect(first, first.error).toMatchObject({ state: "succeeded" });
      const plan = (await host.receipts("work.stagePlan"))[0]?.stagedPlan;
      expect(plan).toMatchObject({ kind, planId: first.id, state: "staged" });
      if (state === "restart") {
        await host.close();
        host = await bootFans(connected, undefined, host.root);
        expect((await host.receipts("work.stagePlan"))[0]?.stagedPlan).toEqual(plan);
        const retry = await host.act("work.commitPlan", { kind, planId: first.id });
        expect(retry.error).toContain("Host restarted");
        expect(writes).toEqual([]);
        return;
      }
      if (state === "stale") await host.documentChanged(2);
      const write = await host.act("work.commitPlan", { kind, planId: first.id });
      if (state === "stale") {
        expect(write.error).toContain("changed from revision");
        expect(writes).toEqual([]);
        return;
      }
      if (state === "incomplete") {
        expect(write.state).toBe("incomplete");
        expect((await host.receipts("work.stagePlan"))[0]?.stagedPlan?.state).toBe("invalidated");
        return;
      }
      expect(write, write.error).toMatchObject({ state: "succeeded" });
      expect(writes).toEqual([plan?.payload]);
      expect((await host.receipts("work.stagePlan"))[0]?.stagedPlan?.state).toBe("committed");
    } finally {
      await host.close();
    }
  },
);
test.each(["assigned", "refused"] as const)(
  "ducts.assign-fan verifies Revit's outcome before settling the staged plan (%s)",
  async (outcome) => {
    const reason = "SA 1 already has base equipment (AHU-1)";
    const base = fanWorld();
    const host = await bootFans({
      ...base,
      exchange: (session, sent) => {
        const { key, body, requestId, target } = JSON.parse(sent.body || "{}");
        const assign = key === "ducts.assign-fan";
        if (!assign && !key?.startsWith("ducts.snapshot.")) return base.exchange(session, sent);
        return jsonReply({
          key,
          requestId,
          verdict: "ok",
          ranOn: target,
          touched: assign ? wrote(["Assign"], { modified: [100] }) : { kind: "none" },
          result: assign
            ? {
                previewOnly: false,
                systemId: body.systemId,
                unitId: body.unitId,
                outcome,
                ...(outcome === "refused" ? { reason } : {}),
              }
            : network,
        });
      },
    });
    try {
      await host.stage(
        "Scope",
        [
          {
            path: ["writeIntent", "edit"],
            value: { value: { fan: { unitId: 100, systemId: 900 } } },
          },
        ],
        "duct-systems",
      );
      const work = {
        key: bindWork("duct-systems", DOC_KEY),
        revision: (await host.work("duct-systems")).revision,
      };
      const kind = "ducts-apply-assign-fan";
      const first = await host.act("work.stagePlan", { kind, payload: { work } });
      expect(first, first.error).toMatchObject({ state: "succeeded" });
      const write = await host.act("work.commitPlan", { kind, planId: first.id });
      const plan = (await host.receipts("work.stagePlan"))[0]?.stagedPlan;
      if (outcome === "refused") {
        expect(write.state).toBe("incomplete");
        expect(write.error).toContain(reason);
        expect(plan?.state).toBe("invalidated");
        return;
      }
      expect(write, write.error).toMatchObject({ state: "succeeded" });
      expect(plan?.state).toBe("committed");
    } finally {
      await host.close();
    }
  },
);
