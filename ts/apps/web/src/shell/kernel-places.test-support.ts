import type { PlaceAct, Place } from "@pe/agent-contracts";
import type { peClient } from "#/host/pe-client";
import { shellReadings, type Readings } from "#/host/resource-stream";
import { createShellKernel } from "#/shell/kernel";
import { basis } from "@pe/runtime/basis";
import { applyPlaceIntent } from "../../../host/src/shell-place-intent";
import {
  shellDomains,
  type ShellVector,
} from "../../../../packages/agent-contracts/src/shell-state.ts";

export function hostList() {
  let documents: readonly string[] = [];
  let tabs: readonly Place[] = [];
  let sequence = 0;
  let threadRevision = 0;
  let threadIds = ["T", "U"];
  const bases = (): ShellVector => ({
    Machine: basis(1, 0, 0),
    Inventory: basis(1, 0, 0),
    Places: basis(1, 0, sequence),
    Work: basis(1, 0, 0),
    Runs: basis(1, 0, 0),
    Threads: basis(1, 0, threadRevision),
  });
  const full = () => {
    const vector = bases();
    return {
      kind: "full",
      sequence,
      frames: shellDomains.map((domain) => ({
        domain,
        basis: vector[domain],
        vector,
        outcome: {
          kind: "success",
          value:
            domain === "Places"
              ? { places: tabs }
              : domain === "Threads"
                ? { directory: threadIds.map((id) => ({ id })) }
                : null,
        },
      })),
    };
  };
  const followers = new Set<Parameters<Readings["subscribe"]>[1]>();
  const emit = () =>
    followers.forEach((accept) => accept({ kind: "snapshot", key: "shell", value: full() }));
  const client = {
    call: async (door: string, input: any) => {
      if (door !== "places.put") throw Error(door);
      const result = applyPlaceIntent(tabs, input.body, [], documents);
      if (result.kind === "refused") return result;
      const { places: next, ...receipt } = result;
      if (next !== tabs) {
        tabs = next;
        sequence++;
        emit();
      }
      return { ...receipt, bases: bases() };
    },
  } as typeof peClient;
  const stream: Readings = {
    subscribe: (_request, accept) => {
      followers.add(accept);
      accept({ kind: "snapshot", key: "shell", value: full() });
      return () => {
        followers.delete(accept);
      };
    },
    dirty: () => {},
  };
  return {
    client,
    stream,
    readings: shellReadings(stream),
    sendPlace: (body: PlaceAct) => client.call("places.put", { body }),
    read: () => tabs,
    seed: (next: Place[]) => {
      tabs = next;
      sequence++;
      emit();
    },
    seedDocuments(keys: readonly string[]) {
      documents = keys;
    },
    seedThreads(ids: string[]) {
      threadIds = ids;
      threadRevision = ++sequence;
      emit();
    },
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
