import type { DuctsApply } from "@pe/host-contracts/generated";
import { regionCode } from "@pe/rooms-contract/product";
import { Effect } from "effect";
import { settle } from "./effect-test.ts";
import { DOC_KEY, jsonReply, type ExchangeFn, type TestWireReply } from "./action-host.ts";
import { bootFans, fanWorld } from "./fans-put-back-world.ts";
import { bootRooms } from "./rooms-house-world.ts";

export const KITCHEN = "11111111-1111-4111-8111-111111111111-00000001";
export const HALL = "22222222-2222-4222-8222-222222222222-00000002";
export const BOTH = [regionCode(HALL), regionCode(KITCHEN)].sort();
export type Region = { uniqueId: string; name: string };
type FanWrite = DuctsApply.Res.Response["writes"][number];

export async function bootNames(webRoot?: string) {
  let tracked = [KITCHEN];
  const host = await bootRooms({
    ...(webRoot && { webRoot }),
    plans: [
      {
        view: "plan-1",
        level: "Level 1",
        name: "Level 1",
        rooms: ["Kitchen", "Hall"],
        ids: { Kitchen: KITCHEN, Hall: HALL },
      },
    ],
    native: {
      "rooms.roster": () => ({
        trackedRegionIds: tracked,
        levels: [
          {
            name: "Level 1",
            elevation: 0,
            views: [{ uniqueId: "plan-1", name: "Level 1", type: "FloorPlan" }],
          },
        ],
      }),
      "takeoffs.record-replacements": () => ({}),
      "rooms.write": ({ regions }: { regions: Region[] }) => ({
        cells: regions.map(({ uniqueId, name }) => ({ uniqueId, field: "name", value: name })),
      }),
    },
  });
  await host.stage("rooms", [
    { path: ["name", regionCode(KITCHEN), "edit"], value: { value: "Kitchen 1" } },
    { path: ["name", regionCode(HALL), "edit"], value: { value: "Hall 1" } },
  ]);
  return {
    ...host,
    hallReturns: async () => {
      tracked = [KITCHEN, HALL];
      await host.documentChanged(2);
    },
    receipts: async (key: string) =>
      (await settle(host.journal.read({ document: DOC_KEY }))).filter((row) => row.key === key),
    cellsOf: async (id: string) => {
      const row = await settle(host.journal.wait(id));
      if (row.state !== "succeeded") throw Error(JSON.stringify(row));
      return (row.result as { writes: Region[] }).writes.map(({ uniqueId }) => uniqueId);
    },
    written: () =>
      host.asked
        .filter(({ key }) => key === "rooms.write")
        .map(({ body }) => (body as { regions: Region[] }).regions.map((row) => row.uniqueId)),
    staged: async () =>
      Object.entries((await host.doc("rooms")).name ?? {})
        .filter(([, cell]) => (cell as { edit?: unknown }).edit)
        .map(([code]) => code)
        .sort(),
  };
}

export async function bootFanPreview(webRoot?: string) {
  const base = fanWorld();
  let drop = 0.05;
  const rewriteWalk = (response: TestWireReply): TestWireReply => {
    const payload = JSON.parse(new TextDecoder().decode(response.body));
    payload.result = {
      ...payload.result,
      nodes: payload.result.nodes.map((node: { id: number }) =>
        node.id === 4 ? { ...node, terminalDrop: { writable: true, catalogDropInWg: drop } } : node,
      ),
    };
    return jsonReply(payload, response.status);
  };
  const exchange: ExchangeFn = (session, sent) => {
    const { key } = JSON.parse(sent.body || "{}");
    const reply = base.exchange(session, sent);
    if (key !== "ducts.snapshot.walk" && key !== "ducts.snapshot.roster") return reply;
    return Effect.isEffect(reply) ? Effect.map(reply, rewriteWalk) : rewriteWalk(reply);
  };
  const host = await bootFans({ ...base, exchange }, webRoot);
  await host.stageFlow(120);
  return {
    ...host,
    held: base.held,
    changeDrop: async (next: number) => {
      drop = next;
      await host.documentChanged(2);
    },
    changeRevitFlow: async (cfm: number) => {
      base.held["equipment-flow"] = cfm;
      await host.documentChanged(2);
    },
    planWrites: async (id: string) => {
      const row = (await host.receipts("sheet.plan")).find((entry) => entry.id === id);
      if (!row || row.state !== "succeeded") throw Error(JSON.stringify(row));
      return (row.result as { value: { writes: FanWrite[] } }).value.writes.map(
        ({ kind, parameter, before, after }) => ({ kind, parameter, before, after }),
      );
    },
  };
}
