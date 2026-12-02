import type { DocumentKey, PlaceAct, Place } from "@pe/agent-contracts";
import type { peClient } from "#/host/pe-client";
import { shellReadings } from "#/host/resource-stream";
import { createShellKernel } from "#/shell/kernel";
import { localPlaces } from "#/shell/local-places";

export function hostList() {
  let documents: readonly string[] = [];
  const local = localPlaces({ documents: () => documents as readonly DocumentKey[] });
  local.seedThreads(["T", "U"]);
  const client = {
    call: async (door: string, input: any) => {
      if (door !== "places.put") throw Error(door);
      return local.sendPlace(input.body);
    },
  } as typeof peClient;
  return {
    hostStart: local.hostStart,
    client,
    stream: local.stream,
    readings: shellReadings(local.stream),
    sendPlace: (body: PlaceAct) => client.call("places.put", { body }),
    read: local.read,
    seed: local.seed,
    seedDocuments(keys: readonly string[]) {
      documents = keys;
    },
    seedThreads: local.seedThreads,
  };
}
export const host = hostList();
export const shellTestPorts = { readings: host.readings, sendPlace: host.sendPlace };
export async function seedPlaces(tabs: Place[]) {
  host.seed(tabs);
  await Promise.resolve();
}

export function testShell(host: ReturnType<typeof hostList>, stream = host.stream) {
  const { root, frame } = createShellKernel({ sendPlace: host.sendPlace });
  return {
    root,
    frame,
    start: () => shellReadings(stream).subscribe(root.offer),
    read() {
      const snapshot = frame.read(frame.view());
      if (!snapshot) throw Error("Shell did not publish an initial view");
      return snapshot;
    },
  };
}
