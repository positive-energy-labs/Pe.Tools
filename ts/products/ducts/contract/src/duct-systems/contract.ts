import { fanRoster, networkCalcs } from "../fans/product.ts";
import {
  ductsNetworkArgs,
  ductsOverviewData,
  ductsNetworkData,
  ductsPricingData,
  ductsRosterArgs,
  ductsRosterData,
  roomTerminalsData,
} from "./ducts-read.ts";
import { contract } from "@pe/host-contracts/agent/handle";
import { fanScopeSchema } from "../fan-scope.neutral.ts";
const scopedNetworkArgs = ductsNetworkArgs.extend({ fan: fanScopeSchema.nullable().optional() });

export const roster = contract("ducts.roster", {
  input: ductsRosterArgs,
  data: ductsRosterData,
  uses: ["ducts.snapshot.roster", "revit.context.document-changes"],
  keyedBy: { rows: { kind: "system-name" } },
});
export const overview = contract("ducts.overview", {
  input: ductsRosterArgs,
  data: ductsOverviewData,
  uses: [roster],
  keyedBy: roster.keyedBy,
});
export const network = contract("ducts.network", {
  input: scopedNetworkArgs,
  data: ductsNetworkData,
  uses: [roster, fanRoster, "ducts.snapshot.walk"],
  keyedBy: {
    nodes: { kind: "UniqueId" },
    segments: { kind: "UniqueId" },
    groups: { kind: "group" },
    systems: { kind: "system-name" },
  },
});
export const pricing = contract("ducts.pricing", {
  input: scopedNetworkArgs,
  data: ductsPricingData,
  uses: [network, roster, fanRoster, networkCalcs, "ducts.tables"],
});
export const roomTerminals = contract("ducts.room-terminals", {
  input: ductsRosterArgs,
  data: roomTerminalsData,
  uses: [roster, "ducts.snapshot.walk", "rooms.roster", "rooms.snapshot"],
});
