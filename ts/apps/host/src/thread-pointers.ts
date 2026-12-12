import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { StateRoot, StateDirectory } from "@pe/host-contracts/storage-types";
import type { DemandValue } from "../../../packages/runtime/src/demand.ts";
import type { Caller, Pointer, Pointers } from "@pe/host-contracts/agent";
import { migrateKvRecord, readKvJson, stateScopeKey, updateKvJson } from "./pe-db-kv.ts";

/**
 * The pointer surface (ADR 0030 rule 10), injected into the call route. Session
 * is bound by the host once the session roster is available.
 */
export interface ThreadPointers {
  read(threadId: string): Pointers;
  point(threadId: string, input: Omit<Pointer, "id" | "at">): Pointers;
  dismiss(threadId: string, id: string): Pointers;
}
export type ThreadPointerPort = ReturnType<typeof threadPointerPort>;

export function threadPointerPort() {
  let bound: ThreadPointers | null = null;
  const owner = () => {
    if (!bound) throw Error("Thread pointers are unavailable until the session roster has loaded.");
    return bound;
  };
  return {
    bind: (threads: ThreadPointers) => void (bound = threads),
    read: (threadId: string) => owner().read(threadId),
    point: (threadId: string, input: Omit<Pointer, "id" | "at">) => owner().point(threadId, input),
    dismiss: (threadId: string, id: string) => owner().dismiss(threadId, id),
  } satisfies ThreadPointers & { bind(threads: ThreadPointers): void };
}

/** Pea points in its own thread only; a person names the thread they are looking at. */
export function pointerThread(caller: Caller, named: string | undefined): string {
  if (caller.kind === "pea") return caller.thread;
  if (caller.kind === "human" && named) return named;
  throw Error("Pointers belong to a thread: name it, or call from Pea's thread.");
}

const POINTERS_NS = "thread-pointers";
const pointerListSchema = z.array(
  z.object({
    id: z.string(),
    route: z.string(),
    target: z.union([z.string(), z.record(z.string(), z.string())]),
    label: z.string(),
    at: z.string(),
  }),
);

export function openThreadPointers(
  root: StateRoot | StateDirectory,
  knownSession: (id: string) => boolean,
) {
  const legacyPath = join("path" in root ? root.path : root.state, "thread-pointers.json");
  const markerScope = stateScopeKey(root);
  const ensureMigrated = () =>
    migrateKvRecord(root, POINTERS_NS, markerScope, legacyPath, pointerListSchema);
  const listeners = new Map<string, Set<(value: DemandValue<Pointers>) => void>>();
  const current = (threadId: string): Pointers => {
    if (!knownSession(threadId)) throw Error("Unknown session");
    ensureMigrated();
    return {
      threadId,
      pointers: readKvJson(root, POINTERS_NS, threadId, pointerListSchema) ?? [],
    };
  };
  const change = (threadId: string, edit: (rows: Pointer[]) => Pointer[]) => {
    if (!knownSession(threadId)) throw Error("Unknown session");
    ensureMigrated();
    let changed = false;
    const pointers =
      updateKvJson(root, POINTERS_NS, threadId, pointerListSchema, (stored) => {
        const prior = stored ?? [];
        const next = edit(prior);
        changed = next !== prior;
        return changed ? next : stored;
      }) ?? [];
    const value = { threadId, pointers };
    if (changed) listeners.get(threadId)?.forEach((listener) => listener({ value }));
    return value;
  };
  return {
    read: current,
    point(id: string, input: Omit<Pointer, "id" | "at">) {
      return change(id, (pointers) =>
        pointers.some(
          ({ route, target, label }) =>
            route === input.route &&
            JSON.stringify(target) === JSON.stringify(input.target) &&
            label === input.label,
        )
          ? pointers
          : [...pointers, { ...input, id: randomUUID(), at: new Date().toISOString() }],
      );
    },
    dismiss(id: string, pointerId: string) {
      return change(id, (pointers) =>
        pointers.some((pointer) => pointer.id === pointerId)
          ? pointers.filter((pointer) => pointer.id !== pointerId)
          : pointers,
      );
    },
    observe(id: string, listener: (value: DemandValue<Pointers>) => void) {
      // A chat the engine doesn't know yet has no pointers to show; only reads and writes refuse it.
      const initial = knownSession(id) ? current(id) : { threadId: id, pointers: [] };
      const watching = listeners.get(id) ?? new Set();
      watching.add(listener);
      listeners.set(id, watching);
      listener({ value: initial });
      return () => {
        watching.delete(listener);
        if (!watching.size) listeners.delete(id);
      };
    },
  };
}
