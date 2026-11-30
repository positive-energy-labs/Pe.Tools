import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  keptStateKind,
  read,
  writeState,
  type StateRoot,
  type StateDirectory,
} from "@pe/host-contracts/kinds";
import type { DemandValue } from "../../../packages/runtime/src/demand.ts";
import type { HostInputContext } from "./input-context.ts";
import type { Caller, Pointer, Pointers } from "@pe/agent-contracts";

/**
 * The pointer surface (ADR 0030 rule 10), injected into the call route. Session
 * is bound by the host once the session roster is available.
 */
export interface ThreadPointers {
  read(threadId: string): Pointers;
  point(threadId: string, input: Omit<Pointer, "id" | "at">): Pointers;
  dismiss(threadId: string, id: string): Pointers;
}
export function threadPointerPort(inputs?: HostInputContext["Service"]) {
  const writable = () => {
    const denied = inputs?.check({ kind: "recording", verb: "write-metadata" });
    if (denied) throw denied;
  };
  let bound: ThreadPointers | null = null;
  const owner = () => {
    if (!bound) throw Error("Thread pointers are unavailable until the session roster has loaded.");
    return bound;
  };
  return {
    bind: (threads: ThreadPointers) => void (bound = threads),
    read: (threadId: string) => owner().read(threadId),
    point: (threadId: string, input: Omit<Pointer, "id" | "at">) => {
      writable();
      return owner().point(threadId, input);
    },
    dismiss: (threadId: string, id: string) => {
      writable();
      return owner().dismiss(threadId, id);
    },
  } satisfies ThreadPointers & { bind(threads: ThreadPointers): void };
}

/** Pea points in its own thread only; a person names the thread they are looking at. */
export function pointerThread(caller: Caller, named: string | undefined): string {
  if (caller.kind === "pea") return caller.thread;
  if (caller.kind === "human" && named) return named;
  throw Error("Pointers belong to a thread: name it, or call from Pea's thread.");
}

const pointer = z.object({
  id: z.string(),
  route: z.string(),
  target: z.union([z.string(), z.record(z.string(), z.string())]),
  label: z.string(),
  at: z.string(),
});

const pointerStore = keptStateKind({
  place: () => "Thread pointers",
  schema: z.record(z.string(), z.array(pointer)),
  segments: () => ["thread-pointers.json"],
});

// Read only the retained pointer records when the new store has never been written.
const previousPointers = keptStateKind({
  place: () => "Earlier thread pointers",
  schema: z.record(z.string(), z.object({ pointers: z.array(pointer) })),
  segments: () => ["session-metadata.json"],
});

export function openThreadPointers(
  root: StateRoot | StateDirectory,
  knownSession: (id: string) => boolean,
) {
  const file = pointerStore.in(root);
  const saved = read(file);
  const earlier = saved.kind === "missing" ? read(previousPointers.in(root)) : undefined;
  const rows = new Map(
    saved.kind === "ok"
      ? Object.entries(saved.value)
      : earlier?.kind === "ok"
        ? Object.entries(earlier.value).map(([id, { pointers }]) => [id, pointers] as const)
        : [],
  );
  const listeners = new Map<string, Set<(value: DemandValue<Pointers>) => void>>();
  const current = (threadId: string): Pointers => ({
    threadId,
    pointers: rows.get(threadId) ?? [],
  });
  const checked = (id: string) => {
    if (!knownSession(id)) throw Error("Unknown session");
    return current(id);
  };
  const set = (id: string, next: z.output<typeof pointer>[]) => {
    if (saved.kind === "kept" || earlier?.kind === "kept")
      throw Error("Thread pointers are unreadable. Their file was kept.");
    writeState(file, JSON.stringify(Object.fromEntries([...rows, [id, next]])));
    rows.set(id, next);
    const value = current(id);
    listeners.get(id)?.forEach((listener) => listener({ value }));
    return value;
  };
  return {
    read: checked,
    point(id: string, input: Omit<Pointer, "id" | "at">) {
      const value = checked(id);
      return value.pointers.some(
        ({ route, target, label }) =>
          route === input.route &&
          JSON.stringify(target) === JSON.stringify(input.target) &&
          label === input.label,
      )
        ? value
        : set(id, [
            ...value.pointers,
            { ...input, id: randomUUID(), at: new Date().toISOString() },
          ]);
    },
    dismiss(id: string, pointerId: string) {
      const value = checked(id);
      const next = value.pointers.filter(({ id }) => id !== pointerId);
      return next.length === value.pointers.length ? value : set(id, next);
    },
    observe(id: string, listener: (value: DemandValue<Pointers>) => void) {
      const watching = listeners.get(id) ?? new Set();
      watching.add(listener);
      listeners.set(id, watching);
      listener({ value: current(id) });
      return () => {
        watching.delete(listener);
        if (!watching.size) listeners.delete(id);
      };
    },
  };
}
