import { afterEach, vi } from "vite-plus/test";
import { Places, places } from "./places";
import type { ThreadTab } from "@pe/agent-contracts";
import type { peClient } from "#/host/pe-client";
import type { Readings } from "#/host/resource-stream";
import { basis, compareBasis } from "@pe/runtime/basis";
import {
  shellDomains,
  type ShellVector,
} from "../../../../packages/agent-contracts/src/shell-state.ts";

export function hostList() {
  let tabs: ThreadTab[] = [];
  let sequence = 0;
  const bases = (): ShellVector => ({
    Machine: basis(1, 0, 0),
    Inventory: basis(1, 0, 0),
    Places: basis(1, 0, sequence),
    Attention: basis(1, 0, 0),
    Threads: basis(1, 0, 0),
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
          value: domain === "Places" ? { places: tabs, fields: {} } : null,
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
      if (compareBasis(input.body.reads.Places, bases().Places) !== 0)
        return { kind: "refused", reason: "stale-basis" };
      tabs = input.body.places;
      sequence++;
      emit();
      return { kind: "committed", bases: bases() };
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
    read: () => tabs,
    seed: (next: ThreadTab[]) => {
      tabs = next;
      sequence++;
      emit();
    },
  };
}
export const host = hostList();
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
});
export async function seedPlaces(tabs: ThreadTab[]) {
  stop?.();
  host.seed(tabs);
  const window = new Places(host.client, host.stream);
  vi.spyOn(places, "read").mockImplementation(window.read);
  vi.spyOn(places, "subscribe").mockImplementation(window.subscribe);
  vi.spyOn(places, "save").mockImplementation(window.save.bind(window));
  stop = window.subscribe(() => {});
  await Promise.resolve();
}
