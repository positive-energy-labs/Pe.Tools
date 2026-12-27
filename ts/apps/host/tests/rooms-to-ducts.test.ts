import { expect, test } from "vite-plus/test";
import { FAN_SCOPE, TERMINAL } from "./fans-put-back-world.ts";
import { bootRoomsToDucts, terminalCode } from "./rooms-to-ducts-world.ts";

const pair = [4, 6].map((id) => ({ terminal: terminalCode(id) }));
const revit = [
  [77, "revit"],
  [77, "revit"],
];

test("A room's accepted airflow prices its terminals in Ducts, and a revised load report flags it without changing it", async () => {
  const a = await bootRoomsToDucts();
  const only = async () => (await a.pricing()).roomTerminals[0]!;
  try {
    expect(await a.acceptAirflow(120)).toMatchObject({ state: "succeeded" });
    a.asked.length = 0;
    expect(await a.flows()).toEqual(revit);
    expect(a.asked).toEqual([]);

    const { rooms, reason, unplaced } = await a.offered();
    expect({ reason, unplaced }).toEqual({ reason: null, unplaced: [] });
    expect(rooms).toMatchObject([
      {
        label: "Kitchen",
        cfm: 120,
        recorded: false,
        terminals: pair.map(({ terminal }) => ({ terminal, share: 0.5, cfm: 60 })),
      },
    ]);
    expect(await a.assign(rooms[0]!, pair)).toMatchObject({ state: "succeeded" });
    const from = `rooms:${rooms[0]!.decision}`;
    await expect.poll(a.flows).toEqual([
      [60, from],
      [60, from],
    ]);
    expect((await a.offered()).rooms).toEqual([]);

    await a.report(140);
    await expect.poll(async () => (await only()).review).toBe("changed");
    expect(await only()).toMatchObject({
      cfm: 120,
      blocked: null,
      notes: [expect.stringContaining("Needs review")],
    });
    expect(await a.flows()).toEqual([
      [60, from],
      [60, from],
    ]);

    const shares = (first: number, second: number) => [
      { ...pair[0], share: first },
      { ...pair[1], share: second },
    ];
    await a.assign(await only(), shares(0.75, 0.25));
    await expect.poll(a.flows).toEqual([
      [90, from],
      [30, from],
    ]);
    await a.assign(await only(), shares(0.75, 0.5));
    await expect.poll(a.flows).toEqual([
      [null, null],
      [null, null],
    ]);
    const { survey, roomTerminals } = await a.pricing();
    expect(roomTerminals[0]!.blocked).toBe("the shares make 125%, not 100%");
    expect(
      survey.findings.filter(({ kind }) => kind === "no-flow").map(({ note }) => note),
    ).toEqual([4, 6].map(() => expect.stringContaining("Kitchen: the shares make 125%")));
  } finally {
    await a.close();
  }
});

test("A room's airflow is never written to Revit, so a terminal with no airflow parameter still lets the fan plan through", async () => {
  const a = await bootRoomsToDucts({ fan: true });
  const plan = async () => a.act("sheet.plan", { work: await a.work("fans") });
  const flow = async () => (await a.pricing()).survey.flows[4]!.cfm;
  try {
    await a.acceptAirflow(120);
    await a.assign({ room: (await a.kitchen()).subject, saw: [] }, [{ terminal: TERMINAL }]);
    await expect.poll(flow).toBe(120);
    await a.stage("fans", [{ path: ["writeIntent", "edit"], value: { value: FAN_SCOPE } }]);
    expect(await plan()).toMatchObject({ state: "succeeded", error: "" });
    expect(a.planned).toMatchObject([{ equipment: [{ id: 100 }], terminalFlows: [] }]);

    await a.stage("fans", [{ path: ["flows", TERMINAL, "edit"], value: { value: 45 } }]);
    expect(await flow()).toBe(45);
    expect(await plan()).toMatchObject({
      error: expect.stringContaining("no observed airflow parameter"),
    });
    expect(a.planned).toHaveLength(1);
  } finally {
    await a.close();
  }
});
