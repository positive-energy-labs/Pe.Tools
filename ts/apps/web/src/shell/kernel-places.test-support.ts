import type { DocumentKey, PlaceAct } from "@pe/agent-contracts";
import type { peClient } from "#/host/pe-client";
import { shellReadings } from "#/host/resource-stream";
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
