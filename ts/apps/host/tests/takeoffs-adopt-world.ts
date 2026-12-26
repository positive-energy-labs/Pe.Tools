import { bootRooms } from "./rooms-house-world.ts";
const VIEW = "plan-1";
const MODEL = "C:/models/Hospital.rvt";
const REGION = {
  elementId: 11,
  typeName: "Region North",
  view: "Level 1",
  viewUniqueId: VIEW,
  color: "10,20,30",
  sqft: 100,
  uniqueId: "region-0",
  blob: "",
  loops: [
    [
      [0, 0],
      [12, 0],
      [12, 8],
      [0, 8],
    ],
  ],
};

export async function adoptionWorld() {
  const sent: { items: { name: string }[] }[] = [];
  const host = await bootRooms({
    documentPath: MODEL,
    plans: [{ view: VIEW, level: "Level 1", name: "Level 1", rooms: [] }],
    native: {
      "takeoffs.candidates": () => ({ regions: [REGION] }),
      "takeoffs.snapshot": () => ({
        reading: { at: MODEL, version: null, observedAt: "2026-01-02T03:04:05.000Z" },
        snapshot: { status: { systems: [] }, zoneFrs: [], regionsByZone: {}, unreadable: [] },
      }),
      "takeoffs.record-replacements": () => ({ regions: null, registry: null }),
      "takeoffs.adopt": (body: (typeof sent)[number]) => {
        sent.push(body);
        return { adopted: [{ elementId: 11, uniqueId: "region-0" }] };
      },
    },
  });
  const row = async () => (await host.value("takeoffs.adoption", { views: [VIEW] })).rows[0];
  const { key } = await row();
  return { host, row, key, sent, VIEW };
}
