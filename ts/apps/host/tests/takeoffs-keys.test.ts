import { expect, test } from "vite-plus/test";
import { bootRooms } from "./rooms-house-world.ts";

const VIEW = "plan-1";
const MODEL = "C:/models/Hospital.rvt";
const NAMES = ["North", "South", "East"];

test("Takeoffs choices follow each region's UniqueId when Revit renumbers the regions, and the write sends the number Revit gives now", async () => {
  let numbers = [11, 12, 13];
  const sent: { zoneRegion?: number; items: { elementId: number; uniqueId: string }[] }[] = [];
  const region = (name: string, index: number) => ({
    elementId: numbers[index]!,
    typeName: "Zoning Region",
    view: "Level 1",
    viewUniqueId: VIEW,
    color: "10,20,30",
    sqft: 100 + index,
    uniqueId: `region-${name.toLowerCase()}`,
    blob: "",
    loops: [
      [
        [0, 0],
        [12, 0],
        [12, 8],
        [0, 8],
      ],
    ],
  });
  const listed = () => NAMES.map(region).filter(({ elementId }) => elementId > 0);
  const answer = (body: (typeof sent)[number]) => {
    sent.push(body);
    return { adopted: body.items.map(({ elementId, uniqueId }) => ({ elementId, uniqueId })) };
  };
  const host = await bootRooms({
    documentPath: MODEL,
    plans: [{ view: VIEW, level: "Level 1", name: "Level 1", rooms: [] }],
    native: {
      "takeoffs.candidates": () => ({ regions: listed() }),
      "takeoffs.snapshot": () => ({
        reading: { at: MODEL, version: null, observedAt: "2026-01-02T03:04:05.000Z" },
        snapshot: { status: { systems: [] }, zoneFrs: [], regionsByZone: {}, unreadable: [] },
      }),
      "takeoffs.record-replacements": () => ({ regions: null, registry: null }),
      "takeoffs.adopt": answer,
    },
  });
  const rows = async (): Promise<
    { key: string; uniqueId: string; elementId: number; checked: boolean; name: string }[]
  > => (await host.value("takeoffs.adoption", { views: [VIEW] })).rows;
  const previewRef = crypto.randomUUID();
  const plan = async (id: string) =>
    host.act("takeoffs.adopt.preview", { work: await host.work("takeoffs") }, id);
  try {
    const before = await rows();
    const south = before.find(({ uniqueId }) => uniqueId === "region-south")!;
    await host.stage("takeoffs", [
      { path: ["adopt", south.key, "edit"], value: { value: true } },
      { path: ["adoptName", south.key, "edit"], value: { value: "Guest wing" } },
      { path: ["adoptSystemTag", south.key, "edit"], value: { value: "S-2" } },
    ]);
    const chosen = { uniqueId: south.uniqueId, name: "Guest wing", systemTag: "S-2" };
    await host.stage("takeoffs", [
      {
        path: ["writeIntent", "takeoffs.adopt", "edit"],
        value: { value: { views: [{ view: VIEW, items: [{ ...chosen, elementId: 12 }] }] } },
      },
    ]);

    numbers = [12, 13, 11];
    const after = await rows();
    expect(after.map(({ uniqueId, key }) => [uniqueId, key])).toEqual(
      before.map(({ uniqueId, key }) => [uniqueId, key]),
    );
    expect(after.filter(({ checked }) => checked)).toEqual([
      expect.objectContaining({ uniqueId: "region-south", elementId: 13, name: "Guest wing" }),
    ]);

    expect(await plan(previewRef)).toMatchObject({ state: "succeeded" });
    expect(
      await host.act("takeoffs.adopt", { work: await host.work("takeoffs"), previewRef }),
    ).toMatchObject({ state: "succeeded" });
    expect(sent.map(({ items }) => items)).toEqual([[{ ...chosen, elementId: 13 }]]);

    numbers = [12, 0, 11];
    expect(await plan(crypto.randomUUID())).toMatchObject({
      error: expect.stringContaining("Guest wing is no longer a region on this plan"),
    });
    expect(sent).toHaveLength(1);
  } finally {
    await host.close();
  }
});
