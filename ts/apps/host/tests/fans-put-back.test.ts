import type { WrittenFanValue } from "@pe/ducts-contract/fans/put-back";
import { expect, test } from "vite-plus/test";
import { bootFans, FAN, fanWorld } from "./fans-put-back-world.ts";

test("two written fan values: the untouched one goes back, the one changed by hand stays and both values come back", async () => {
  const world = fanWorld();
  const host = await bootFans(world);
  try {
    const receipt = await host.write(120);
    const values = await host.written();
    expect(values.map((row) => [row.receipt, row.value.kind, row.value.was.rawValue])).toEqual([
      [receipt, "equipment", "0.1"],
      [receipt, "equipment-flow", "80"],
    ]);
    const wroteStatic = world.held.equipment;
    world.held["equipment-flow"] = 95;

    const both = await host.putBack(values);
    expect(both.state, both.error).toBe("succeeded");
    expect(both.result.value.values).toMatchObject([
      { putBack: true, current: { rawValue: "0.1" } },
      { putBack: false, current: { rawValue: "95" } },
    ]);
    expect(values[1]!.value.wrote.rawValue).toBe("120");
    expect(wroteStatic).not.toBe(0.1);
    expect(world.held).toEqual({ equipment: 0.1, "equipment-flow": 95 });

    expect((await host.written()).map((row) => row.value.kind)).toEqual(["equipment-flow"]);
    const twice = await host.putBack([values[0]!]);
    expect(twice.error).toContain("already put back or written again");

    world.held["equipment-flow"] = 120;
    const later = await host.putBack([values[1]!]);
    expect(later.result.value.values).toMatchObject([
      { putBack: true, current: { rawValue: "80" } },
    ]);
    expect(await host.written()).toEqual([]);
  } finally {
    await host.close();
  }
});

test("a Fans value that writes nothing is named by its element and label", async () => {
  const host = await bootFans(fanWorld());
  try {
    await host.stageFlow(120);
    const target = { at: "cell" as const, product: "fans", cell: "componentDrops", subject: FAN };
    const staged = await host.edit("person", [{ target, value: { inWg: 0.2 } }], "Part drop");
    expect(staged).toMatchObject({ ok: true });
    const { error } = await host.plan();
    expect(error).toContain("write nothing to Revit from this fan: FC-1 · Part drop (staged, but");
    expect(error).not.toMatch(/UniqueId:|componentDrops/);
  } finally {
    await host.close();
  }
});

test("another computer lists nothing and says where the receipt is", async () => {
  const world = fanWorld();
  const writer = await bootFans(world);
  let values: WrittenFanValue[];
  try {
    await writer.write(120);
    values = await writer.written();
  } finally {
    await writer.close();
  }
  const other = await bootFans(world);
  try {
    expect(await other.written()).toEqual([]);
    const refused = await other.putBack([values[0]!]);
    expect(refused.error).toContain("Receipts stay on the computer that wrote them");
    expect(world.held["equipment-flow"]).toBe(120);
  } finally {
    await other.close();
  }
});
