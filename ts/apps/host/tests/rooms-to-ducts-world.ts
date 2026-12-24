import { subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent";
import type {
  DuctsPricingData,
  RoomTerminals,
  roomTerminalsData,
} from "@pe/ducts-contract/duct-systems/ducts-read";
import type { DuctsApply } from "@pe/host-contracts/generated";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { factOf } from "../../../products/ducts/domain/src/snapshot.fixture.ts";
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { roomTerminalsKey } from "../../../products/ducts/domain/src/room-terminals.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { fanWalk } from "./fans-put-back-world.ts";
import { bootRooms, reportBytes, reportRow } from "./rooms-house-world.ts";

const element = (id: number) => `fixture-${id}`;
export const terminalCode = (id: number) =>
  subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(element(id)) });
const network = {
  ...snapshot,
  reach: { complete: true, uncoveredPeers: [] },
  nodes: snapshot.nodes.map((node) =>
    node.kind === "terminal"
      ? {
          ...node,
          point: [node.id, 5, 9],
          type: `Grille ${node.id}`,
          flowParameter: snapshot.slots.terminalFlow,
          facts: [factOf("flow", 77, { unit: "cfm" })],
        }
      : node,
  ),
};
export async function bootRoomsToDucts(
  options: { readonly webRoot?: string; readonly fan?: true } = {},
) {
  const model = options.fan ? fanWalk : network;
  const roster = { ...model, nodes: model.nodes.map((node) => ({ ...node, point: null })) };
  const planned: DuctsApply.Req.Request[] = [];
  const asked: string[] = [];
  const said = (key: string, answer: (request: any) => unknown) => (request: any) => {
    asked.push(key);
    return answer(request);
  };
  const host = await bootRooms({
    ...options,
    plans: [{ view: "plan-1", level: "Level 1", name: "Level 1", rooms: ["Kitchen", "Hall"] }],
    native: {
      "host.ops.catalog": () => ({ hostContractVersion: HOST_CONTRACT_VERSION, keys: [] }),
      "ducts.snapshot.roster": () => roster,
      "ducts.snapshot.walk": ({ selector }) =>
        selector.kind === "ids"
          ? {
              ...model,
              nodes: model.nodes.filter(({ id }) => selector.ids.includes(id)),
              segments: [],
            }
          : model,
      "ducts.tables": () => ({ folder: "/ashrae", tables: {}, missing: [], unsupported: {} }),
      "ducts.apply.plan": (request) => {
        planned.push(request);
        return {
          previewOnly: true,
          writes: [],
          counts: { planned: 0, written: 0, refused: 0, unchanged: 0 },
          storeRevision: 1,
        };
      },
      "rooms.snapshot": said("rooms.snapshot", () => ({
        levels: [],
        regions: ["Kitchen", "Hall"].map((name, index) => ({
          elementId: index + 1,
          uniqueId: `region-${name.toLowerCase()}`,
          view: "plan-1",
          level: "",
          role: "room",
          name,
          type: "",
          sqft: 180,
          outer: [
            [index * 16, 0],
            [index * 16 + 15, 0],
            [index * 16 + 15, 11],
            [index * 16, 11],
          ],
          holes: [],
          label: [index * 16 + 7, 5],
          runId: "run-1",
          touched: false,
          locked: false,
          stale: false,
        })),
      })),
    },
  });
  const path = join(host.isolatedRoot, "clinic.r10");
  const report = (cfm: number) =>
    writeFileSync(path, reportBytes([reportRow(1, "Kitchen", cfm, 90)]));
  const kitchen = async () => (await host.house()).rooms.find(({ name }) => name === "Kitchen")!;
  const pricing = (): Promise<DuctsPricingData> => host.value("ducts.pricing", { system: ["SA"] });
  return {
    ...host,
    asked,
    planned,
    kitchen,
    report,
    pricing,
    offered: (): Promise<z.output<typeof roomTerminalsData>> => host.value("ducts.room-terminals"),
    async flows() {
      const { survey } = await pricing();
      return [survey.flows[4], survey.flows[6]].map((flow) => [flow!.cfm, flow!.source]);
    },
    async acceptAirflow(cfm: number) {
      report(cfm);
      await host.chooseReport(path);
      const room = await kitchen();
      if (!room.parts.length)
        await host.act("rooms.match", {
          room: room.subject,
          parts: [{ id: 'name:["1"]' }],
          saw: room.matchSaw,
        });
      const { report: read } = await host.house();
      return host.act("rooms.accept-cfm", {
        room: room.subject,
        report: read.sha256,
        cfm,
        saw: (await kitchen()).cfmSaw,
      });
    },
    async assign(
      room: { readonly room: string; readonly saw: RoomTerminals["saw"] },
      parts: object[],
    ) {
      return host.act("decisions.record", {
        decision: {
          kind: "value",
          key: roomTerminalsKey(room.room),
          label: "Terminals of Kitchen",
          value: parts,
          why: "",
        },
        saw: room.saw,
      });
    },
  };
}
