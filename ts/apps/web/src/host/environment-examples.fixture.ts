import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { browserAddress } from "#/route/address-transport";
import type { Reading } from "@pe/agent-contracts";
import {
  CHAT_SEEDS,
  CHAT_SEED_THREADS,
  CHAT_SEED_THREAD_WORK,
} from "../chat/chat-examples.fixture";
import { MACHINE_SEEDS } from "../machine/open-examples";
export function environmentExample(name: string, slot: string): Reading<unknown> {
  if (slot === "machine") {
    const seed = Object.entries(MACHINE_SEEDS).find(([key]) => key === name)?.[1];
    // A chat fixture's composer reads the Machine its own seed was built on.
    const chat = Object.entries(CHAT_SEEDS).find(([key]) => key === name)?.[1].readings.machine;
    return (
      seed ??
      (chat
        ? { state: "ready", observation: chat }
        : { state: "failed", message: `Unknown fixture: ${name}` })
    );
  }
  const key = browserHasDocument() && browserAddress().pathname !== "/pea" ? "attach" : name;
  const seed = CHAT_SEEDS[key as keyof typeof CHAT_SEEDS];
  if (!seed) return { state: "failed", message: `Unknown fixture: ${name}` };
  const rows = CHAT_SEED_THREADS.map(({ id, ...row }) => ({
    ...row,
    ref: id,
    root: id,
    kind: "thread",
    archived: false,
    pinned: false,
    shelf: "active",
    autoSettle: true,
    phase: id === seed.work.ref && seed.work.delivery.busy ? "running" : "idle",
  }));
  if (slot === "agent-sessions") return { state: "ready", observation: rows };
  if (slot === "agent-session" || slot === `agent-session:${seed.work.ref}`)
    return { state: "ready", observation: seed.work };
  if (slot.startsWith("agent-session:")) {
    const row = rows.find(({ ref }) => slot === `agent-session:${ref}`);
    return row
      ? {
          state: "ready",
          observation: {
            ...seed.work,
            ref: row.ref,
            title: row.title,
            lineage: { root: row.ref },
            items: [],
            runs: [],
            delivery: { busy: false },
            usage: undefined,
          },
        }
      : { state: "failed", message: "No such fixture session" };
  }
  const value =
    slot === "threadWork"
      ? CHAT_SEED_THREAD_WORK
      : seed.readings[slot as keyof typeof seed.readings];
  return value === undefined ? { state: "absent" } : { state: "ready", observation: value };
}
