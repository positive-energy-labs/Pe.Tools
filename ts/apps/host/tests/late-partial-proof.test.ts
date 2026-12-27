import { familyCellKey } from "@pe/host-contracts/agent";
import { regionCode } from "@pe/rooms-contract/product";
import { lossyTransport } from "./late-reply.ts";
import { expect, test } from "vite-plus/test";
import { jsonReply } from "./action-host.ts";
import { settle } from "./effect-test.ts";
import { familiesHost, GRILLE, readFamilies, SUPPLY, TYPE } from "./families-model.ts";
import { bootFans, FAN, FAN_SCOPE, fanWorld, TERMINAL } from "./fans-put-back-world.ts";
import { bootRooms } from "./rooms-house-world.ts";

test("rooms.write partly refused, arriving late after a Host restart, empties only the written cell", async () => {
  const kitchen = "00000000-0000-0000-0000-000000000001-00000001";
  const hall = "00000000-0000-0000-0000-000000000002-00000002";
  const loss = lossyTransport("rooms.write");
  const open = (isolatedRoot?: string) =>
    bootRooms({
      ...(isolatedRoot && { isolatedRoot }),
      plans: [
        {
          view: "plan-1",
          level: "Level 1",
          name: "Level 1",
          rooms: ["Kitchen", "Hall"],
          ids: { Kitchen: kitchen, Hall: hall },
        },
      ],
      transport: loss.wrap,
      native: {
        "rooms.roster": () => ({
          trackedRegionIds: [kitchen, hall],
          levels: [
            {
              name: "Level 1",
              elevation: 0,
              views: [{ uniqueId: "plan-1", name: "Level 1", type: "FloorPlan" }],
            },
          ],
        }),
        "takeoffs.record-replacements": () => ({}),
        "rooms.write": ({ regions }: { regions: { uniqueId: string; name: string }[] }) => ({
          cells: regions
            .filter(({ uniqueId }) => uniqueId === kitchen)
            .map(({ uniqueId, name }) => ({ uniqueId, field: "name", value: name })),
        }),
      },
    });
  let host = await open();
  try {
    await host.stage("rooms", [
      { path: ["name", regionCode(kitchen), "edit"], value: { value: "Kitchen 1" } },
      { path: ["name", regionCode(hall), "edit"], value: { value: "Hall 1" } },
    ]);
    const work = await host.work("rooms");
    const plan = await host.act("sheet.plan", { work });
    expect(plan, plan.error).toMatchObject({ state: "succeeded" });
    const apply = await host.act("sheet.apply", { work, previewRef: plan.id });
    expect(apply, apply.error).toMatchObject({ state: "unknown" });

    const root = host.isolatedRoot;
    await host.close();
    host = await open(root);
    loss.prove();
    await settle(host.journal.reconcile());
    const settled = await settle(host.journal.wait(apply.id));
    expect(settled.steps[0]?.state).toBe("succeeded");
    const doc = await host.doc("rooms");
    expect(doc.name[regionCode(kitchen)]?.edit ?? null).toBeNull();
    expect(doc.name[regionCode(hall)]?.edit).toMatchObject({ value: "Hall 1" });
  } finally {
    await host.close();
  }
}, 60_000);

test("families.apply partly refused, arriving late after a Host restart, empties only the written cell", async () => {
  const supplyKey = familyCellKey({ familyName: SUPPLY, typeName: TYPE, parameter: "Model" });
  const grilleKey = familyCellKey({ familyName: GRILLE, typeName: TYPE, parameter: "Model" });
  const loss = lossyTransport("families.apply", undefined, 1);
  let world = await familiesHost({ transport: loss.wrap });
  try {
    world.failing.add(SUPPLY);
    await readFamilies(world);
    await world.host.stage("families", [
      {
        path: ["cells", supplyKey, "edit"],
        value: { value: { value: "SD-30", storageType: "String" } },
      },
      {
        path: ["cells", grilleKey, "edit"],
        value: { value: { value: "SD-30", storageType: "String" } },
      },
    ]);
    const preview = await world.run("families.apply.preview");
    expect(preview, preview.error).toMatchObject({ state: "succeeded" });
    const apply = await world.run("families.apply", { previewRef: preview.id });
    expect(apply, apply.error).toMatchObject({ state: "unknown" });

    const root = world.host.isolatedRoot;
    await world.host.close();
    world = await familiesHost({ isolatedRoot: root, transport: loss.wrap });
    loss.prove();
    await settle(world.host.journal.reconcile());
    const settled = await settle(world.host.journal.wait(apply.id));
    expect(settled.steps.map((s) => s.state)).toEqual(["succeeded", "succeeded"]);
    expect(settled.targets?.map((t) => t.state)).toEqual(["committed", "refused"]);
    const doc = await world.doc();
    expect(doc.cells[grilleKey]?.edit ?? null).toBeNull();
    expect(doc.cells[supplyKey]?.edit?.value).toEqual({ value: "SD-30", storageType: "String" });
  } finally {
    await world.host.close();
  }
}, 60_000);

test("ducts.apply partly refused, arriving late after a Host restart, empties only the written cell", async () => {
  const world = fanWorld();
  const loss = lossyTransport("ducts.apply", (reply) => {
    const body = JSON.parse(new TextDecoder().decode(reply.body));
    body.result.writes = body.result.writes.map((row: { kind: string; outcome: string }) =>
      row.kind === "terminal" ? { ...row, outcome: "refused" } : row,
    );
    return jsonReply(body, reply.status);
  });
  const revit = { ...world, exchange: loss.wrap(world.exchange) };
  let host = await bootFans(revit);
  try {
    await host.stage("Stage flow and drop", [
      { path: ["writeIntent", "edit"], value: { value: FAN_SCOPE } },
      { path: ["equipmentFlows", FAN, "edit"], value: { value: 120 } },
      { path: ["terminalDrops", TERMINAL, "edit"], value: { value: { inWg: 0.05 } } },
    ]);
    const plan = await host.plan();
    expect(plan, plan.error).toMatchObject({ state: "succeeded" });
    const apply = await host.act("sheet.apply", {
      ...(await host.workInput()),
      previewRef: plan.id,
    });
    expect(apply, apply.error).toMatchObject({ state: "unknown" });

    const root = host.root;
    await host.close();
    host = await bootFans(revit, undefined, root);
    loss.prove();
    await settle(host.journal.reconcile());
    const settled = await settle(host.journal.wait(apply.id));
    expect(settled.steps[0]?.state).toBe("succeeded");
    const doc = await host.doc();
    expect(doc.equipmentFlows[FAN]?.edit ?? null).toBeNull();
    expect(doc.terminalDrops[TERMINAL]?.edit).toMatchObject({ value: { inWg: 0.05 } });
  } finally {
    await host.close();
  }
}, 60_000);
