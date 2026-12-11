import { expect, test } from "vite-plus/test";
import { doorRefusals } from "./product-door.ts";
import {
  documentRecord,
  externalFile,
  machineFile,
  machineFileHandle,
  ownerBlob,
} from "./product-homes.ts";

const homes = {
  regions: documentRecord(ownerBlob("regionRecord")),
  traces: machineFile(machineFileHandle("runTraces")),
  r10: externalFile(".r10"),
};
const command = (writes: Record<string, readonly string[]>) =>
  ({
    homes,
    commands: { "proof.partition": { native: ["proof.roster", "proof.partition"], writes } },
  }) as never;
const declared = { "proof.partition": [homes.regions.key, homes.traces.key] };

test("a command whose writes equals its native operations' homes passes, and a non-native home is not checked", () => {
  expect(doorRefusals(command({ regions: [], traces: [], r10: [] }), declared)).toEqual([]);
});

test("a home a native operation writes and the command does not name is refused by command and home", () => {
  expect(doorRefusals(command({ regions: [] }), declared)).toEqual([
    `Command proof.partition: a native operation writes home ${homes.traces.key}, which its writes does not name`,
  ]);
});

test("a native home the command names and no native operation writes is refused", () => {
  expect(
    doorRefusals(command({ regions: [], traces: [] }), { "proof.partition": [homes.regions.key] }),
  ).toEqual([
    `Command proof.partition: its writes names home ${homes.traces.key}, which none of its native operations writes`,
  ]);
});

test("the sheet pair is checked as one command", () => {
  const sheet = {
    homes,
    commands: {},
    sheetWrites: { route: "proof", writes: {}, native: { apply: ["proof.write"] } },
  };
  expect(doorRefusals(sheet as never, { "proof.write": [homes.regions.key] })).toEqual([
    `Command sheet.apply on proof: a native operation writes home ${homes.regions.key}, which its writes does not name`,
  ]);
});
